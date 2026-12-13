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
  creationBlockHash: Hex;
  topic: Hex;
  approval: Address;
  veto: Address;
  settled?: number;
  action?: { destination: Address; data: Hex; signature?: string };
  parameter?: { values: readonly Hex[]; tracks: readonly Address[]; selected?: Hex };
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
export const outcomes = ['Executed', 'Rejected', 'Vetoed', 'Permission revoked', 'Cancelled with unfinished tally', 'No winning value'];
