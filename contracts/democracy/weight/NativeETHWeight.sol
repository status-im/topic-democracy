// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {BlockStateProof} from "./BlockStateProof.sol";

/// @notice Same-chain native ETH voting weight in wei, proven from the holder's execution-layer account.
contract NativeETHWeight is BlockStateProof {
    error MissingStateRoot();
    error NativeSupplyUnavailable();

    string public constant symbol = "ETH";
    uint8 public constant decimals = 18;

    mapping(uint256 => bytes32) public stateRoots;
    mapping(uint256 => mapping(address => ProvenValue)) private weights;

    /// @notice Authenticate the closing header once, for every holder using the snapshot.
    function proveBlock(uint256 height, bytes calldata headerRlp) external {
        stateRoots[height] = _verifyHeader(height, headerRlp);
    }

    /// @notice Cache the holder's native balance. An authenticated absent account has zero weight.
    function proveBalance(uint256 height, address holder, bytes[] calldata accountProof) external returns (uint256) {
        bytes32 root = stateRoots[height];
        if (root == bytes32(0)) revert MissingStateRoot();
        uint256 balance = _account(root, holder, accountProof).balance;
        weights[height][holder] = ProvenValue(balance, true);
        return balance;
    }

    function balanceOfAt(address holder, uint256 height) external view returns (uint256) {
        if (height == block.number) return holder.balance;
        ProvenValue storage saved = weights[height][holder];
        if (!saved.known) revert MissingWeight();
        return saved.value;
    }

    /// @dev Ethereum's execution header has no native ETH supply field.
    function totalSupplyAt(uint256) external pure returns (uint256) {
        revert NativeSupplyUnavailable();
    }
}
