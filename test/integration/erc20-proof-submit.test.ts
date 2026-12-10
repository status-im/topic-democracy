import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, parseAbi } from 'viem';
import { prepareERC20Adapter, proveERC20Weight, storageWeightAbi } from '../../app/actions-ui/erc20Proof.ts';
import type { SubmitProof } from '../../app/actions-ui/proofSnapshot.ts';
import { startProofChain } from './proofChain.ts';

test('regular ERC-20 setup checks the layout, reuses permissionless deployments and proves historical supply and balances', async t => {
  const { client, mined, deploy, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [holder, relayer, newcomer] = await client.getAddresses();
  const token = await deploy('TestToken');
  const factory = await deploy('ERC20StorageWeightFactory');
  const abi = parseAbi(['function mint(uint256)', 'function transfer(address,uint256) returns (bool)']);
  const close = (await mined(client.writeContract({ address: token, abi, functionName: 'mint', args: [120n], account: holder }))).blockNumber;
  const calls: string[] = [];
  const transact: SubmitProof = async call => {
    calls.push(call.functionName);
    return mined(client.writeContract({ ...call, account: relayer }));
  };
  const layout = { asset: token, balancesSlot: 1n, totalSupplySlot: 0n };
  await assert.rejects(prepareERC20Adapter(reader, transact, factory, { ...layout, balancesSlot: 2n }, holder), /storage layout/);
  await assert.rejects(prepareERC20Adapter(reader, transact, factory, { ...layout, totalSupplySlot: 1n }, holder), /storage layout/);
  const adapter = await prepareERC20Adapter(reader, transact, factory, layout, holder);
  assert.equal(await prepareERC20Adapter(reader, transact, factory, layout, holder), adapter);
  assert.deepEqual(calls, ['getOrCreate']);
  await mined(client.writeContract({ address: token, abi, functionName: 'transfer', args: [newcomer, 50n], account: holder }));
  await mined(client.writeContract({ address: token, abi, functionName: 'mint', args: [600n], account: newcomer }));

  let decline = true;
  const resume: SubmitProof = call => {
    if (decline && call.functionName === 'proveSupply') throw Error('Declined supply proof');
    return transact(call);
  };
  await assert.rejects(proveERC20Weight(reader, resume, adapter, close), /Declined supply proof/);
  await mineTo(close + 260n);
  decline = false;
  assert.match(await proveERC20Weight(reader, resume, adapter, close), /supply proven.*120 base units/);
  assert.match(await proveERC20Weight(reader, resume, adapter, close, holder), /120 base units/);
  assert.match(await proveERC20Weight(reader, resume, adapter, close, newcomer), /0 base units/);
  assert.match(await proveERC20Weight(reader, resume, adapter, close, newcomer), /0 base units/);
  assert.match(await proveERC20Weight(reader, resume, adapter, close), /120 base units/);
  assert.deepEqual(calls, ['getOrCreate', 'proveToken', 'proveSupply', 'proveBalance', 'proveBalance']);
  assert.equal(await reader.readContract({ address: adapter, abi: storageWeightAbi, functionName: 'balanceOfAt', args: [holder, close] }), 120n);
  await assert.rejects(proveERC20Weight(reader, resume, adapter, close - 1n, holder), /256-block window/);
});
