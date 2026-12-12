import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress, maxUint256, padHex, toHex, zeroAddress, zeroHash } from 'viem';
import { parameterValues } from '../../app/actions-ui/parameterValues.ts';

test('parameter choices preserve order and encode addresses, raw words and uint256 values exactly', () => {
  const account = getAddress('0xabcdef0123456789abcdef0123456789abcdef01');
  const word = '0x' + 'AB'.repeat(32);
  assert.deepEqual(parameterValues(` ${account}\r\n${word}\n${maxUint256}\n0\n`),
    [padHex(account).toLowerCase(), word.toLowerCase(), toHex(maxUint256), zeroHash]);
  assert.equal(parameterValues('0\n1\n2\n3\n4\n5\n6\n7').length, 8);
});

test('invalid values and duplicates in different formats cannot enter a choice list', () => {
  for (const input of ['1', '0\n1\n2\n3\n4\n5\n6\n7\n8']) assert.throws(() => parameterValues(input), /2 to 8/);
  for (const input of ['-1', '1.5', '1e3', '0x01', '0xzz', String(maxUint256 + 1n)]) {
    assert.throws(() => parameterValues(`0\n${input}`), /line 2/);
  }
  for (const input of ['00', zeroAddress, zeroHash]) assert.throws(() => parameterValues(`0\n${input}`), /distinct/);
});
