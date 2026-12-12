// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20Token} from "../../contracts/token/ERC20Token.sol";
import {StakeEscrow} from "../../contracts/democracy/StakeEscrow.sol";
import {DemocracyFixture} from "./Democracy.t.sol";
import {MiniMeToken} from "../../contracts/token/MiniMeToken.sol";
import {TestToken} from "../../contracts/token/TestToken.sol";
import {Proposal} from "../../contracts/democracy/proposal/Proposal.sol";

contract PausableAction {
    error Paused();
    bool private open;
    bool public executed;

    function resume() external {
        open = true;
    }

    function execute() external {
        if (!open) revert Paused();
        executed = true;
    }
}

contract NoReturnAction {
    bool public executed;

    function transfer(address, uint256) external {
        executed = true;
    }
}

contract StakeRefundTest is DemocracyFixture {
    function _approvedAction() private returns (Proposal approval) {
        Proposal veto;
        (approval, veto) = _propose(bytes32(0), address(token), abi.encodeCall(token.approve, (delegate, 42)));
        _decide(approval, veto, false);
    }

    function testOnlySettlementCanReleaseEscrow() public {
        StakeEscrow escrow = democracy.stakeEscrow();
        assertFalse(democracy.isTopicAllowed(0, address(escrow), ""));
        vm.expectRevert("Unauthorized");
        escrow.release(ERC20Token(address(token)), voter, STAKE);
        uint256 start = vm.getBlockNumber() + START_DELAY;
        vm.prank(voter);
        vm.expectRevert("Reserved destination");
        democracy.newProposal(0, address(escrow), "", start);
        assertEq(token.balanceOf(voter), 100);
    }

    function testPaymentCannotSpendAnotherPendingRefund() public {
        (Proposal payment, Proposal veto) =
            _propose(0, address(token), abi.encodeCall(token.transfer, (delegate, 1)));
        _decide(payment, veto, false);
        Proposal pending = _approvedAction();
        vm.expectRevert("Token action failed");
        democracy.executeProposal(payment);
        assertEq(token.balanceOf(delegate), 0);
        assertEq(token.balanceOf(voter), 100 - 2 * STAKE);

        (bool approved,) = democracy.executeProposal(pending);
        assertTrue(approved);
        assertEq(token.balanceOf(voter), 100 - STAKE);
        // A treasury allowance must not let its spender draw on an outstanding refund.
        vm.prank(delegate);
        assertFalse(token.transferFrom(address(democracy), delegate, 1));
        assertEq(token.allowance(address(democracy), delegate), 42);
        _mint(address(democracy), 1);
        (bool paid,) = democracy.executeProposal(payment);
        assertTrue(paid);
        assertEq(token.balanceOf(delegate), 1);
        assertEq(token.balanceOf(voter), 100);
    }

    function testRejectedDepositBecomesTreasuryFundsOnlyAfterSettlement() public {
        (Proposal approval, Proposal veto) = _propose(0, delegate, "");
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.finalize();
        veto.finalize();
        assertEq(token.balanceOf(address(democracy)), 0);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        (bool executed,) = democracy.executeProposal(approval);
        assertFalse(executed);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        assertEq(token.balanceOf(address(democracy)), STAKE);
        assertEq(token.balanceOf(voter), 100 - STAKE);
    }

    function testFundedActionLeavesSecondRefundAvailable() public {
        (Proposal payment, Proposal veto) =
            _propose(0, address(token), abi.encodeCall(token.transfer, (delegate, 1)));
        _decide(payment, veto, false);
        Proposal pending = _approvedAction();
        _mint(address(democracy), 1);
        (bool paid,) = democracy.executeProposal(payment);
        assertTrue(paid);
        assertEq(token.balanceOf(address(democracy)), 0);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        assertEq(token.balanceOf(delegate), 1);
        (bool approved,) = democracy.executeProposal(pending);
        assertTrue(approved);
        assertEq(token.balanceOf(voter), 100);
    }

    function testOutstandingProposalRefundsItsOriginalTokenAfterTokenChange() public {
        uint256 startingBalance = token.balanceOf(voter);
        Proposal pending = _approvedAction();
        MiniMeToken replacement = MiniMeToken(
            payable(deployCode(
                    "MiniMeToken.sol:MiniMeToken",
                    abi.encode(token.tokenFactory(), address(0), 0, "New Token", uint8(18), "NEW", true)
                ))
        );
        _pass(bytes32(0), address(democracy), abi.encodeCall(democracy.setToken, (replacement)));
        assertEq(address(democracy.token()), address(replacement));
        assertEq(token.balanceOf(voter), startingBalance - STAKE);

        (bool executed,) = democracy.executeProposal(pending);
        assertTrue(executed);
        assertEq(token.balanceOf(voter), startingBalance);
        assertEq(token.balanceOf(address(democracy)), 0);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        assertEq(replacement.balanceOf(voter), 0);
        assertEq(token.allowance(address(democracy), delegate), 42);
    }

    function testRetryAfterRefundReturnsFalse() public {
        uint256 startingBalance = token.balanceOf(voter);
        Proposal pending = _approvedAction();
        vm.mockCall(address(token), abi.encodeCall(token.transfer, (voter, STAKE)), abi.encode(false));
        vm.expectRevert("Stake refund failed");
        democracy.executeProposal(pending);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        assertEq(token.balanceOf(voter), startingBalance - STAKE);
        assertEq(token.allowance(address(democracy), delegate), 0);

        vm.clearMockedCalls();
        (bool executed,) = democracy.executeProposal(pending);
        assertTrue(executed);
        assertEq(token.balanceOf(voter), startingBalance);
        assertEq(token.allowance(address(democracy), delegate), 42);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(pending);
    }

    function testRetryAfterPaymentReturnsFalseRefundsStakeOnce() public {
        uint256 startingBalance = token.balanceOf(voter);
        (Proposal approval, Proposal veto) =
            _propose(0, address(token), abi.encodeCall(token.transfer, (delegate, 1)));
        _decide(approval, veto, false);

        // The deposit is in escrow and the treasury has no funds.
        vm.expectRevert("Token action failed");
        democracy.executeProposal(approval);
        assertEq(token.balanceOf(voter), startingBalance - STAKE);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        assertEq(token.balanceOf(delegate), 0);

        _mint(address(democracy), 1);
        (bool executed, bytes memory result) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(result, abi.encode(true));
        assertEq(token.balanceOf(delegate), 1);
        assertEq(token.balanceOf(voter), startingBalance);
        assertEq(token.balanceOf(address(democracy)), 0);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
    }

    function testRetryAfterTransferFromReturnsFalse() public {
        (Proposal approval, Proposal veto) =
            _propose(0, address(token), abi.encodeCall(token.transferFrom, (defaultVoter, delegate, 1)));
        _decide(approval, veto, false);
        _mint(defaultVoter, 1);
        vm.expectRevert("Token action failed");
        democracy.executeProposal(approval);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);

        vm.prank(defaultVoter);
        assertTrue(token.approve(address(democracy), 1));
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(token.balanceOf(delegate), 1);
        assertEq(token.balanceOf(address(democracy)), 0);
    }

    function testExternalTokenPaymentRequiresSuccessfulReturn() public {
        TestToken asset = new TestToken();
        (Proposal approval, Proposal veto) =
            _propose(0, address(asset), abi.encodeCall(asset.transfer, (delegate, 1)));
        _decide(approval, veto, false);
        vm.expectRevert("Token action failed");
        democracy.executeProposal(approval);

        asset.mint(1);
        assertTrue(asset.transfer(address(democracy), 1));
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(asset.balanceOf(delegate), 1);
    }

    function testExternalActionWithSameSelectorCanReturnNothing() public {
        NoReturnAction action = new NoReturnAction();
        _pass(0, address(action), abi.encodeCall(action.transfer, (delegate, 1)));
        assertTrue(action.executed());
    }

    function testStakeTokenApprovalMustReturnTrue() public {
        Proposal pending = _approvedAction();
        bytes memory action = abi.encodeCall(token.approve, (delegate, 42));
        vm.mockCall(address(token), action, abi.encode(false));
        vm.expectRevert("Token action failed");
        democracy.executeProposal(pending);
        vm.clearMockedCalls();

        vm.mockCall(address(token), action, bytes(""));
        vm.expectRevert("Token action failed");
        democracy.executeProposal(pending);
        vm.clearMockedCalls();

        (bool executed,) = democracy.executeProposal(pending);
        assertTrue(executed);
        assertEq(token.allowance(address(democracy), delegate), 42);
    }

    function testZeroReturnFromAnUnrelatedCallIsValid() public {
        (Proposal approval, Proposal veto) =
            _propose(0, address(token), abi.encodeCall(token.balanceOf, (delegate)));
        _decide(approval, veto, false);
        (bool executed, bytes memory result) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(result, abi.encode(uint256(0)));
    }

    function testRevertedActionCanExecuteAfterTheTargetResumes() public {
        PausableAction action = new PausableAction();
        uint256 startingBalance = token.balanceOf(voter);
        (Proposal approval, Proposal veto) =
            _propose(bytes32(0), address(action), abi.encodeCall(action.execute, ()));
        _decide(approval, veto, false);
        vm.expectRevert(PausableAction.Paused.selector);
        democracy.executeProposal(approval);
        assertFalse(action.executed());
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        assertEq(token.balanceOf(voter), startingBalance - STAKE);

        action.resume();
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertTrue(action.executed());
        assertEq(token.balanceOf(voter), startingBalance);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
    }
}
