import {
  BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, TransactionNotFoundError,
  TransactionReceiptNotFoundError, createPublicClient, decodeFunctionData, encodeFunctionData, getAddress, http,
  isAddressEqual, keccak256, parseAbi, parseEventLogs, parseTransaction, size,
} from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { packedAbi, packBallots } from '../app/actions-ui/packedInbox.ts';
import { batchLimit } from '../app/actions-ui/ballotFiles.ts';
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

export async function createPublisher(settings: PublisherSettings, store: RelayStore) {
  const { chainId, maxGas, maxFeePerGas, batchSize, confirmations } = settings;
  if (maxGas <= 0n || maxFeePerGas <= 0n || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > batchLimit ||
      !Number.isSafeInteger(confirmations) || confirmations < 1) throw Error('Invalid publication limits.');
  const account = privateKeyToAccount(settings.privateKey);
  const tracks = [...new Set(settings.tracks.map(track => getAddress(track)))];
  const client = createPublicClient({ transport: http(settings.rpcUrl, { retryCount: 0 }), cacheTime: 0 });
  const finality = BigInt(confirmations - 1);
  let cursor = 0;
  let active: Promise<void> | undefined;

  async function checkChain() {
    if (await client.getChainId() !== chainId) throw Error('Publisher RPC chain ID does not match configuration.');
  }
  await checkChain();
  store.bind(chainId, account.address);
  store.failQueuedOutside(chainId, tracks);

  async function checkWindow(track: Address, head: bigint) {
    const query = { address: track, abi: packedAbi, blockNumber: head };
    const code = await client.getCode({ address: track, blockNumber: head });
    if (!code || code === '0x') throw new RelayTrackError('not_packed', 'Track has no deployed code.');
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
    if (head + 1n < start) throw new RelayTrackError('not_open', 'Voting is not open for the next block.');
    if (head >= end) throw new RelayTrackError('closed', 'The voting deadline has passed.');
  }

  async function checkTrack(track: Address) {
    if (!tracks.includes(getAddress(track))) throw new RelayTrackError('not_allowed', 'Track is not sponsored by this relayer.');
    await checkChain();
    await checkWindow(track, await client.getBlockNumber());
  }

  async function broadcast(raw: Hex) {
    const hash = await client.sendRawTransaction({ serializedTransaction: raw });
    if (hash !== keccak256(raw)) throw Error('RPC returned an unexpected transaction hash.');
  }

  type Pending = NonNullable<ReturnType<RelayStore['pending']>>;
  async function reconcile(pending: Pending, head: bigint) {
    const { hash, track, raw } = pending;
    const receipt = await client.getTransactionReceipt({ hash }).catch(error => {
      if (error instanceof TransactionReceiptNotFoundError) return undefined;
      throw error;
    });
    if (receipt) {
      if (head < receipt.blockNumber + finality) return;
      const canonical = async () => (await client.getBlock({ blockNumber: receipt.blockNumber })).hash === receipt.blockHash;
      if (!await canonical()) return;
      if (!receipt.to || !isAddressEqual(receipt.to, track) || !isAddressEqual(receipt.from, account.address) ||
          receipt.transactionHash !== hash) throw Error('RPC returned an inconsistent receipt for the publication.');
      if (receipt.status !== 'success') { store.fail(hash, 'On-chain ballot publication reverted.'); return; }
      const tx = parseTransaction(raw);
      const call = decodeFunctionData({ abi: packedAbi, data: tx.data! });
      if (call.functionName !== 'submitBallots' || !tx.to || !isAddressEqual(tx.to, track) || keccak256(raw) !== hash) {
        throw Error('Stored transaction does not match the signed publication.');
      }
      const body = call.args[0];
      const logs = parseEventLogs({ abi: packedAbi, eventName: 'BallotBatch', logs: receipt.logs, strict: true })
        .filter(log => isAddressEqual(log.address, track));
      if (logs.some(log => log.removed || log.transactionHash !== hash || log.blockHash !== receipt.blockHash ||
          log.blockNumber !== receipt.blockNumber)) throw Error('RPC returned an inconsistent log for the publication.');
      const batch = logs[0]?.args;
      if (logs.length !== 1 || !batch || batch.records !== body ||
          batch.bodyHash !== keccak256(body) || size(body) !== pending.ids.length * 66) {
        store.fail(hash, 'Mined transaction has no matching packed ballot event.');
        return;
      }
      const indexed = await client.readContract({ address: track, abi: packedAbi, functionName: 'batchHash',
        args: [batch.batch], blockNumber: receipt.blockNumber });
      if (!await canonical()) return;
      if (indexed !== batch.bodyHash) { store.fail(hash, 'Indexed batch commitment differs from the mined event.'); return; }
      store.confirm(hash, batch.batch);
      return;
    }

    // A transport failure (including a lost send response) never authorizes signing another transaction.
    const known = await client.getTransaction({ hash }).catch(error => {
      if (error instanceof TransactionNotFoundError) return undefined;
      throw error;
    });
    if (known?.blockNumber != null) return; // The node has the mined transaction but its receipt is still unavailable.
    if (!known && !tracks.includes(getAddress(track))) {
      store.fail(hash, 'Track sponsorship was withdrawn before the RPC observed the transaction.');
      return;
    }
    const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd', blockNumber: head });
    if (head >= end) {
      if (head >= end + finality) store.fail(hash, 'Ballots did not reach the inbox before voting closed.');
      return;
    }
    if (known) return;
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
    const revision = store.revision(chainId);
    const pending = store.pending(chainId);
    if (pending) {
      try { await reconcile(pending, block.number); }
      finally {
        // A stalled nonce must not consume admission capacity for ballots that already missed their window.
        if (store.pending(chainId)) {
          for (const track of tracks) {
            if (!store.next(chainId, track, 1).length) continue;
            const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd',
              blockNumber: block.number }).catch(() => undefined);
            if (end !== undefined && block.number >= end + finality) store.expire(chainId, track);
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
        await checkWindow(track, block.number);
        const base = block.baseFeePerGas;
        if (base == null) throw Error('The sponsor requires an EIP-1559 chain.');
        if (base > maxFeePerGas) continue;
        const tip = await client.estimateMaxPriorityFeePerGas();
        const maxPriorityFeePerGas = tip < maxFeePerGas - base ? tip : maxFeePerGas - base;
        for (;;) {
          const data = encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots', args: [packBallots(rows.map(r => r.vote))] });
          const estimate = await client.estimateGas({ account: account.address, to: track, data, blockTag: 'pending', maxFeePerGas, maxPriorityFeePerGas });
          if (estimate <= maxGas) {
            const gas = estimate + (estimate + 4n) / 5n;
            const nonce = await client.getTransactionCount({ address: account.address, blockTag: 'pending' });
            const raw = await account.signTransaction({ chainId, type: 'eip1559', to: track, nonce, data,
              gas: gas < maxGas ? gas : maxGas, maxFeePerGas, maxPriorityFeePerGas });
            store.markSubmitted(chainId, track, rows.map(r => r.id), keccak256(raw), raw, revision);
            cursor = (index + 1) % tracks.length;
            await broadcast(raw);
            return;
          }
          if (rows.length === 1) throw Error('A single ballot exceeds the configured transaction gas limit.');
          rows = rows.slice(0, Math.ceil(rows.length / 2));
        }
      } catch (error) {
        // Once the signed bytes are durable, recovery owns the nonce, regardless of broadcast outcome.
        if (store.pending(chainId)) throw error;
        if (error instanceof RelayTrackError && error.code === 'closed') {
          const end = await client.readContract({ address: track, abi: packedAbi, functionName: 'voteBlockEnd', blockNumber: block.number });
          if (block.number >= end + finality) store.expire(chainId, track);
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
