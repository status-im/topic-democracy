// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20Token} from "../token/ERC20Token.sol";
import {ProposalBond} from "./ProposalBond.sol";

/// @dev Pending deposits are held outside the treasury and its token allowances.
/// Democracy records the token, beneficiary and amount for each proposal.
contract StakeEscrow {
    address private immutable democracy = msg.sender;

    function release(ERC20Token token, address recipient, uint256 amount) external {
        require(msg.sender == democracy, "Unauthorized");
        ProposalBond.release(token, recipient, amount);
    }
}
