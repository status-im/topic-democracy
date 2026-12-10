// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20BalanceWeight} from "./ERC20BalanceWeight.sol";

/// @notice Historical raw weights for a fixed-layout ERC-20 whose reported supply occupies a uint256 storage slot.
contract ERC20StorageWeight is ERC20BalanceWeight {
    uint256 public immutable totalSupplySlot;

    constructor(address token, uint256 balancesSlot_, uint256 totalSupplySlot_)
        ERC20BalanceWeight(token, balancesSlot_)
    {
        totalSupplySlot = totalSupplySlot_;
    }

    function proveToken(uint256 height, bytes calldata headerRlp, bytes[] calldata accountProof) external {
        _anchorToken(height, headerRlp, accountProof);
    }

    function proveSupply(uint256 height, bytes[] calldata storageProof) external returns (uint256) {
        return _prove(height, bytes32(totalSupplySlot), storageProof);
    }

    function totalSupplyAt(uint256 height) external view returns (uint256) {
        if (height == block.number) return asset.totalSupply();
        return _read(height, bytes32(totalSupplySlot));
    }
}
