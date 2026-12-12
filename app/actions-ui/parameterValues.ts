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
