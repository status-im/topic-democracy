import {
  BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, EstimateGasExecutionError,
  InsufficientFundsError, IntrinsicGasTooHighError, IntrinsicGasTooLowError, RpcRequestError, TransactionNotFoundError,
  TransactionReceiptNotFoundError, createPublicClient, decodeFunctionData, encodeFunctionData, getAddress, http,
  concatHex, isAddressEqual, isHex, keccak256, parseAbi, parseEventLogs, parseTransaction, size, sliceHex, toHex,
} from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { packedAbi, packBallots } from '../app/actions-ui/packedInbox.ts';
import { batchLimit } from '../app/actions-ui/ballotFiles.ts';
import { supportsBlank } from '../app/actions-ui/contracts.ts';
import { Blank } from '../utils/signedVote.ts';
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
  readonly code: 'not_allowed' | 'not_packed' | 'not_open' | 'closed';
  constructor(code: RelayTrackError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const formatAbi = parseAbi(['function RECORD_SIZE() view returns (uint256)']);

function decodePublication(raw: Hex, hash: Hex, track: Address) {
  const tx = parseTransaction(raw);
  if (tx.type !== 'eip1559' || !tx.to || !isAddressEqual(tx.to, track) || !tx.data ||
      tx.nonce === undefined || !tx.maxFeePerGas || !tx.gas || keccak256(raw) !== hash) {
    throw Error('Invalid stored ballot publication.');
  }
  const call = decodeFunctionData({ abi: packedAbi, data: tx.data });
  if (call.functionName !== 'submitBallots') throw Error('Invalid stored ballot call.');
  // Viem omits the priority field when the signed tip is zero.
  return { body: call.args[0], data: tx.data, nonce: tx.nonce, gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n };
}

function paddedGas(estimate: bigint, limit: bigint) {
  const gas = estimate + (estimate + 4n) / 5n;
  return gas < limit ? gas : limit;
}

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

  async function readWindow(track: Address, head: bigint) {
    const query = { address: track, abi: packedAbi, blockNumber: head };
    let start, end, recordSize;
    try {
      [start, end, recordSize] = await Promise.all([
        client.readContract({ ...query, functionName: 'blockStart' }),
        client.readContract({ ...query, functionName: 'voteBlockEnd' }),
        client.readContract({ ...query, abi: formatAbi, functionName: 'RECORD_SIZE' }),
      ]);
    } catch (error) {
      if (error instanceof BaseError && error.walk(e => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError)) {
        throw new RelayTrackError('not_packed', 'Track does not expose the supported packed ballot format.');
      }
      throw error;
    }
    if (recordSize !== 66n) throw new RelayTrackError('not_packed', 'Unsupported packed record size.');
    return { start, end };
  }

  async function checkWindow(track: Address, head: bigint) {
    const { start, end } = await readWindow(track, head);
    if (head + 1n < start) throw new RelayTrackError('not_open', 'Voting is not open for the next block.');
    if (head >= end) throw new RelayTrackError('closed', 'The voting deadline has passed.');
  }

  async function checkTrack(track: Address, hasBlank = false) {
    if (!tracks.includes(getAddress(track))) throw new RelayTrackError('not_allowed', 'Track is not sponsored by this relayer.');
    await checkChain();
    const head = await client.getBlockNumber();
    const code = await client.getCode({ address: track, blockNumber: head });
    if (!code || code === '0x') throw new RelayTrackError('not_packed', 'Track has no deployed code.');
    await checkWindow(track, head);
    if (hasBlank && !await supportsBlank(client, chainId, track, head)) {
      throw new RelayTrackError('not_packed', 'This track does not support blank votes.');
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
  async function publicationReceipt(pending: Pending) {
    for (const raw of [pending.raw, ...pending.variants]) {
      const hash = raw === pending.raw ? pending.hash : keccak256(raw);
      const receipt = await receiptFor(hash);
      if (receipt) return { hash, raw, receipt };
    }
  }
  async function publicationSeen(pending: Pending) {
    if (await transactionFor(pending.hash)) return true;
    for (const raw of pending.variants) if (await transactionFor(keccak256(raw))) return true;
    return false;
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
      if (!await publicationReceipt(pending) && (!pending.repair || !await receiptFor(keccak256(pending.repair)))) {
        store.fail(hash, message);
      }
      return;
    }
    if (await client.getTransactionCount({ address: account.address, blockTag: 'pending' }) !== tx.nonce ||
        await client.getTransactionCount({ address: account.address, blockNumber: head }) !== tx.nonce) return;
    if (pending.repair) { await broadcast(pending.repair); return; }
    if (maxGas < 21_000n || tx.gas! < 21_000n) return;
    const fee = tx.maxFeePerGas! < maxFeePerGas ? tx.maxFeePerGas! : maxFeePerGas;
    const tip = tx.maxPriorityFeePerGas ?? 0n;
    const replacement = await account.signTransaction({ chainId, type: 'eip1559', nonce: tx.nonce, to: account.address,
      value: 0n, gas: 21_000n, maxFeePerGas: fee, maxPriorityFeePerGas: tip < fee ? tip : fee });
    if (store.reserveNonceRepair(hash, replacement)) await broadcast(replacement);
  }
  async function gasBudget(fee: bigint) {
    const affordable = await client.getBalance({ address: account.address, blockTag: 'pending' }) / fee;
    return affordable < maxGas ? affordable : maxGas;
  }

  // Every version keeps the nonce and fees. A fork can remove earlier batches,
  // making even a shorter publication pay for the first writes to an empty inbox.
  async function republish(pending: Pending, filterBlanks: boolean) {
    const tx = decodePublication(pending.raw, pending.hash, pending.track);
    if (tx.maxFeePerGas > maxFeePerGas || (!filterBlanks && tx.gas > maxGas)) return;
    let data = tx.data;
    if (filterBlanks) {
      const records: Hex[] = [];
      for (let i = 0; i < size(tx.body); i += 66) {
        if (Number(sliceHex(tx.body, i, i + 1)) !== Blank) records.push(sliceHex(tx.body, i, i + 66));
      }
      if (!records.length || records.length !== pending.ids.length - pending.blankCount) throw Error('Inconsistent ballot count.');
      data = encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots', args: [concatHex(records)] });
    }
    const call = { to: pending.track, data, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas };
    const limit = await gasBudget(call.maxFeePerGas);
    const estimate = await client.estimateGas({ ...call, account: account.address, blockTag: 'pending' });
    if (estimate > limit) return;
    for (const raw of [pending.raw, ...pending.variants]) {
      const saved = parseTransaction(raw);
      if (saved.data !== data || !saved.gas || saved.gas < estimate) continue;
      if (saved.gas <= limit) await broadcast(raw);
      return;
    }
    const raw = await account.signTransaction({ ...call, chainId, type: 'eip1559',
      nonce: tx.nonce, gas: paddedGas(estimate, limit) });
    if (store.reserveVariant(pending.hash, raw, filterBlanks, pending.variants.length)) await broadcast(raw);
  }

  async function reconcile(pending: Pending, observed: Head) {
    const head = observed.number;
    const { hash, track, raw } = pending;
    const mined = await publicationReceipt(pending);
    if (mined) {
      const { hash: minedHash, raw: minedRaw, receipt } = mined;
      const replacement = minedHash === hash ? undefined : mined;
      if (head < receipt.blockNumber + finality) return;
      const canonical = async () => (await client.getBlock({ blockNumber: receipt.blockNumber })).hash === receipt.blockHash;
      if (!await canonical()) return;
      if (!receipt.to || !isAddressEqual(receipt.to, track) || !isAddressEqual(receipt.from, account.address) ||
          receipt.transactionHash !== minedHash) throw Error('RPC returned an inconsistent receipt for the publication.');
      const block = { number: receipt.blockNumber, hash: receipt.blockHash };
      if (receipt.status !== 'success') { store.fail(hash, 'On-chain ballot publication reverted.', block, replacement); return; }
      const { body } = decodePublication(minedRaw, minedHash, track);
      const filtered = !!replacement && size(body) < pending.ids.length * 66;
      const logs = parseEventLogs({ abi: packedAbi, eventName: 'BallotBatch', logs: receipt.logs, strict: true })
        .filter(log => isAddressEqual(log.address, track));
      if (logs.some(log => log.removed || log.transactionHash !== minedHash || log.blockHash !== receipt.blockHash ||
          log.blockNumber !== receipt.blockNumber)) throw Error('RPC returned an inconsistent log for the publication.');
      const batch = logs[0]?.args;
      if (logs.length !== 1 || !batch || batch.records !== body ||
          batch.bodyHash !== keccak256(body) || size(body) !== (pending.ids.length - (filtered ? pending.blankCount : 0)) * 66) {
        store.fail(hash, 'Mined transaction has no matching packed ballot event.', block, replacement);
        return;
      }
      const indexed = await client.readContract({ address: track, abi: packedAbi, functionName: 'batchHash',
        args: [batch.batch], blockNumber: receipt.blockNumber });
      // Older tracks emit the same event but silently skip blank records on replay.
      const blankSupported = !pending.blankCount || (!filtered && await supportsBlank(client, chainId, track, receipt.blockNumber));
      if (!await canonical()) return;
      if (indexed !== batch.bodyHash) { store.fail(hash, 'Indexed batch commitment differs from the mined event.', block, replacement); return; }
      store.confirm(hash, batch.batch, block, blankSupported, replacement);
      return;
    }

    // A transport failure (including a lost send response) never authorizes signing another transaction.
    if (pending.repair && (await receiptFor(keccak256(pending.repair)) || await transactionFor(keccak256(pending.repair)))) {
      await retire(pending, head, 'Orphaned publication retired to unblock the next sponsor nonce.');
      return;
    }
    // A pending or mined transaction without its receipt still owns the nonce.
    if (await publicationSeen(pending)) return;
    if (!tracks.includes(getAddress(track))) {
      await retire(pending, head, 'Track sponsorship was withdrawn before the RPC observed the transaction.');
      return;
    }
    const state = await trackState(track, observed);
    if (state !== 'present') {
      if (state === 'absent') await retire(pending, head, 'The sponsored track is absent from the canonical chain.');
      return;
    }
    const { start, end } = await readWindow(track, head);
    if (head + 1n < start) return;
    if (head >= end) {
      // Keep the signed nonce reserved while the transaction can still be mined.
      if (head >= end + finality) await retire(pending, head, 'Ballots did not reach the inbox before voting closed.');
      return;
    }
    const minedNonce = await client.getTransactionCount({ address: account.address, blockNumber: head > finality ? head - finality : 0n });
    const nonce = parseTransaction(raw).nonce!;
    if (minedNonce > nonce) {
      // Recheck the receipt because it may have arrived concurrently with the first lookup.
      if (!await publicationReceipt(pending) && !store.requeueDisplaced(chainId, hash, nonce)) {
        store.fail(hash, 'Another transaction consumed the sponsor nonce.');
      }
      return;
    }
    if (pending.blankCount && !await supportsBlank(client, chainId, track, head)) {
      if ((await client.getBlock({ blockNumber: head })).hash !== observed.hash || await publicationSeen(pending)) return;
      if (pending.blankCount < pending.ids.length) return republish(pending, true);
      if (!store.suspendBlanks(pending, chainId, observed)) {
        await retire(pending, head, 'The replacement track does not support blank votes.');
      }
      return;
    }
    await republish(pending, false);
  }

  async function releaseFinalizedBlanks(head: bigint) {
    // Scan the queue independently of the next batch and any blocked nonce.
    const queued = store.queuedBlankTracks(chainId);
    if (!queued.length) return;
    const finalized = await client.getBlock({ blockTag: 'finalized' }).catch(() => undefined);
    if (!finalized || finalized.number > head) return;
    for (const track of queued) {
      if (!tracks.includes(track)) continue;
      // Missing history or a failed probe must leave votes available for retry.
      const code = await client.getCode({ address: track, blockNumber: finalized.number }).catch(() => undefined);
      if (!code || code === '0x') continue;
      if (await supportsBlank(client, chainId, track, finalized.number).catch(() => undefined) !== false) continue;
      if (await supportsBlank(client, chainId, track, head).catch(() => undefined) === false) store.failQueuedBlanks(chainId, track);
    }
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
    await releaseFinalizedBlanks(block.number);
    const revision = store.revision(chainId);
    const pending = store.pending(chainId);
    if (pending) {
      try { await reconcile(pending, block); }
      finally {
        // Release expired or orphaned queued ballots even while a sponsor nonce is stalled.
        if (store.pending(chainId)) {
          for (const track of tracks) {
            if (!store.next(chainId, track, 1).length) continue;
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
      let rows = store.next(chainId, track, batchSize);
      if (!rows.length) continue;
      try {
        if (await trackState(track, block) !== 'present') continue;
        await checkWindow(track, block.number);
        if (rows.some(row => row.vote.choice === Blank)) {
          const blankSupported = await supportsBlank(client, chainId, track, block.number).catch(error => {
            lastError = error;
            return undefined;
          });
          if (!blankSupported) {
            // Filter before LIMIT so even a full batch of blanks cannot starve later votes.
            rows = store.next(chainId, track, batchSize, false);
            if (!rows.length) continue;
          }
        }
        const base = block.baseFeePerGas;
        if (base == null) throw Error('The sponsor requires an EIP-1559 chain.');
        if (base > maxFeePerGas) continue;
        const tip = await client.estimateMaxPriorityFeePerGas();
        const maxPriorityFeePerGas = tip < maxFeePerGas - base ? tip : maxFeePerGas - base;
        // The safety margin must fit the sponsor's remaining balance as well as its configured limit.
        const limit = await gasBudget(maxFeePerGas);
        for (;;) {
          const data = encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots', args: [packBallots(rows.map(r => r.vote))] });
          const estimate = await client.estimateGas({ account: account.address, to: track, data, blockTag: 'pending',
            maxFeePerGas, maxPriorityFeePerGas }).catch(error => {
            if (rows.length === 1 || !canSplitEstimate(error)) throw error;
          });
          if (estimate !== undefined && estimate <= limit) {
            const nonce = await client.getTransactionCount({ address: account.address, blockNumber: block.number });
            // Never queue a publication behind an unmined transaction belonging to the dedicated signer.
            if (await client.getTransactionCount({ address: account.address, blockTag: 'pending' }) !== nonce) return;
            const raw = await account.signTransaction({ chainId, type: 'eip1559', to: track, nonce, data,
              gas: paddedGas(estimate, limit), maxFeePerGas, maxPriorityFeePerGas });
            store.markSubmitted(chainId, track, rows.map(r => r.id), keccak256(raw), raw, revision);
            cursor = (index + 1) % tracks.length;
            await broadcast(raw);
            return;
          }
          if (rows.length === 1) throw Error('A single ballot exceeds the sponsor balance or transaction gas limit.');
          rows = rows.slice(0, Math.ceil(rows.length / 2));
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
