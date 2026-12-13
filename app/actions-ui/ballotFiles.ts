import { getAddress, isAddress, recoverTypedDataAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { ballot, ballotTree, voteLeaf } from '../../utils/signedVote.ts';

export type SignedBallot = { voter: Address; choice: 1 | 2; signature: Hex };
type Batch = { version: 1; format: 'topic-democracy-ballots'; chainId: number; proposal: Address; ballots: SignedBallot[]; position?: string };
export const batchLimit = 512;
export function makeFile(chainId: number, proposal: Address, ballots: SignedBallot[], position?: string): Batch {
  return { format: 'topic-democracy-ballots', version: 1, chainId, proposal, ballots, ...(position ? { position } : {}) };
}
export function leafFor(chainId: number, proposal: Address, vote: SignedBallot) {
  return voteLeaf(ballot(chainId, proposal, vote.choice), vote.voter, vote.signature);
}
export function mergeBallots(chainId: number, proposal: Address, records: SignedBallot[]) {
  const unique = new Map(records.map(v => [leafFor(chainId, proposal, v), v]));
  if (unique.size > batchLimit) throw Error(`A portable batch can hold up to ${batchLimit} ballots.`);
  return [...unique.values()];
}
export function treeFor(chainId: number, proposal: Address, votes: SignedBallot[]) {
  return ballotTree(votes.map(v => leafFor(chainId, proposal, v)));
}
export async function readBallotFile(text: string, chainId: number, proposal: Address) {
  if (text.length > 512 * 1024) throw Error('Ballot file exceeds 512 KiB.');
  const batch: unknown = JSON.parse(text);
  if (!batch || typeof batch !== 'object' || !('format' in batch) || batch.format !== 'topic-democracy-ballots' ||
      !('version' in batch) || batch.version !== 1 || !('chainId' in batch) || batch.chainId !== chainId ||
      !('proposal' in batch) || typeof batch.proposal !== 'string' || batch.proposal.toLowerCase() !== proposal.toLowerCase()) {
    throw Error('Ballot file must match this network, proposal track, and format version.');
  }
  if (!('ballots' in batch) || !Array.isArray(batch.ballots) || !batch.ballots.length || batch.ballots.length > batchLimit) throw Error('Invalid ballot count.');
  const votes: SignedBallot[] = [];
  for (const input of batch.ballots) {
    if (!input || !isAddress(input.voter) || (input.choice !== 1 && input.choice !== 2) ||
        typeof input.signature !== 'string' || !/^0x[\da-f]{130}$/i.test(input.signature)) throw Error('Malformed ballot.');
    const vote: SignedBallot = { voter: getAddress(input.voter), choice: input.choice, signature: input.signature.toLowerCase() as Hex };
    const s = BigInt('0x' + vote.signature.slice(66, 130));
    const v = parseInt(vote.signature.slice(130), 16);
    if (s > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n || ![0, 1, 27, 28].includes(v)) throw Error('Signature is incompatible with the proposal.');
    const signer = await recoverTypedDataAddress({ ...ballot(chainId, proposal, vote.choice), signature: vote.signature });
    if (signer !== vote.voter) throw Error('Ballot signature does not match its voter.');
    votes.push(vote);
  }
  const position = 'position' in batch ? batch.position : undefined;
  if (position !== undefined && (typeof position !== 'string' || !/^\d{1,78}$/.test(position) || BigInt(position) >= 2n ** 256n)) throw Error('Invalid batch position.');
  return { votes: mergeBallots(chainId, proposal, votes), position };
}

export function downloadBallot(name: string, contents: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(contents, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = name;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
