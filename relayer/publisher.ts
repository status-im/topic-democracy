import {
  BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, EstimateGasExecutionError,
  InsufficientFundsError, IntrinsicGasTooHighError, IntrinsicGasTooLowError, RpcRequestError, TransactionNotFoundError,
  TransactionReceiptNotFoundError, createPublicClient, decodeFunctionData, encodeFunctionData, getAddress, http,
  isAddressEqual, isHex, keccak256, parseAbi, parseEventLogs, parseTransaction, sha256, size, toHex, zeroAddress, zeroHash,
} from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { packedAbi, packBallots } from '../app/actions-ui/packedInbox.ts';
import { batchLimit } from '../app/actions-ui/ballotFiles.ts';
import { privateBatchId, privateInboxAbi, privateRelayId } from '../utils/privateEnvelope.ts';
import type { RelayStore } from './store.ts';

export interface PublisherSettings {
  rpcUrl: string;
  chainId: number;
  privateKey: Hex;
  tracks: Address[];
  batchSize: number;
  maxFeePerGas: bigint;
  maxGas: bigint;
  confirmations: number;
}

export class RelayTrackError extends Error {
  readonly code: 'not_allowed' | 'not_packed' | 'not_open' | 'closed' | 'invalid_proof';
  constructor(code: RelayTrackError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const formatAbi = parseAbi(['function RECORD_SIZE() view returns (uint256)']);

function canSplitEstimate(error: unknown) {
  if (!(error instanceof EstimateGasExecutionError)) return false;
  const rpc = error.walk(cause => cause instanceof RpcRequestError);
  if (!(rpc instanceof RpcRequestError) || rpc.status) return false;
  if (error.cause instanceof InsufficientFundsError || error.cause instanceof IntrinsicGasTooHighError ||
      error.cause instanceof IntrinsicGasTooLowError) return true;
  // Anvil can return a bare revert when the sender's balance limits the gas search.
  // Preserve explicit contract errors and never split on a transport failure.
  return (!rpc.data || rpc.data === '0x') &&
    /^(execution reverted|gas required exceeds allowance\b.*|out of gas\b.*)$/i.test(rpc.details);
}

export async function createPublisher(settings: PublisherSettings, store: RelayStore) {
  const { chainId, maxGas, maxFeePerGas, batchSize, confirmations } = settings;
  if (maxGas <= 0n || maxFeePerGas <= 0n || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > batchLimit ||
      !Number.isSafeInteger(confirmations) || confirmations < 1) throw Error('Invalid publication limits.');
  const account = privateKeyToAccount(settings.privateKey);
  const tracks = [...new Set(settings.tracks.map(track => getAddress(track)))];
  const client = createPublicClient({ transport: http(settings.rpcUrl, { retryCount: 0 }), cacheTime: 0 });
  const finality = BigInt(confirmations - 1);
  let cursor = 0;
  let checked: { number: bigint; hash: Hex; revision: number } | undefined;
  let active: Promise<void> | undefined;

  async function checkChain() {
    if (await client.getChainId() !== chainId) throw Error('Publisher RPC chain ID does not match configuration.');
  }
  await checkChain();
  store.bind(chainId, account.address);
  store.failQueuedOutside(chainId, tracks);

  type Head = { number: bigint; hash: Hex };
  async function trackState(track: Address, block: Head): Promise<'present' | 'uncertain' | 'absent'> {
    // A lagging replica can return several valid blocks from before the track existed.
    const seen = store.trackHeight(chainId, track);
    if (seen !== undefined && block.number < seen) return 'uncertain';
    const missing = store.missingTrack(chainId, track);
    if (missing?.hash === block.hash) return 'uncertain';
    // viem's getCode maps an empty result to undefined. Only an explicit 0x proves absence.
    const code = await client.request({ method: 'eth_getCode', params: [track, toHex(block.number)] });
    if (!isHex(code)) throw Error('RPC returned invalid track code.');
    if (code !== '0x') {
      // A legacy queue may first see the contract at the closing block. That
      // block cannot be an admission height if a reorg reopens the last vote.
      if (seen === undefined || missing) {
        const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd', blockNumber: block.number });
        if (block.number < end) store.noteTrackHeight(chainId, track, block.number);
      }
      if (missing) store.clearMissingTrack(chainId, track);
      return 'present';
    }
    // Never release a ballot on a single empty response. Observe absence at two
    // distinct heights in the same chain, at least the configured depth apart.
    const continued = missing && (seen === undefined || missing.number >= seen) && block.number > missing.number &&
      (await client.getBlock({ blockNumber: missing.number })).hash === missing.hash;
    if ((await client.getBlock({ blockNumber: block.number })).hash !== block.hash) return 'uncertain';
    if (!continued) {
      store.noteMissingTrack(chainId, track, block);
    } else if (block.number >= missing.number + finality && store.failMissingTrack(chainId, track, missing.hash)) {
      return 'absent';
    }
    return 'uncertain';
  }

  async function checkWindow(track: Address, head: bigint, encrypted = false) {
    const query = { address: track, abi: packedAbi, blockNumber: head };
    let start, end, format;
    try {
      [start, end, format] = await Promise.all([
        client.readContract({ ...query, functionName: 'blockStart' }),
        client.readContract({ ...query, functionName: 'voteBlockEnd' }),
        encrypted ? client.readContract({ ...query, abi: privateInboxAbi, functionName: 'admissionImageId' }) :
          client.readContract({ ...query, abi: formatAbi, functionName: 'RECORD_SIZE' }),
      ]);
    } catch (error) {
      if (error instanceof BaseError && error.walk(e => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError)) {
        throw new RelayTrackError('not_packed', 'Track does not expose this ballot format.');
      }
      throw error;
    }
    if (encrypted ? format === zeroHash : format !== 66n) throw new RelayTrackError('not_packed', 'Unsupported ballot format.');
    if (head + 1n < start) throw new RelayTrackError('not_open', 'Voting is not open for the next block.');
    if (head >= end) throw new RelayTrackError('closed', 'The voting deadline has passed.');
  }

  async function checkTrack(track: Address, privateBallot?: { envelope: Hex; seal: Hex } | { envelopes: Hex[]; seal: Hex }) {
    if (!tracks.includes(getAddress(track))) throw new RelayTrackError('not_allowed', 'Track is not sponsored by this relayer.');
    await checkChain();
    const head = await client.getBlockNumber();
    const code = await client.getCode({ address: track, blockNumber: head });
    if (!code || code === '0x') throw new RelayTrackError('not_packed', 'Track has no deployed code.');
    await checkWindow(track, head, !!privateBallot);
    if (privateBallot) {
      try {
        const query = { address: track, abi: privateInboxAbi, account: account.address, blockTag: 'pending' } as const;
        if ('envelopes' in privateBallot) {
          if (privateBallot.envelopes.length > batchSize) throw new RelayTrackError('invalid_proof', 'Batch exceeds the configured publication limit.');
          await client.simulateContract({ ...query, functionName: 'submitEncryptedBatch', args: [privateBallot.envelopes, privateBallot.seal] });
        } else {
          await client.simulateContract({ ...query, functionName: 'submitEncrypted', args: [[privateBallot.envelope], [privateBallot.seal]] });
        }
      } catch (e) {
        if (e instanceof BaseError && e.walk(cause => cause instanceof ContractFunctionRevertedError))
          throw new RelayTrackError('invalid_proof', 'Private ballot admission failed.');
        throw e;
      }
    }
    store.noteTrackHeight(chainId, track, head);
  }

  async function broadcast(raw: Hex) {
    // Restarts can lower the operator's limits while the database still holds signed bytes.
    const tx = parseTransaction(raw);
    if (tx.type !== 'eip1559' || tx.gas == null || tx.maxFeePerGas == null) throw Error('Invalid stored sponsor transaction.');
    if (tx.gas > maxGas || tx.maxFeePerGas > maxFeePerGas) return;
    const hash = await client.sendRawTransaction({ serializedTransaction: raw });
    if (hash !== keccak256(raw)) throw Error('RPC returned an unexpected transaction hash.');
  }

  type Pending = NonNullable<ReturnType<RelayStore['pending']>>;
  function receiptFor(hash: Hex) {
    return client.getTransactionReceipt({ hash }).catch(error => {
      if (error instanceof TransactionReceiptNotFoundError) return undefined;
      throw error;
    });
  }
  function transactionFor(hash: Hex) {
    return client.getTransaction({ hash }).catch(error => {
      if (error instanceof TransactionNotFoundError) return undefined;
      throw error;
    });
  }
  async function retire(pending: Pending, head: bigint, message: string) {
    const { raw, hash } = pending;
    if (pending.repair) {
      const replacement = keccak256(pending.repair);
      const receipt = await receiptFor(replacement);
      if (receipt) {
        if (head >= receipt.blockNumber + finality && receipt.transactionHash === replacement &&
            (await client.getBlock({ blockNumber: receipt.blockNumber })).hash === receipt.blockHash) {
          store.fail(hash, message, { number: receipt.blockNumber, hash: receipt.blockHash });
        }
        return;
      }
      if (await transactionFor(replacement)) return;
    } else if (!store.needsNonceRepair(hash)) {
      store.fail(hash, message);
      return;
    }
    const tx = parseTransaction(raw);
    if (tx.type !== 'eip1559' || tx.nonce === undefined) throw Error('Invalid stored sponsor transaction.');
    const stableNonce = await client.getTransactionCount({ address: account.address, blockNumber: head > finality ? head - finality : 0n });
    if (stableNonce > tx.nonce) {
      // One of the receipts may have arrived between reads. Let its normal verifier process it.
      if (!await receiptFor(hash) && (!pending.repair || !await receiptFor(keccak256(pending.repair)))) store.fail(hash, message);
      return;
    }
    if (await client.getTransactionCount({ address: account.address, blockTag: 'pending' }) !== tx.nonce ||
        await client.getTransactionCount({ address: account.address, blockNumber: head }) !== tx.nonce) return;
    if (pending.repair) { await broadcast(pending.repair); return; }
    if (maxGas < 21_000n || tx.gas! < 21_000n) return;
    const fee = tx.maxFeePerGas! < maxFeePerGas ? tx.maxFeePerGas! : maxFeePerGas;
    const tip = tx.maxPriorityFeePerGas! < fee ? tx.maxPriorityFeePerGas! : fee;
    const replacement = await account.signTransaction({ chainId, type: 'eip1559', nonce: tx.nonce, to: account.address,
      value: 0n, gas: 21_000n, maxFeePerGas: fee, maxPriorityFeePerGas: tip });
    if (store.reserveNonceRepair(hash, replacement)) await broadcast(replacement);
  }
  async function reconcile(pending: Pending, observed: Head) {
    const head = observed.number;
    const { hash, track, raw } = pending;
    const receipt = await receiptFor(hash);
    if (receipt) {
      if (head < receipt.blockNumber + finality) return;
      const canonical = async () => (await client.getBlock({ blockNumber: receipt.blockNumber })).hash === receipt.blockHash;
      if (!await canonical()) return;
      if (!receipt.to || !isAddressEqual(receipt.to, track) || !isAddressEqual(receipt.from, account.address) ||
          receipt.transactionHash !== hash) throw Error('RPC returned an inconsistent receipt for the publication.');
      const block = { number: receipt.blockNumber, hash: receipt.blockHash };
      if (receipt.status !== 'success') { store.fail(hash, 'On-chain ballot publication reverted.', block); return; }
      const tx = parseTransaction(raw);
      const call = decodeFunctionData({ abi: [...packedAbi, ...privateInboxAbi], data: tx.data! });
      if (!tx.to || !isAddressEqual(tx.to, track) || keccak256(raw) !== hash) {
        throw Error('Stored transaction does not match the signed publication.');
      }
      if (call.functionName === 'submitEncrypted' || call.functionName === 'submitEncryptedBatch') {
        const [envelopes] = call.args;
        const logs = parseEventLogs({ abi: privateInboxAbi, logs: receipt.logs, strict: true })
          .filter(log => isAddressEqual(log.address, track));
        const group = call.functionName === 'submitEncryptedBatch';
        const expectedIds = group ? [privateBatchId(chainId, track, [...envelopes])] : envelopes.map(e => privateRelayId(chainId, track, e));
        if (!logs.length || expectedIds.length !== pending.ids.length || expectedIds.some((id, i) => id !== pending.ids[i]) || logs.length !== envelopes.length ||
            logs.some((log, i) => log.removed || log.blockHash !== receipt.blockHash || log.blockNumber !== receipt.blockNumber || log.transactionHash !== hash ||
              log.args.envelopeHash !== sha256(envelopes[i]) ||
              (log.eventName === 'EncryptedBallot' && (log.args.caller !== zeroAddress || log.args.envelope !== envelopes[i])))) {
          store.fail(hash, 'Mined transaction has no matching encrypted ballot events.', block); return;
        }
        const commitments = await Promise.all(logs.map(log => client.readContract({ address: track, abi: privateInboxAbi,
          functionName: 'envelopeHashAt', args: [log.args.index], blockNumber: receipt.blockNumber })));
        if (!await canonical()) return;
        if (commitments.some((commitment, i) => commitment !== logs[i].args.envelopeHash)) {
          store.fail(hash, 'Indexed ciphertext differs from the mined event.', block); return;
        }
        const positions = logs.map(log => log.args.index);
        store.confirm(hash, positions[0], block, group ? [positions] : positions.map(index => [index]));
        return;
      }
      if (call.functionName !== 'submitBallots') throw Error('Unknown stored publication format.');
      const body = call.args[0];
      const logs = parseEventLogs({ abi: packedAbi, eventName: 'BallotBatch', logs: receipt.logs, strict: true })
        .filter(log => isAddressEqual(log.address, track));
      if (logs.some(log => log.removed || log.transactionHash !== hash || log.blockHash !== receipt.blockHash ||
          log.blockNumber !== receipt.blockNumber)) throw Error('RPC returned an inconsistent log for the publication.');
      const batch = logs[0]?.args;
      if (logs.length !== 1 || !batch || batch.records !== body ||
          batch.bodyHash !== keccak256(body) || size(body) !== pending.ids.length * 66) {
        store.fail(hash, 'Mined transaction has no matching packed ballot event.', block);
        return;
      }
      const indexed = await client.readContract({ address: track, abi: packedAbi, functionName: 'batchHash',
        args: [batch.batch], blockNumber: receipt.blockNumber });
      if (!await canonical()) return;
      if (indexed !== batch.bodyHash) { store.fail(hash, 'Indexed batch commitment differs from the mined event.', block); return; }
      store.confirm(hash, batch.batch, block);
      return;
    }

    // A transport failure (including a lost send response) never authorizes signing another transaction.
    if (pending.repair) { await retire(pending, head, 'Orphaned publication retired to unblock the next sponsor nonce.'); return; }
    // A pending or mined transaction without its receipt still owns the nonce.
    if (await transactionFor(hash)) return;
    if (!tracks.includes(getAddress(track))) {
      await retire(pending, head, 'Track sponsorship was withdrawn before the RPC observed the transaction.');
      return;
    }
    const state = await trackState(track, observed);
    if (state !== 'present') {
      if (state === 'absent') await retire(pending, head, 'The sponsored track is absent from the canonical chain.');
      return;
    }
    const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd', blockNumber: head });
    if (head >= end) {
      // Keep the signed nonce reserved while the transaction can still be mined.
      if (head >= end + finality) await retire(pending, head, 'Ballots did not reach the inbox before voting closed.');
      return;
    }
    const minedNonce = await client.getTransactionCount({ address: account.address, blockNumber: head > finality ? head - finality : 0n });
    if (minedNonce > parseTransaction(raw).nonce!) {
      // Recheck the receipt because it may have arrived concurrently with the first lookup.
      try { await client.getTransactionReceipt({ hash }); }
      catch (error) {
        if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
        store.fail(hash, 'Another transaction consumed the sponsor nonce.');
      }
      return;
    }
    await broadcast(raw);
  }

  async function run() {
    await checkChain();
    const block = await client.getBlock({ blockTag: 'latest' });
    const observed = store.observationRevision();
    if (!checked || checked.hash !== block.hash || checked.revision !== observed) {
      if (store.hasAnchors(chainId)) {
        // An unchanged ancestor authenticates every previously checked block in its prefix.
        // New observations still need a check, including after another database client writes.
        const extendsChecked = checked && (checked.hash === block.hash || (block.number > checked.number &&
          (block.number === checked.number + 1n ? block.parentHash : (await client.getBlock({ blockNumber: checked.number })).hash) === checked.hash));
        const anchors = store.anchors(chainId, extendsChecked ? checked!.revision : 0);
        for (const anchor of anchors) {
          const canonical = anchor.number <= block.number && (await client.getBlock({ blockNumber: anchor.number })).hash === anchor.hash;
          if (!canonical) store.reopenAnchor(chainId, anchor.hash, tracks);
        }
        const finalized = await client.getBlock({ blockTag: 'finalized' }).catch(() => undefined);
        // The reads above must describe the same canonical head before its prefix can be trusted.
        if ((await client.getBlock({ blockNumber: block.number })).hash !== block.hash) {
          checked = undefined;
          return;
        }
        if (finalized) store.finalizeThrough(chainId, finalized.number < block.number ? finalized.number : block.number, observed);
      }
      checked = { number: block.number, hash: block.hash, revision: observed };
    }
    const revision = store.revision(chainId);
    const pending = store.pending(chainId);
    if (pending) {
      try { await reconcile(pending, block); }
      finally {
        // Release expired or orphaned queued ballots even while a sponsor nonce is stalled.
        if (store.pending(chainId)) {
          for (const track of tracks) {
            if (!store.next(chainId, track, 1).length && !store.nextEncrypted(chainId, track, 1).length) continue;
            if (await trackState(track, block).catch(() => 'uncertain') !== 'present') continue;
            const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd',
              blockNumber: block.number }).catch(() => undefined);
            if (end !== undefined && block.number >= end + finality) store.expire(chainId, track, block);
          }
        }
      }
      if (store.pending(chainId)) return;
    }
    let lastError: unknown;
    const first = cursor;
    for (let i = 0; i < tracks.length; i++) {
      const index = (first + i) % tracks.length;
      const track = tracks[index];
      const queue = store.nextEncrypted(chainId, track, Math.min(32, batchSize));
      const firstGroup = queue.findIndex(row => 'envelopes' in row);
      const group = queue[0] && 'envelopes' in queue[0] ? queue[0] : undefined;
      const encrypted = (firstGroup < 0 ? queue : queue.slice(0, firstGroup)).filter(row => 'envelope' in row);
      const plain = queue.length ? [] : store.next(chainId, track, batchSize);
      const ids = group ? [group.id] : (encrypted.length ? encrypted : plain).map(row => row.id);
      let count = ids.length;
      if (!count) continue;
      // A previously admitted recursive batch cannot be split when the operator lowers the limit.
      if (group && group.envelopes.length > batchSize) {
        store.failQueuedPrivate(group.id, 'Encrypted batch exceeds the configured publication limit.');
        continue;
      }
      try {
        if (await trackState(track, block) !== 'present') continue;
        await checkWindow(track, block.number, queue.length > 0);
        const base = block.baseFeePerGas;
        if (base == null) throw Error('The sponsor requires an EIP-1559 chain.');
        if (base > maxFeePerGas) continue;
        const tip = await client.estimateMaxPriorityFeePerGas();
        const maxPriorityFeePerGas = tip < maxFeePerGas - base ? tip : maxFeePerGas - base;
        // The safety margin must fit the sponsor's remaining balance as well as its configured limit.
        const affordable = await client.getBalance({ address: account.address, blockTag: 'pending' }) / maxFeePerGas;
        const limit = affordable < maxGas ? affordable : maxGas;
        for (;;) {
          let data: Hex;
          if (group) {
            data = encodeFunctionData({ abi: privateInboxAbi, functionName: 'submitEncryptedBatch', args: [group.envelopes, group.seal] });
          } else if (encrypted.length) {
            const entries = encrypted.slice(0, count);
            data = encodeFunctionData({ abi: privateInboxAbi, functionName: 'submitEncrypted',
              args: [entries.map(row => row.envelope), entries.map(row => row.seal)] });
          } else {
            const records = packBallots(plain.slice(0, count).map(row => row.vote));
            data = encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots', args: [records] });
          }
          let estimate: bigint;
          try {
            estimate = await client.estimateGas({ account: account.address, to: track, data, blockTag: 'pending', maxFeePerGas, maxPriorityFeePerGas });
          } catch (error) {
            if (!queue.length && !canSplitEstimate(error)) throw error;
            if (count > 1) { count = Math.ceil(count / 2); continue; }
            if (!queue.length) throw error;
            // A reorg can replace a track's pinned key after HTTP admission. Release only a
            // definitively rejected record and retry transient RPC and fee errors normally.
            try { await checkTrack(track, group ?? encrypted[0]); }
            catch (check) {
              if (check instanceof RelayTrackError && check.code === 'invalid_proof') {
                store.failQueuedPrivate(ids[0], 'Admission proof is invalid for the current track.');
                return;
              }
              throw check;
            }
            throw error;
          }
          if (estimate <= limit) {
            const gas = estimate + (estimate + 4n) / 5n;
            const nonce = await client.getTransactionCount({ address: account.address, blockNumber: block.number });
            // Never queue a publication behind an unmined transaction belonging to the dedicated signer.
            if (await client.getTransactionCount({ address: account.address, blockTag: 'pending' }) !== nonce) return;
            const raw = await account.signTransaction({ chainId, type: 'eip1559', to: track, nonce, data,
              gas: gas < limit ? gas : limit, maxFeePerGas, maxPriorityFeePerGas });
            store.markSubmitted(chainId, track, ids.slice(0, count), keccak256(raw), raw, revision);
            cursor = (index + 1) % tracks.length;
            await broadcast(raw);
            return;
          }
          if (count === 1) {
            if (!queue.length || estimate <= maxGas) throw Error('A single ballot exceeds the sponsor balance or transaction gas limit.');
            store.failQueuedPrivate(ids[0], 'Private publication exceeds the configured transaction gas limit.');
            return;
          }
          count = Math.ceil(count / 2);
        }
      } catch (error) {
        // Once the signed bytes are durable, recovery owns the nonce, regardless of broadcast outcome.
        if (store.pending(chainId)) throw error;
        if (error instanceof RelayTrackError && error.code === 'closed') {
          const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd', blockNumber: block.number });
          if (block.number >= end + finality) store.expire(chainId, track, block);
        } else if (!(error instanceof RelayTrackError && error.code === 'not_open')) lastError = error;
      }
    }
    if (lastError) throw lastError;
  }

  function tick() {
    active ??= run().finally(() => { active = undefined; });
    return active;
  }
  return { address: account.address, checkTrack, tick };
}
