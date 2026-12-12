import test from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { zeroAddress, type Address } from 'viem';
import { ballot, hashPair, type Choice } from '../../utils/signedVote.ts';
import { leafFor, makeFile, mergeBallots, readBallotFile, treeFor } from '../../app/actions-ui/ballotFiles.ts';

const chainId = 31337;
const proposal: Address = '0xa000000000000000000000000000000000000000';
async function signed(choice: Choice) {
  const account = privateKeyToAccount(generatePrivateKey());
  const signature = await account.signTypedData(ballot(chainId, proposal, choice));
  return { voter: account.address, signature, choice };
}
test('export, import and merge preserve the root and each reveal proof, including position zero', async () => {
  const votes = await Promise.all([signed(2), signed(4), signed(1)]);
  const original = treeFor(chainId, proposal, votes);
  const exported = JSON.stringify(makeFile(chainId, proposal, votes, '0'));
  const restored = await readBallotFile(exported, chainId, proposal);
  assert.equal(restored.position, '0');
  const combined = mergeBallots(chainId, proposal, [...restored.votes.toReversed(), ...votes]);
  assert.equal(combined.length, 3);
  const tree = treeFor(chainId, proposal, combined);
  assert.equal(tree.root, original.root);
  for (const vote of combined) {
    const leaf = leafFor(chainId, proposal, vote);
    assert.equal(tree.proof(leaf).reduce(hashPair, leaf), original.root);
  }
});
test('ballots reject wrong track, chain, signer, choice, oversized files and invalid positions', async () => {
  const vote = await signed(2);
  const file = makeFile(chainId, proposal, [vote]);
  const imported = (value: unknown) => readBallotFile(JSON.stringify(value), chainId, proposal);
  await assert.rejects(imported({ ...file, proposal: zeroAddress }), /network, proposal track/);
  await assert.rejects(imported({ ...file, chainId: 1 }), /network, proposal track/);
  await assert.rejects(imported({ ...file, ballots: [{ ...vote, voter: zeroAddress }] }), /signature does not match/);
  await assert.rejects(imported({ ...file, ballots: [{ ...vote, choice: 1 }] }), /signature does not match/);
  await assert.rejects(imported({ ...file, ballots: [{ ...vote, choice: 4 }] }), /signature does not match/);
  for (const choice of [0, 3, 5, '4']) {
    await assert.rejects(imported({ ...file, ballots: [{ ...vote, choice }] }), /Malformed ballot/);
  }
  await assert.rejects(imported({ ...file, position: '-1' }), /position/);
  await assert.rejects(readBallotFile(' '.repeat(512 * 1024 + 1), chainId, proposal), /exceeds/);
});
