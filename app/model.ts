import { getAddress, type Address, type Hex } from 'viem';
import type { Manifest } from '../storage/manifest.ts';

export const MAX_QUORUM_EXCEPTIONS = 32;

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
  initialQuorumExceptions?: readonly Address[];
  quorumExceptions?: readonly Address[];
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
export function uniqueAccounts(accounts: readonly Address[]) {
  return [...new Set(accounts.map(account => getAddress(account)))];
}
export function sameAccounts(a: readonly Address[], b: readonly Address[]) {
  const first = uniqueAccounts(a), second = uniqueAccounts(b);
  return first.length === second.length && first.every(owner => second.includes(owner));
}
export const outcomes = ['Executed', 'Rejected', 'Vetoed', 'Permission revoked', 'Cancelled with unfinished tally'];
