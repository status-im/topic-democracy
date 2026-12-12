// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20Token} from "../token/ERC20Token.sol";

/// @dev Every recorded obligation is denominated in exact units of the selected ERC-20.
library ProposalBond {
    error InexactTransfer();

    function collect(ERC20Token asset, address escrow, uint256 amount) internal {
        _move(asset, msg.sender, escrow, amount, false);
    }

    function release(ERC20Token asset, address recipient, uint256 amount) internal {
        _move(asset, address(this), recipient, amount, true);
    }

    function _move(ERC20Token asset, address sender, address recipient, uint256 amount, bool fromEscrow) private {
        uint256 senderBefore = asset.balanceOf(sender);
        uint256 recipientBefore = asset.balanceOf(recipient);
        bytes memory callData = fromEscrow
            ? abi.encodeCall(asset.transfer, (recipient, amount))
            : abi.encodeCall(asset.transferFrom, (sender, recipient, amount));
        (bool ok, bytes memory result) = address(asset).call(callData);
        if (!ok) {
            assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        }
        // Some deployed ERC-20s omit return data. Account balances attest to the actual transfer.
        require(
            result.length == 0 || abi.decode(result, (bool)), fromEscrow ? "Stake refund failed" : "Stake payment failed"
        );
        uint256 senderAfter = asset.balanceOf(sender);
        uint256 recipientAfter = asset.balanceOf(recipient);
        if (
            senderAfter > senderBefore || senderBefore - senderAfter != amount || recipientAfter < recipientBefore
                || recipientAfter - recipientBefore != amount
        ) revert InexactTransfer();
    }
}
