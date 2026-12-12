import { isHex, keccak256, parseAbi } from 'viem';

/** The v3.1.0 verifier compiled by prover/tools/build-verifier.py with the official control parameters. */
export function verifierDeployment(json: string) {
  const artifact = JSON.parse(json);
  const bytecode = artifact?.bytecode?.object;
  if (!isHex(bytecode, { strict: true }) || keccak256(bytecode) !== '0xaeaa368640ad922b495d6fe5f787ede20ab29afc6ea598876f44f43a7fd06096') {
    throw Error('Expected the RISC Zero v3.1.0 artifact from prover/tools/build-verifier.py');
  }
  return { bytecode, abi: parseAbi(['constructor(bytes32,bytes32)']),
    args: ['0xe6feef13db7aed4a731c7b0852de1f5c89b137726073f625d05333184d3a551d',
      '0x0ac2eaf9d5ae64ffb75c4747fde32456e9ee6db3b32350cb2a0614ba91d081de'] as const };
}
