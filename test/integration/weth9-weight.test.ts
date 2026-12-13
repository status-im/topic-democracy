import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createPublicClient, custom, getContract, keccak256, parseAbi, parseEventLogs, toFunctionSelector, zeroAddress, zeroHash, type Hash, type Hex } from 'viem';
import { mainnetWETH9CodeHash, prepareWETH9Adapter, proveERC20Weight, storageWeightAbi } from '../../app/actions-ui/erc20Proof.ts';
import { checkClaimWindow, type SubmitProof } from '../../app/actions-ui/proofSnapshot.ts';
import { startProofChain } from './proofChain.ts';

test('WETH9 proofs keep unattributed ETH out of holder weight while preserving the reported quorum denominator', async t => {
  const { client, mined, deploy, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [relayer, holder] = await client.getAddresses();
  const token = await deploy('WrappedLedgerFixture');
  if (process.env.WETH9_TEST_BYTECODE) {
    const bytecode = (await readFile(process.env.WETH9_TEST_BYTECODE, 'utf8')).trim() as Hex;
    assert.equal(keccak256(bytecode), mainnetWETH9CodeHash);
    await client.setCode({ address: token, bytecode });
    await client.mine({ blocks: 1 });
  }
  const abi = parseAbi(['function deposit() payable', 'function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);
  const wrapped = getContract({ address: token, abi, client });
  await mined(wrapped.write.deposit({ value: 100n, account: holder }));
  // Priority fees paid to WETH9 as a block beneficiary deliver ETH without calling its deposit function.
  await client.setCoinbase({ address: token });
  await mined(client.sendTransaction({ account: relayer, to: holder, value: 0n, maxPriorityFeePerGas: 2n, maxFeePerGas: 2_000_000_000n }));
  await client.setCoinbase({ address: zeroAddress });
  const supply = await wrapped.read.totalSupply();
  assert.equal(supply, 42_100n);
  assert.equal(await wrapped.read.balanceOf([holder]), 100n);

  const calls: string[] = [];
  const submit: SubmitProof = call => { calls.push(call.functionName); return mined(client.writeContract({ ...call, account: relayer })); };
  const registry = await deploy('ERC20StorageWeightFactory');
  const hash = keccak256((await client.getCode({ address: token }))!);
  await assert.rejects(prepareWETH9Adapter(reader, submit, registry, token, zeroHash), /reviewed code hash/);
  const adapter = await prepareWETH9Adapter(reader, submit, registry, token, hash);
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const image = await reader.readContract({ address: verifier, abi: parseAbi(['function IMAGE() view returns(bytes32)']), functionName: 'IMAGE' });
  const bondToken = await deploy('TestToken');
  for (const [collateral, minimum] of [[zeroAddress, 3], [bondToken, 4]] as const) {
    const factory = await deploy('OptimisticProposalFactory', [adapter, true, verifier, image, collateral, 8n, 4n, 3600n, 3600n, relayer]);
    const at = await client.getBlockNumber();
    const check = (blocks: number) => checkClaimWindow(reader, adapter, factory, { tabulationDelay: String(blocks), quorum: 1 }, at);
    await check(minimum);
    await assert.rejects(check(minimum - 1), new RegExp('at least ' + minimum + ' blocks'));
  }
  assert.equal(await prepareWETH9Adapter(reader, submit, registry, token, hash), adapter);
  const enrolledOnly = [adapter];
  if (hash === mainnetWETH9CodeHash) {
    enrolledOnly.push(await deploy('ERC20StorageWeight', [token, 3n, 0n]));
    enrolledOnly.push(await deploy('ERC20ViewWeight', [token, registry, hash]));
  }
  for (const source of enrolledOnly) {
    await assert.rejects(deploy('PackedProposalFactory', [source, zeroAddress, zeroHash]),
      new RegExp(toFunctionSelector('EnrollmentRequired()') + '|EnrollmentRequired'));
  }
  const deployed = parseAbi(['event InstanceCreated(address instance)']);
  const instance = async (tx: Promise<Hash>) => parseEventLogs({ abi: deployed, logs: (await mined(tx)).logs })[0].args.instance;
  const delegations = getContract({ address: await deploy('DelegationFactory', [await deploy('Delegation')]), client,
    abi: parseAbi(['function createDelegation(address) returns (address)']) });
  const network = await instance(delegations.write.createDelegation([zeroAddress], { account: relayer }));
  const factory = getContract({ address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory'), client,
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']) });
  const start = await client.getBlockNumber() + 2n;
  const proposal = getContract({ address: await instance(factory.write.createProposal([adapter, network, zeroHash, 2n, start, 5n, 1], { account: relayer })), client,
    abi: parseAbi(['function voteDirect(uint8)', 'function enroll(address[])', 'function countHolders(address[])', 'function results(uint8) view returns (uint256)',
      'function coveredWeight() view returns (uint256)', 'function result() view returns (uint8)', 'function finalize()', 'function voteBlockEnd() view returns (uint256)']) });
  await mineTo(start);
  await mined(proposal.write.enroll([[holder]], { account: relayer }));
  await mined(proposal.write.voteDirect([2], { account: holder }));
  const close = await proposal.read.voteBlockEnd();
  await mineTo(close);
  await mined(wrapped.write.deposit({ value: 900n, account: relayer }));
  await proveERC20Weight(reader, submit, adapter, close);
  await proveERC20Weight(reader, submit, adapter, close, holder);
  assert.deepEqual(calls, ['getOrCreateWETH9', 'proveToken', 'proveBalance']);
  assert.equal(await reader.readContract({ address: adapter, abi: storageWeightAbi, functionName: 'totalSupplyAt', args: [close] }), supply);
  await mined(proposal.write.countHolders([[holder]], { account: relayer }));
  assert.equal(await proposal.read.coveredWeight(), 100n);
  assert.equal(await proposal.read.results([2]), 100n);
  await mined(proposal.write.finalize({ account: relayer }));
  assert.equal(await proposal.read.result(), 1); // 100 approvals fail against half of 42,100.
});
