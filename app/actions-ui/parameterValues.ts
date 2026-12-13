import { isAddress, maxUint256, toHex, type Hex } from 'viem';
import { MAX_PARAMETER_CHOICES } from '../../storage/manifest.ts';

/** Compare ABI words so different spellings cannot split the vote for one value. */
export function parameterValues(input: string): Hex[] {
  const lines = input.trim().split('\n');
  if (lines.length < 2 || lines.length > MAX_PARAMETER_CHOICES) {
    throw Error(`Enter 2 to ${MAX_PARAMETER_CHOICES} allowed values, one per line.`);
  }
  const values = lines.map((line, index) => {
    const value = line.trim();
    const integer = /^\d{1,78}$/.test(value) && BigInt(value) <= maxUint256;
    if (!integer && !isAddress(value) && !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw Error(`Enter a decimal uint256, an address or a 32-byte hex value on line ${index + 1}.`);
    }
    return toHex(BigInt(value), { size: 32 });
  });
  if (new Set(values).size !== values.length) throw Error('Allowed values must be distinct.');
  return values;
}

/** Keep the selector compact without guessing the argument type from a 32-byte word. */
export function parameterLabels(values: readonly Hex[]): string[] {
  const labels = values.map(value => {
    const number = BigInt(value);
    const decimal = number.toString();
    if (decimal.length <= 20) return decimal;
    const hex = number.toString(16);
    return `0x${hex.slice(0, 6)}…${hex.slice(-4)}`;
  });
  if (new Set(labels).size === labels.length) return labels;

  // Keep a digit only when it separates two words. Eight choices need at most seven such digits.
  const words = values.map(value => value.toLowerCase());
  let prefixes = words.map(() => '0x');
  let next = 2;
  const suffixStart = words[0].length - 4;
  for (let i = next; i < suffixStart; i++) {
    const extended = prefixes.map((prefix, j) => prefix + (i === next ? '' : '…') + words[j][i]);
    if (new Set(extended).size === new Set(prefixes).size) continue;
    prefixes = extended;
    next = i + 1;
  }
  return labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label) ? label :
    prefixes[i] + (next === suffixStart ? '' : '…') + words[i].slice(suffixStart));
}
