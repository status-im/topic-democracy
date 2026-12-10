const { toBuffer } = require('ethereumjs-util');

function voteTypedData(chainId, verifyingContract, choice) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' }
      ],
      Ballot: [{ name: 'choice', type: 'uint8' }]
    },
    domain: { name: 'Topic Democracy', version: '1', chainId, verifyingContract },
    primaryType: 'Ballot',
    message: { choice }
  };
}

// MerkleTree hashes each preimage once before building its sorted pairs.
function voteLeafData(digest, voter, signature) {
  const hash = toBuffer(digest);
  const signer = toBuffer(voter);
  const sig = toBuffer(signature);
  if (hash.length !== 32 || signer.length !== 20 || sig.length !== 65) {
    throw new Error('Expected a 32-byte vote digest, a 20-byte voter and a 65-byte signature');
  }
  return Buffer.concat([Buffer.from([0]), hash, signer, sig]);
}

module.exports = { voteTypedData, voteLeafData };
