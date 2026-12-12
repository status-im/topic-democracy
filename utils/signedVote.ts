import { concatHex, hashTypedData, keccak256, size } from 'viem';
import type { Address, Hex } from 'viem';

export function ballot(chainId: number, proposal: Address, choice: 1 | 2) {
  return {
    domain: { name: 'Topic Democracy', version: '1', chainId, verifyingContract: proposal },
    types: { Ballot: [{ name: 'choice', type: 'uint8' }] },
    primaryType: 'Ballot',
    message: { choice }
  } as const;
}

export function voteLeaf(data: ReturnType<typeof ballot>, voter: Address, signature: Hex) {
  if (size(signature) !== 65) throw new Error('Expected a 65-byte ballot signature');
  return keccak256(concatHex(['0x00', hashTypedData(data), voter, signature]));
}

export function hashPair(a: Hex, b: Hex) {
  return keccak256(concatHex(BigInt(a) < BigInt(b) ? [a, b] : [b, a]));
}

// An unpaired node is carried into the next level unchanged.
export function ballotTree(leaves: readonly Hex[]) {
  if (!leaves.length || leaves.some(leaf => size(leaf) !== 32)) throw new Error('Expected 32-byte ballot leaves');
  const first = [...new Set(leaves.map(leaf => leaf.toLowerCase() as Hex))].sort();
  const leafIndices = new Map<Hex, number>();
  first.forEach((leaf, index) => leafIndices.set(leaf, index));
  const levels = [first];
  let layer = first;
  while (layer.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      next.push(i + 1 < layer.length ? hashPair(layer[i], layer[i + 1]) : layer[i]);
    }
    levels.push(next);
    layer = next;
  }
  return {
    root: layer[0],
    proof(leaf: Hex) {
      let index = leafIndices.get(leaf.toLowerCase() as Hex);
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
