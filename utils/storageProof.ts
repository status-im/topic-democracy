import { fromRlp, keccak256, toRlp, type FromRlpReturnType, type Hex } from 'viem';

/**
 * Geth omits nodes shorter than 32 bytes when they are embedded in a parent.
 * The Solidity verifier consumes one node per step along the queried key.
 * Pass keccak256(address) for an account or keccak256(slot) for a storage word.
 */
export function expandProofNodes(proof: readonly Hex[], secureKey: Hex): Hex[] {
  if (!/^0x[0-9a-f]{64}$/i.test(secureKey)) throw new Error('Expected a 32-byte trie key');
  if (proof.length === 0 || (proof.length === 1 && proof[0] === '0x80')) return [];

  const expanded: Hex[] = [];
  let path = secureKey.slice(2).toLowerCase();
  let encoded = proof[0];
  let next = 1;
  for (;;) {
    expanded.push(encoded);
    const node = fromRlp(encoded);
    if (typeof node === 'string') throw new Error('Expected an RLP trie node list');
    let child: FromRlpReturnType<'hex'>;
    if (node.length === 17) {
      if (path.length === 0) break;
      child = node[Number.parseInt(path[0], 16)];
      path = path.slice(1);
    } else if (node.length === 2) {
      const prefix = node[0];
      if (typeof prefix !== 'string' || !/^0x[0-3][0-9a-f]/i.test(prefix)) {
        throw new Error('Invalid compact trie path');
      }
      if (prefix[2] === '2' || prefix[2] === '3') break; // A leaf ends either type of proof.
      const nibbles = prefix.slice(prefix[2] === '1' ? 3 : 4);
      if (!path.startsWith(nibbles)) break; // Divergent extension proves absence.
      path = path.slice(nibbles.length);
      child = node[1];
    } else {
      throw new Error('Invalid trie node length');
    }
    if (child === '0x') break;
    if (typeof child === 'string') {
      if (next >= proof.length || keccak256(proof[next]) !== child) throw new Error('Missing or mismatched trie node');
      encoded = proof[next++];
    } else {
      encoded = toRlp(child);
      if (encoded === proof[next]?.toLowerCase()) next++; // Some RPCs already include the embedded node.
    }
  }
  if (next !== proof.length) throw new Error('Unused trie proof nodes');
  return expanded;
}
