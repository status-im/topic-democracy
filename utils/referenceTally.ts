import { encodeAbiParameters, hashTypedData, isHex, keccak256, maxUint256, recoverAddress, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';
import { ballot, Blank, isChoice, type Choice } from './signedVote.ts';

/** Packed journal and assertedTotals storage order. */
export const tallyKeys = ['approve', 'reject', 'conflict', 'blank', 'unrepresented', 'eligibleWeight'] as const;

export function passesQuorum(quorum: number, { approve, reject, blank }: { approve: bigint; reject: bigint; blank: bigint },
  supply?: bigint) {
  if (quorum === 2) return approve > reject;
  if (supply === undefined) throw Error('Missing closing supply for quorum');
  if (approve <= reject || blank >= supply) return false;
  const denominator = supply - blank;
  return approve > (quorum === 0 ? (3n * denominator) / 5n : denominator / 2n);
}

export type InboxEntry = { batch: Hex } | { direct: { voter: Address; choice: number } };
export type Election = {
  chainId: number; track: Address; action: Hex; token: Address; delegation: Address;
  close: number; quorum: number; inbox: InboxEntry[]; holders: Address[]; nodes: Address[];
};
export type Outcome = 0 | Choice | 3;
const halfOrder = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const batchWords = [{ type: 'bytes32' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'uint256' }] as const;
const directWords = [{ type: 'bytes32' }, { type: 'uint8' }, { type: 'address' }, { type: 'uint8' }] as const;
export const key = (address: Address) => address.toLowerCase() as Address;

/** Rebuild the on-chain ordered commitment, then reduce every accepted record to its final choice. */
export async function replayInbox(chainId: number, track: Address, inbox: readonly InboxEntry[]) {
  let digest: Hex = zeroHash, count = 0n;
  const signed = new Map<Address, Outcome>();
  const direct = new Map<Address, Outcome>();
  const hashes = {
    1: hashTypedData(ballot(chainId, track, 1)),
    2: hashTypedData(ballot(chainId, track, 2)),
    [Blank]: hashTypedData(ballot(chainId, track, Blank))
  };
  // A byte-identical record can affect its signer only once. Bound memory independently of distinct record count.
  const seen = new Set<string>();
  for (const entry of inbox) {
    if ('direct' in entry) {
      const { voter, choice } = entry.direct;
      if (!isChoice(choice)) throw Error('Invalid direct choice');
      digest = keccak256(encodeAbiParameters(directWords, [digest, 2, voter, choice]));
      ++count;
      direct.set(key(voter), choice);
      continue;
    }
    const batch = entry.batch;
    const n = (batch.length - 2) / 132;
    if (!isHex(batch, { strict: true }) || n === 0 || !Number.isInteger(n)) throw Error('Invalid packed batch length or encoding');
    digest = keccak256(encodeAbiParameters(batchWords, [digest, 1, keccak256(batch), BigInt(n)]));
    count += BigInt(n);
    for (let offset = 2; offset < batch.length; offset += 132) {
      const record = batch.slice(offset, offset + 132);
      if (seen.has(record)) continue;
      if (seen.size === 4096) seen.clear();
      seen.add(record);
      const choice = Number.parseInt(record.slice(0, 2), 16);
      if (!isChoice(choice)) continue;
      const v = Number.parseInt(record.slice(130), 16);
      if (v !== 0 && v !== 1 && v !== 27 && v !== 28 || BigInt('0x' + record.slice(66, 130)) > halfOrder) continue;
      let voter: Address;
      try { voter = key(await recoverAddress({ hash: hashes[choice], signature: `0x${record.slice(2)}` })); }
      catch { continue; } // Invalid curve scalar or recovery point.
      if (voter === zeroAddress) continue;
      const prior = signed.get(voter);
      signed.set(voter, prior === undefined || prior === choice ? choice : 3);
    }
  }
  for (const [voter, choice] of direct) signed.set(voter, choice);
  return { digest, count, choices: signed };
}

/** Every queried holder and edge is from one snapshot. Missing edges and excess uint256 supply fail closed. */
export function allocateWeight(weights: ReadonlyMap<Address, bigint>, edges: ReadonlyMap<Address, Address>,
  choices: ReadonlyMap<Address, Outcome>, expectedWeight: bigint) {
  const outcomes = new Map(choices);
  const totals = [0n, 0n, 0n, 0n, 0n];
  let sum = 0n;
  for (const [holder, weight] of weights) {
    if (weight < 0n || (sum += weight) > maxUint256) throw Error('Invalid or overflowing holder weight');
    if (weight === 0n) continue;
    let node = holder;
    const path = new Set<Address>();
    while (!outcomes.has(node) && !path.has(node)) {
      path.add(node);
      const next = edges.get(node);
      if (next === undefined) throw Error('Missing closing-block delegation for ' + node);
      node = next;
    }
    const result = outcomes.get(node) ?? 0;
    for (const address of path) outcomes.set(address, result);
    totals[result] += weight;
  }
  if (sum !== expectedWeight) throw Error(`Incomplete electorate: found ${sum} of ${expectedWeight} eligible units.`);
  return { approve: totals[2], reject: totals[1], conflict: totals[3], blank: totals[Blank], unrepresented: totals[0], eligibleWeight: sum };
}
