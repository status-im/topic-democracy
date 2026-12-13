import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress, toHex, zeroAddress, zeroHash } from 'viem';
import type { PublicClient } from 'viem';
import { GovernanceIndex } from '../../app/directory.ts';
import { createManifestStore } from '../../storage/manifest.ts';

test('consecutive scans match choices and results by democracy and approval', async () => {
  const address = (n: number) => toHex(n, { size: 20 });
  const root = address(0xabc), child = address(0xdef), shared = address(0xbbb), other = address(0xccc);
  const launches = [root, child].map(democracy => ({
    args: { democracy, parent: democracy === root ? zeroAddress : root, parentTopic: zeroHash, manifestHash: zeroHash },
  }));
  // Reuse an approval across democracies and give the root a second proposal.
  const proposals = [
    { address: root, approval: shared }, { address: child, approval: shared }, { address: root, approval: other },
  ].map((p, i) => ({ ...p, values: [zeroHash, toHex(i + 1, { size: 32 })], tracks: [address(10 + i), address(20 + i)] }));
  const created = proposals.flatMap(({ address, approval, values, tracks }) => [
    { address, blockHash: toHex(1, { size: 32 }), eventName: 'ProposalCreated', args: { approval, veto: zeroAddress, topic: zeroHash, manifestHash: zeroHash } },
    { address, eventName: 'ParameterChoices', args: { approval, destination: root, selector: '0x12345678', values, tracks } },
  ]);
  const results = [
    { address: root, eventName: 'ProposalSettled', args: { approval: other, outcome: 1 } },
    { address: getAddress(child), eventName: 'ParameterSelected', args: { approval: getAddress(shared), value: proposals[1].values[1] } },
    { address: child, eventName: 'ProposalSettled', args: { approval: shared, outcome: 0 } },
  ];
  let head = 1n;
  const client = {
    async getBlock({ blockNumber = head }) { return { number: blockNumber, hash: toHex(blockNumber, { size: 32 }) }; },
    async getLogs({ event, fromBlock }: { event?: unknown; fromBlock: bigint }) {
      if (event) return fromBlock === 1n ? launches : [];
      return fromBlock === 1n ? created : results;
    },
    async getTransaction() { return undefined; },
    async readContract({ functionName }: { functionName: string }) {
      return functionName === 'proposalAction' ? [root, '0x12345678'] : {};
    },
  } as unknown as PublicClient;
  const config = { chainId: 31337, deploymentBlock: 1, gateways: [], rpcUrl: '', addresses: {
    Democracy: root, DemocracyFactory: address(1), DelegationFactory: address(2), ProposalFactory: address(3), MiniMeToken: address(4),
  } };
  const index = new GovernanceIndex(client, config, createManifestStore(config));
  const first = await index.scan();
  const before = structuredClone(first.directory.proposals);
  head++;
  const next = await index.scan();
  assert.equal(next.continued, true);
  assert.ok(next.directory.proposals.every(p => p.creationBlockHash === toHex(1, { size: 32 })));
  assert.deepEqual(next.directory.proposals.map(p => [p.democracy, p.approval, p.parameter?.values, p.parameter?.tracks]),
    proposals.map(p => [p.address, p.approval, p.values, p.tracks]));
  assert.deepEqual(next.directory.proposals.map(p => [p.parameter?.selected, p.settled]),
    [[undefined, undefined], [proposals[1].values[1], 0], [undefined, 1]]);
  assert.deepEqual(first.directory.proposals, before);
});
