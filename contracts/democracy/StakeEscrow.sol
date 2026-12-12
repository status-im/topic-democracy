// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../token/MiniMeToken.sol";

/// @dev Pending deposits are held outside the treasury and its token allowances.
/// Democracy records the token, beneficiary and amount for each proposal.
contract StakeEscrow {
    address private immutable democracy = msg.sender;

    function release(MiniMeToken token, address recipient, uint256 amount) external {
        require(msg.sender == democracy, "Unauthorized");
        require(token.transfer(recipient, amount), "Stake refund failed");
    }
}
