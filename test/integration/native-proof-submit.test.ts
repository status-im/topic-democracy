import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, fromRlp, keccak256, parseEther, toHex, toRlp } from 'viem';
import { executionHeader, proveNativeBalance } from '../../app/actions-ui/nativeEthProof.ts';
import { startProofChain } from './proofChain.ts';

test('the dashboard proves native balance through standard RPC and resumes after the header transaction',
  { timeout: 60_000 }, async t => {
    const { client, deploy, mined, mineTo, readHeader } = await startProofChain(t);
    const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
    const [funder, relayer] = await client.getAddresses();
    const holder = '0x1000000000000000000000000000000000000003';
    const absent = '0x1000000000000000000000000000000000000004';
    const adapter = await deploy('NativeETHWeight');
    const deposit = await mined(client.sendTransaction({ account: funder, to: holder, value: parseEther('2.5') }));
    const close = deposit.blockNumber;
    const block = await reader.request({ method: 'eth_getBlockByNumber', params: [toHex(close), false] });
    assert.ok(block);
    const canonical = await readHeader(close);
    assert.equal(executionHeader(block), canonical);
    assert.throws(() => executionHeader({ ...block, gasUsed: '0x0' }), /header fields/);
    const cancunFields = fromRlp(canonical);
    assert.ok(Array.isArray(cancunFields));
    const requestsHash = keccak256('0x01'), blockAccessListHash = keccak256('0x02');
    const extended = toRlp([...cancunFields, requestsHash, blockAccessListHash, '0x']);
    assert.equal(executionHeader({ ...block, requestsHash, blockAccessListHash, slotNumber: '0x0', hash: keccak256(extended) }), extended);

    const calls: string[] = [];
    let cancel = true;
    const submit: Parameters<typeof proveNativeBalance>[1] = async call => {
      calls.push(call.functionName);
      if (call.functionName === 'proveBalance' && cancel) throw new Error('User declined');
      return mined(client.writeContract({ ...call, account: relayer }));
    };
    await assert.rejects(proveNativeBalance(reader, submit, adapter, close, holder), /voting block to close/);
    await mineTo(close + 1n);
    await assert.rejects(proveNativeBalance(reader, submit, adapter, close, holder), /User declined/);
    assert.deepEqual(calls, ['proveBlock', 'proveBalance']);
    // The root is authenticated. Subsequent attempts need only the account witness.
    cancel = false;
    await mineTo(close + 260n);
    assert.match(await proveNativeBalance(reader, submit, adapter, close, holder), /ETH balance proven.*2\.5 ETH/);
    assert.match(await proveNativeBalance(reader, submit, adapter, close, holder), /ETH balance proven.*2\.5 ETH/);
    assert.deepEqual(calls, ['proveBlock', 'proveBalance', 'proveBalance']);
    assert.match(await proveNativeBalance(reader, submit, adapter, close, absent), /ETH balance proven.*0 ETH/);
    assert.match(await proveNativeBalance(reader, submit, adapter, close, absent), /ETH balance proven.*0 ETH/);
    assert.equal(calls.length, 4);
    await assert.rejects(proveNativeBalance(reader, submit, adapter, close - 1n, holder), /window expired/);
  });
