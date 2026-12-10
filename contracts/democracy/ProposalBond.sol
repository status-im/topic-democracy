// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20Token} from "../token/ERC20Token.sol";

/// @dev Every recorded obligation is denominated in exact units of the selected ERC-20.
library ProposalBond {
    error InexactTransfer();

    function move(ERC20Token asset, address proponent, uint256 amount, bool refund) internal {
        address sender = refund ? address(this) : proponent;
        address recipient = refund ? proponent : address(this);
        uint256 senderBefore = asset.balanceOf(sender);
        uint256 recipientBefore = asset.balanceOf(recipient);
        bytes memory callData = refund
            ? abi.encodeCall(asset.transfer, (recipient, amount))
            : abi.encodeCall(asset.transferFrom, (sender, recipient, amount));
        (bool ok, bytes memory result) = address(asset).call(callData);
        if (!ok) {
            assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        }
        // Some deployed ERC-20s omit return data. Account balances attest to the actual transfer.
        require(
            result.length == 0 || abi.decode(result, (bool)), refund ? "Stake refund failed" : "Stake payment failed"
        );
        uint256 senderAfter = asset.balanceOf(sender);
        uint256 recipientAfter = asset.balanceOf(recipient);
        if (
            senderAfter > senderBefore || senderBefore - senderAfter != amount || recipientAfter < recipientBefore
                || recipientAfter - recipientBefore != amount
        ) revert InexactTransfer();
    }
}
