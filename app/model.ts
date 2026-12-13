import type { Address, Hex } from 'viem';
import type { Manifest } from '../storage/manifest.ts';

export interface RecordMetadata {
  digest: Hex;
  title: string;
  manifest?: Manifest;
  metadataError?: string;
}
export interface DemocracyItem extends RecordMetadata {
  address: Address;
  parent: Address;
  parentTopic: Hex;
  rootTopic?: TopicItem;
  launch?: { token: Address; approval: TrustChoice; veto: TrustChoice; bondAsset?: Address; proposalFactory?: Address };
}
export interface TrustChoice { source: Address; specialize: boolean; defaultDelegate: Address }
export interface TopicItem extends RecordMetadata {
  democracy: Address;
  id: Hex;
  parent: Hex;
  approveDelegation: Address;
  vetoDelegation: Address;
  stake: bigint;
  quorum: number;
  startDelay: bigint;
  votingDelay: bigint;
  tabulationDelay: bigint;
  proposalFactory: Address;
}
export interface ProposalItem extends RecordMetadata {
  democracy: Address;
  topic: Hex;
  approval: Address;
  veto: Address;
  settled?: number;
  schedule?: { approval: VotingPeriod; veto: VotingPeriod };
  action?: { destination: Address; data: Hex };
  verified: boolean;
}
export interface Directory {
  democracies: DemocracyItem[];
  topics: TopicItem[];
  proposals: ProposalItem[];
}
export const emptyDirectory: Directory = { democracies: [], topics: [], proposals: [] };
export function shorten(value: string) {
  return value.slice(0, 6) + '…' + value.slice(-4);
}
export function same(a: string, b: string) { return a.toLowerCase() === b.toLowerCase(); }
export const outcomes = ['Executed', 'Rejected', 'Vetoed', 'Permission revoked', 'Cancelled before finalization'];

export interface VotingPeriod { start: bigint; end: bigint; last: bigint }

export function proposalPhase(item: ProposalItem, block: bigint) {
  if (item.settled !== undefined) return 'settled';
  if (!item.schedule) return 'open';
  const { approval, veto } = item.schedule;
  if ([approval, veto].some(p => block >= p.start && block <= p.end)) return 'voting';
  if (block < approval.start && block < veto.start) return 'scheduled';
  if (block <= approval.last || block <= veto.last) return 'counting';
  // The deadlines alone cannot tell us whether execution or proofs are pending.
  return 'open';
}
