// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.9.0;

import {ERC20Token} from "./ERC20Token.sol";

library AssetRecovery {
    /// @dev Forward the caller's entire balance. The zero address denotes Ether.
    function transferBalance(address asset, address payable recipient) internal returns (uint256 amount) {
        amount = asset == address(0) ? address(this).balance : ERC20Token(asset).balanceOf(address(this));
        if (amount == 0) return 0;

        if (asset == address(0)) {
            (bool success,) = recipient.call{value: amount}("");
            require(success, "Ether transfer failed");
        } else {
            require(ERC20Token(asset).transfer(recipient, amount), "Token recovery failed");
        }
    }
}
