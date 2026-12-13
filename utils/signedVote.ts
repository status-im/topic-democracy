import { concatHex, hashTypedData, isHex, keccak256 } from 'viem';
import type { Address, Hex } from 'viem';

// Null (0) and Conflict (3) are tally states, never ballot choices.
export const Blank = 4;
export type Choice = 1 | 2 | typeof Blank;
export function isChoice(value: unknown): value is Choice {
  return value === 1 || value === 2 || value === Blank;
}

export function ballot(chainId: number, proposal: Address, choice: Choice) {
  if (!isChoice(choice)) throw Error('Invalid ballot choice');
  return {
    domain: { name: 'Topic Democracy', version: '1', chainId, verifyingContract: proposal },
    types: { Ballot: [{ name: 'choice', type: 'uint8' }] },
    primaryType: 'Ballot',
    message: { choice }
  } as const;
}

function hasWidth(value: Hex, bytes: number) {
  return isHex(value) && value.length === 2 + bytes * 2;
}

export function voteLeaf(data: ReturnType<typeof ballot>, voter: Address, signature: Hex) {
  if (!hasWidth(voter, 20)) throw new Error('Expected a 20-byte voter address');
  if (!hasWidth(signature, 65)) throw new Error('Expected a 65-byte ballot signature');
  return keccak256(concatHex(['0x00', hashTypedData(data), voter, signature]));
}

function normalizeNode(node: Hex): Hex {
  if (!hasWidth(node, 32)) throw new Error('Expected a 32-byte Merkle node');
  return node.toLowerCase() as Hex;
}

// Equal-width lowercase hex strings sort in byte order.
function hashNodes(a: Hex, b: Hex) {
  return keccak256(concatHex(a < b ? [a, b] : [b, a]));
}

export function hashPair(a: Hex, b: Hex) {
  return hashNodes(normalizeNode(a), normalizeNode(b));
}

// An unpaired node is carried into the next level unchanged.
export function ballotTree(leaves: readonly Hex[]) {
  if (!leaves.length) throw new Error('Expected at least one ballot leaf');
  const first = [...new Set(leaves.map(normalizeNode))].sort();
  const leafIndices = new Map<Hex, number>();
  first.forEach((leaf, index) => leafIndices.set(leaf, index));
  const levels = [first];
  let layer = first;
  while (layer.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      next.push(i + 1 < layer.length ? hashNodes(layer[i], layer[i + 1]) : layer[i]);
    }
    levels.push(next);
    layer = next;
  }
  return {
    root: layer[0],
    proof(leaf: Hex) {
      let index = leafIndices.get(normalizeNode(leaf));
      if (index === undefined) throw new Error('Ballot absent from tree');
      const siblings: Hex[] = [];
      for (const level of levels.slice(0, -1)) {
        const sibling = index % 2 === 0 ? index + 1 : index - 1;
        if (sibling < level.length) siblings.push(level[sibling]);
        index = Math.floor(index / 2);
      }
      return siblings;
    }
  };
}
