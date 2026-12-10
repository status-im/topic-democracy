// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

interface IReceiptVerifier {
    /// @dev Reverts unless the pinned program committed the supplied SHA-256 journal digest.
    function verify(bytes calldata seal, bytes32 imageId, bytes32 journalDigest) external view;
}
