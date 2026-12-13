import { toFunctionSelector, type Hex } from 'viem';

const signaturePattern = /^([A-Za-z_][A-Za-z0-9_]*)\(([^(),]+)\)$/;
const supportedArgument = /^(?:address|bool|bytes(?:[1-9]|[12][0-9]|3[0-2])|(?:u?int)(?:8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256))$/;

/** Parse one canonical Solidity function signature with exactly one static ABI word. */
export function parseParameterSignature(input: string): { signature: string; selector: Hex } {
  const signature = input.trim();
  const match = signaturePattern.exec(signature);
  if (!match || !supportedArgument.test(match[2])) {
    throw Error('Enter a function signature with exactly one static address, bool, integer or bytes argument.');
  }
  return { signature, selector: toFunctionSelector(signature) };
}
