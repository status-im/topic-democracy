// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {RLPReader} from "ethereum-state-proofs/RLPReader.sol";
import {StateProofVerifier} from "ethereum-state-proofs/StateProofVerifier.sol";

/// @dev Anchors proof-based weights to an execution block on this chain.
abstract contract BlockStateProof {
    error BlockHashUnavailable();
    error IncorrectHeader();
    error MissingWeight();

    struct ProvenValue {
        uint256 value;
        bool known;
    }

    mapping(uint256 => bytes32) public blockHashes;

    /// @notice Save the canonical hash during the 256 blocks after the snapshot. Later proofs can use it indefinitely.
    function pinBlock(uint256 height) public returns (bytes32 hash) {
        hash = blockHashes[height];
        if (hash != bytes32(0)) return hash;
        hash = blockhash(height);
        if (hash == bytes32(0)) revert BlockHashUnavailable();
        blockHashes[height] = hash;
    }

    function _verifyHeader(uint256 height, bytes calldata headerRlp) internal returns (bytes32) {
        if (keccak256(headerRlp) != pinBlock(height)) revert IncorrectHeader();
        StateProofVerifier.BlockHeader memory header = StateProofVerifier.parseBlockHeader(headerRlp);
        if (header.number != height) revert IncorrectHeader();
        return header.stateRootHash;
    }

    function _account(bytes32 root, address who, bytes[] calldata proof)
        internal
        pure
        returns (StateProofVerifier.Account memory)
    {
        return StateProofVerifier.extractAccountFromProof(keccak256(abi.encodePacked(who)), root, _nodes(proof));
    }

    function _nodes(bytes[] calldata proof) internal pure returns (RLPReader.RLPItem[] memory nodes) {
        nodes = new RLPReader.RLPItem[](proof.length);
        for (uint256 i = 0; i < proof.length; ++i) {
            nodes[i] = RLPReader.toRlpItem(proof[i]);
        }
    }
}
