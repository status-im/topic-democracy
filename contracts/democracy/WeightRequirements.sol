// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../token/MiniMeToken.sol";
import {ERC20Token} from "../token/ERC20Token.sol";

/// @dev Check only the extra reads a topic's quorum and bond settings need.
library WeightRequirements {
    error MissingSnapshotSupply();
    error MissingTokenAllowance();

    function requireSupply(MiniMeToken token) internal view {
        (bool ok, bytes memory result) = address(token).staticcall(abi.encodeCall(token.totalSupplyAt, (block.number)));
        if (!ok || result.length < 32) revert MissingSnapshotSupply();
    }

    function requireTokenBond(ERC20Token token) internal view {
        // The bond is paid via transferFrom. Probe its allowance API without moving funds.
        (bool ok, bytes memory result) =
            address(token).staticcall(abi.encodeCall(token.allowance, (address(this), address(this))));
        if (!ok || result.length < 32) revert MissingTokenAllowance();
    }
}
