import { parseAbi } from 'viem';

export const factoryAbi = parseAbi([
  'function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)',
  'function createProposalWithExceptions(address,address,bytes32,uint256,uint256,uint256,uint8,address) returns(address)',
  'event InstanceCreated(address instance)'
]);
