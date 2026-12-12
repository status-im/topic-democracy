// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture, DemocracyCore, Proposal} from "./Democracy.t.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";
import {ProposalFactory} from "../../contracts/democracy/proposal/ProposalFactory.sol";
import {ERC20Token} from "../../contracts/token/ERC20Token.sol";

contract UnfinishedTallyTest is DemocracyFixture {
    function _packedPair() private returns (PackedProposal approval, PackedProposal veto) {
        proposalFactory = ProposalFactory(
            deployCode("PackedProposalFactory.sol:PackedProposalFactory", abi.encode(token, address(0), bytes32(0)))
        );
        vm.prank(address(democracy));
        democracy.setProposalFactory(bytes32(0), proposalFactory);
        (Proposal a, Proposal v) = _propose(bytes32(0), address(token), abi.encodeCall(token.approve, (delegate, 42)));
        return (PackedProposal(address(a)), PackedProposal(address(v)));
    }

    function _holders() private view returns (address[] memory holders) {
        holders = new address[](2);
        holders[0] = voter;
        holders[1] = address(democracy.stakeEscrow()); // The original stake is part of the electorate at both closing blocks.
    }

    function testLateUnfinishedVetoIsCancelledAndOriginalBondRefundedOnce() public {
        (PackedProposal approval, PackedProposal veto) = _packedPair();
        vm.roll(approval.blockStart());
        _vote(approval, voter, YES);
        vm.roll(veto.blockStart());
        bytes memory unprocessed = new bytes(66);
        veto.submitBallots(unprocessed);
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.countHolders(_holders());
        approval.finalize();
        address replacement = deployCode("TestToken.sol:TestToken");
        vm.prank(address(democracy));
        democracy.setBondAsset(ERC20Token(replacement));

        uint256 earliest = democracy.unfinishedCancellationBlock(approval);
        assertEq(earliest, veto.tabulationBlockEnd() + 7201);
        vm.roll(earliest - 1);
        vm.expectRevert("Cancellation unavailable");
        democracy.cancelUnfinishedProposal(approval);
        vm.roll(earliest);
        vm.expectRevert("Veto not finalized");
        democracy.executeProposal(approval);
        vm.mockCall(address(token), abi.encodeCall(token.transfer, (voter, STAKE)), abi.encode(false));
        vm.expectRevert("Stake refund failed");
        democracy.cancelUnfinishedProposal(approval);
        vm.clearMockedCalls();
        assertEq(token.balanceOf(voter), 100 - STAKE);
        assertEq(democracy.unfinishedCancellationBlock(approval), earliest);

        vm.expectEmit(true, false, false, true, address(democracy));
        emit DemocracyCore.ProposalSettled(address(approval), DemocracyCore.Settlement.CancelledIncomplete);
        vm.prank(delegate);
        democracy.cancelUnfinishedProposal(approval);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.balanceOf(address(democracy)), 0);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        assertEq(democracy.unfinishedCancellationBlock(approval), 0);
        vm.expectRevert("Cancellation unavailable");
        democracy.cancelUnfinishedProposal(approval);
        veto.processBatch(0, unprocessed);
        veto.countHolders(_holders());
        veto.finalize();
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
        assertEq(token.allowance(address(democracy), delegate), 0);
    }

    function testFinalizingBothAfterGracePreservesVetoAndItsBondDisposition() public {
        (PackedProposal approval, PackedProposal veto) = _packedPair();
        vm.roll(approval.blockStart());
        _vote(approval, voter, YES);
        vm.roll(veto.blockStart());
        _vote(veto, voter, YES);
        vm.roll(democracy.unfinishedCancellationBlock(approval));
        approval.countHolders(_holders());
        veto.countHolders(_holders());
        approval.finalize();
        veto.finalize();
        vm.expectRevert("Both tracks finalized");
        democracy.cancelUnfinishedProposal(approval);
        democracy.executeProposal(approval);
        assertEq(token.balanceOf(voter), 100 - STAKE);
        assertEq(token.allowance(address(democracy), delegate), 0);
    }

    function testLegacyAndMixedPairsNeverOptIntoCancellation() public {
        (Proposal legacy, Proposal oldVeto) = _propose(bytes32(0), delegate, "");
        assertEq(democracy.unfinishedCancellationBlock(legacy), 0);
        vm.roll(oldVeto.tabulationBlockEnd() + 7201);
        vm.expectRevert("Cancellation unavailable");
        democracy.cancelUnfinishedProposal(legacy);
        (PackedProposal a, PackedProposal v) = _packedPair();
        vm.mockCall(address(v), abi.encodeCall(v.packedTabulationEnd, ()), hex"");
        assertEq(democracy.unfinishedCancellationBlock(a), 0);
        vm.roll(v.tabulationBlockEnd() + 7201);
        vm.expectRevert("Cancellation unavailable");
        democracy.cancelUnfinishedProposal(a);
    }
}
