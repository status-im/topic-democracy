import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  createTestClient, encodeAbiParameters, getContract, http, isHex, keccak256, parseAbi,
  parseEventLogs, publicActions, toHex, walletActions, zeroAddress, zeroHash
} from 'viem';
import type { Abi, Address, Hash, Hex } from 'viem';
import { foundry } from 'viem/chains';
import { expandProofNodes } from '../../utils/storageProof.ts';

const run = promisify(execFile);
const deploymentEvent = parseAbi(['event InstanceCreated(address instance)']);
const adapterAbi = parseAbi([
  'function pinBlock(uint256 height)', 'function proveToken(uint256 height,bytes headerRlp,bytes[] accountProof)',
  'function proveBalance(uint256 height,address holder,bytes[] nodes)', 'function proveSupply(uint256 height,bytes[] nodes)',
  'function balanceOfAt(address holder,uint256 height) view returns (uint256)',
  'function totalSupplyAt(uint256 height) view returns (uint256)'
]);

test('a third party proves a past ERC20 balance and counts it for the holder’s elected delegate',
  { timeout: 60_000 }, async t => {
    const anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--hardfork', 'cancun'],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const closed = once(anvil, 'close');
    t.after(async () => { anvil.kill(); await closed; });
    let rpcUrl: string | undefined;
    for await (const line of createInterface({ input: anvil.stdout })) {
      const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
      if (port) { rpcUrl = `http://127.0.0.1:${port}`; break; }
    }
    assert.ok(rpcUrl);
    const client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpcUrl), cacheTime: 0 })
      .extend(publicActions).extend(walletActions);
    const [deployer, holder, delegate, relayer, recipient] = await client.getAddresses();

    async function mined(transaction: Promise<Hash>) {
      const receipt = await client.waitForTransactionReceipt({ hash: await transaction });
      assert.equal(receipt.status, 'success');
      return receipt;
    }
    async function deploy(name: string, args: readonly unknown[] = []) {
      const path = new URL(`../../out/${name}.sol/${name}.json`, import.meta.url);
      const { abi, bytecode } = JSON.parse(await readFile(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
      const receipt = await mined(client.deployContract({ account: deployer, abi, bytecode: bytecode.object, args }));
      assert.ok(receipt.contractAddress);
      return receipt.contractAddress;
    }
    async function created(transaction: Promise<Hash>) {
      const receipt = await mined(transaction);
      const [event] = parseEventLogs({ abi: deploymentEvent, logs: receipt.logs, strict: true });
      return event.args.instance;
    }
    async function mineTo(target: bigint) {
      const height = await client.getBlockNumber();
      if (target > height) await client.mine({ blocks: Number(target - height) });
    }

    const token = getContract({ client, address: await deploy('TestToken'), abi: parseAbi([
      'function mint(uint256)', 'function transfer(address,uint256) returns (bool)',
      'function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)'
    ]) });
    await mined(token.write.mint([100n], { account: holder }));
    // StandardToken stores totalSupply at slot 0 and balances at mapping slot 1.
    const adapter = getContract({ client, abi: adapterAbi, address: await deploy('ERC20StorageWeight', [token.address, 1n, 0n]) });
    const current = await client.getBlockNumber();
    assert.equal(await adapter.read.balanceOfAt([holder, current]), 100n);
    assert.equal(await adapter.read.totalSupplyAt([current]), 100n);
    const delegationFactory = getContract({ client, address: await deploy('DelegationFactory', [await deploy('Delegation')]),
      abi: parseAbi(['function createDelegation(address parent) returns (address)']) });
    const delegation = getContract({ client, address: await created(delegationFactory.write.createDelegation([zeroAddress], { account: deployer })),
      abi: parseAbi(['function delegate(address to)']) });
    await mined(delegation.write.delegate([delegate], { account: holder }));
    const factory = getContract({ client, address: await deploy('ProposalFactory', [await deploy('Proposal')]),
      abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']) });
    const start = await client.getBlockNumber() + 2n;
    const proposal = getContract({ client, address: await created(factory.write.createProposal([
      adapter.address, delegation.address, zeroHash, 300n, start, 3n, 1
    ], { account: deployer })), abi: parseAbi([
      'function voteDirect(uint8)', 'function voteBlockEnd() view returns (uint256)',
      'function tabulationBlockEnd() view returns (uint256)', 'function tabulateDelegated(address,bool)',
      'function tabulated(address) view returns (address)', 'function results(uint8) view returns (uint256)',
      'function finalize()', 'function isApproved() view returns (bool)'
    ]) });
    await mineTo(start);
    await mined(proposal.write.voteDirect([2], { account: delegate }));
    const close = await proposal.read.voteBlockEnd();
    await mineTo(close);
    // All token activity goes directly to the unmodified ERC20. The proof sender has no role or allowance.
    await mined(token.write.transfer([recipient, 90n], { account: holder }));
    await mined(token.write.mint([1_000n], { account: recipient }));
    assert.equal(await token.read.balanceOf([holder]), 10n);
    assert.equal(await token.read.totalSupply(), 1_100n);
    await mined(adapter.write.pinBlock([close], { account: relayer }));
    const header = (await run('cast', ['block', String(close), '--raw', '--rpc-url', rpcUrl], { windowsHide: true })).stdout.trim();
    assert.ok(isHex(header));
    assert.equal(keccak256(header), (await client.getBlock({ blockNumber: close })).hash);

    function balanceSlot(owner: Address) {
      return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, 1n]));
    }
    const keys = [balanceSlot(holder), balanceSlot(recipient), toHex(0n, { size: 32 })];
    const snapshot = await client.getProof({ address: token.address, storageKeys: keys, blockNumber: close });
    const later = await client.getProof({ address: token.address, storageKeys: [keys[0]] });
    function nodes(key: Hash) {
      const slot = snapshot.storageProof.find(row => BigInt(row.key) === BigInt(key));
      assert.ok(slot);
      return expandProofNodes(slot.proof, keccak256(key));
    }
    await mineTo(close + 257n);
    // Only the pinned hash is retained so far. Proving a token account and its slots still works.
    await assert.rejects(adapter.simulate.pinBlock([close - 1n], { account: relayer }));
    const accountKey = keccak256(token.address);
    await assert.rejects(adapter.simulate.proveToken([close, header, expandProofNodes(later.accountProof, accountKey)], { account: relayer }));
    await mined(adapter.write.proveToken([close, header, expandProofNodes(snapshot.accountProof, accountKey)], { account: relayer }));
    await assert.rejects(adapter.read.balanceOfAt([recipient, close]));
    await assert.rejects(adapter.read.totalSupplyAt([close]));
    await assert.rejects(proposal.simulate.tabulateDelegated([holder, false], { account: relayer }));
    const laterBalanceProof = expandProofNodes(later.storageProof[0].proof, keccak256(keys[0]));
    await assert.rejects(adapter.simulate.proveBalance([close, holder, laterBalanceProof], { account: relayer }));
    await mined(adapter.write.proveBalance([close, holder, nodes(keys[0])], { account: relayer }));
    await mined(adapter.write.proveBalance([close, recipient, nodes(keys[1])], { account: relayer }));
    await mined(adapter.write.proveSupply([close, nodes(keys[2])], { account: relayer }));
    assert.equal(await adapter.read.balanceOfAt([recipient, close]), 0n);
    assert.equal(await adapter.read.balanceOfAt([holder, close]), 100n);
    assert.equal(await adapter.read.totalSupplyAt([close]), 100n);
    await mined(proposal.write.tabulateDelegated([holder, false], { account: relayer }));
    assert.equal((await proposal.read.tabulated([holder])).toLowerCase(), delegate.toLowerCase());
    assert.equal(await proposal.read.results([2]), 100n);
    await mineTo(await proposal.read.tabulationBlockEnd() + 1n);
    await mined(proposal.write.finalize({ account: relayer }));
    assert.equal(await proposal.read.isApproved(), true);
  });
