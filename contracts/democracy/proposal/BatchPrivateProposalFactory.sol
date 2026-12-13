// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {PrivateProposal} from "./PrivateProposal.sol";
import {ProposalFactory} from "./ProposalFactory.sol";

/// @notice Also accepts a recursive proof of an ordered batch of sponsored admissions.
contract BatchPrivateProposal is PrivateProposal {
    bytes32 public immutable batchImageId;

    constructor(
        MiniMeToken source,
        bool enrollHolders,
        address receiptVerifier,
        bytes32 admissionImage,
        bytes32 tallyImage,
        address keyCoordinator,
        bytes32 batchImage
    ) PrivateProposal(source, enrollHolders, receiptVerifier, admissionImage, tallyImage, keyCoordinator) {
        if (batchImage == bytes32(0) || batchImage == tallyImage || batchImage == admissionImage) {
            revert InvalidConfiguration();
        }
        batchImageId = batchImage;
    }

    function submitEncryptedBatch(bytes[] calldata envelopes, bytes calldata seal) external votingPeriod {
        uint256 count = envelopes.length;
        if (encryptionKey == bytes32(0)) revert InvalidKey();
        if (count == 0 || count > MAX_BATCH_SIZE) revert InvalidEnvelope();
        bytes32[] memory hashes = new bytes32[](count);
        for (uint256 i; i < count; ++i) {
            if (envelopes[i].length != ENVELOPE_SIZE) revert InvalidEnvelope();
            hashes[i] = sha256(envelopes[i]);
        }
        bytes32 journal =
            sha256(abi.encode(configDigest(), encryptionKey, uint256(2), count, sha256(abi.encodePacked(hashes))));
        verifier.verify(seal, batchImageId, journal);
        for (uint256 i; i < count; ++i) _record(address(0), 0, envelopes[i], hashes[i]);
    }
}

contract BatchPrivateProposalFactory is ProposalFactory {
    constructor(
        MiniMeToken source,
        bool enrollHolders,
        address receiptVerifier,
        bytes32 admissionImage,
        bytes32 tallyImage,
        address keyCoordinator,
        bytes32 batchImage
    )
        ProposalFactory(new BatchPrivateProposal(
                source, enrollHolders, receiptVerifier, admissionImage, tallyImage, keyCoordinator, batchImage
            ))
    {}
}
