import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress, maxUint256, padHex, toHex, zeroAddress, zeroHash } from 'viem';
import { parameterLabels, parameterValues } from '../../app/actions-ui/parameterValues.ts';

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

test('choice labels show exact limits and skip the ABI padding on addresses', () => {
  const amounts = [0n, 42n, 10n ** 18n, 2n * 10n ** 18n, 2n * 10n ** 18n + 1n];
  const addresses = ['0x' + '1'.repeat(36) + 'aaaa', '0x' + '2'.repeat(36) + 'aaaa'];
  const words = parameterValues([...amounts, ...addresses].join('\n'));
  assert.deepEqual(parameterLabels(words), [...amounts.map(String), '0x111111…aaaa', '0x222222…aaaa']);
});

test('long words differing only in the middle keep distinct short labels in any order', () => {
  const words = [maxUint256, ...[20n, 48n, 80n, 112n, 144n, 176n, 208n].map(bit => maxUint256 - (1n << bit))]
    .map(n => toHex(n, { size: 32 }));
  const labels = parameterLabels(words);
  assert.equal(new Set(labels).size, words.length);
  assert.ok(labels.every(label => label.length <= 21));
  assert.deepEqual(parameterLabels([...words].reverse()), [...labels].reverse());
});
