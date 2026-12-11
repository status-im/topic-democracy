// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20BalanceWeight} from "./ERC20BalanceWeight.sol";
import {WeightRequirements} from "../WeightRequirements.sol";

/// @notice WETH9's balance mapping occupies slot 3; its reported supply is its execution account balance.
/// @dev The creator specifies a reviewed non-proxy runtime. Reported supply can exceed the sum of holder balances.
contract WETH9Weight is ERC20BalanceWeight {
    mapping(uint256 => uint256) private reportedSupply;

    constructor(address token, bytes32 reviewedCodeHash) ERC20BalanceWeight(token, 3) {
        if (tokenCodeHash != reviewedCodeHash || asset.totalSupply() != token.balance) revert InvalidToken();
    }

    function supplyFromAccountBalance() external pure returns (bool) {
        return true;
    }

    function electorateRestriction() external pure override returns (bytes32) {
        return WeightRequirements.ENROLLED_ONLY;
    }

    function proveToken(uint256 height, bytes calldata headerRlp, bytes[] calldata accountProof) external {
        reportedSupply[height] = _anchorToken(height, headerRlp, accountProof);
    }

    function totalSupplyAt(uint256 height) external view returns (uint256) {
        if (height == block.number) return address(asset).balance;
        if (storageRoots[height] == bytes32(0)) revert MissingWeight();
        return reportedSupply[height];
    }
}
