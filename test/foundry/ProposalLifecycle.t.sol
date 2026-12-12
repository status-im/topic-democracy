// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, Proposal, ProposalBase} from "./GovernanceFixture.sol";

contract ProposalLifecycleTest is GovernanceFixture {
    function testFactorySetsControllerAndInclusivePeriodBoundaries() public {
        uint256 start = vm.getBlockNumber() + 3;
        ProposalBase p = _newProposal(SIMPLE, start, 2);
        assertEq(p.controller(), address(this));
        assertEq(p.dataHash(), keccak256("agenda"));
        assertEq(address(p.token()), address(token));
        assertEq(p.blockStart(), start);
        assertEq(p.voteBlockEnd(), start + 5);
        assertEq(p.tabulationBlockEnd(), start + 7);
        assertEq(p.lastTabulationBlock(), 0);
        assertFalse(p.isFinalized());

        vm.expectRevert("Voting not started");
        p.voteDirect(YES);
        vm.expectRevert("Voting not started");
        p.voteSigned(bytes32(0));

        vm.roll(start);
        vm.expectEmit(address(p));
        emit Proposal.Voted(YES, voter);
        _vote(p, voter, YES);
        vm.roll(start + 5);
        vm.expectEmit(address(p));
        emit Proposal.VoteSignatures(0, keccak256("root"));
        p.voteSigned(keccak256("root"));
        assertEq(p.signatures(0), keccak256("root"));
        vm.expectRevert("Voting not ended");
        p.tabulateDirect(voter);
        vm.expectRevert("Voting not ended");
        p.tabulateDelegated(delegate, false);
        vm.expectRevert("Voting not ended");
        p.tabulateSigned(YES, 0, new bytes32[](0), "");

        _tabulation(p);
        vm.expectRevert("Voting ended");
        p.voteDirect(YES);
        vm.expectRevert("Voting ended");
        p.voteSigned(bytes32(0));
        vm.expectRevert("Tabulation not ended");
        p.finalize();
    }

    function testLastBlockCountsAndEveryTabulationClosesBeforeFinalization() public {
        _mint(voter, 8);
        ProposalBase p = _openProposal();
        _vote(p, voter, YES);
        vm.roll(p.tabulationBlockEnd());
        vm.expectEmit(address(p));
        emit Proposal.Claimed(YES, voter, voter);
        vm.expectEmit(address(p));
        emit Proposal.PartialResult(YES, 8);
        p.tabulateDirect(voter);
        assertEq(p.lastTabulationBlock(), p.tabulationBlockEnd());
        vm.expectRevert("Tabulation not ended");
        p.finalize();

        vm.roll(p.tabulationBlockEnd() + 1);
        _assertTabulationClosed(p);
        vm.expectEmit(address(p));
        emit Proposal.FinalResult(YES);
        p.finalize();
        assertTrue(p.isApproved());
        assertTrue(p.isFinalized());
        _assertTabulationClosed(p);
        vm.expectRevert("Already finalized");
        p.finalize();
    }

    function _assertTabulationClosed(ProposalBase p) private {
        vm.expectRevert("Tabulation ended");
        p.tabulateDirect(voter);
        vm.expectRevert("Tabulation ended");
        p.tabulateDelegated(delegate, true);
        vm.expectRevert("Tabulation ended");
        p.tabulateSigned(YES, 0, new bytes32[](0), "");
        vm.expectRevert("Tabulation ended");
        p.precomputeDelegation(delegate, false);
    }

    function testEmptyProposalWithZeroDelayHasOneTabulationBlock() public {
        ProposalBase p = _newProposal(SIMPLE, vm.getBlockNumber(), 0);
        assertEq(p.tabulationBlockEnd(), p.voteBlockEnd() + 1);
        _tabulation(p);
        vm.expectRevert("Tabulation not ended");
        p.finalize();
        _finalize(p);
        assertFalse(p.isApproved());
        assertEq(uint8(p.result()), uint8(NO));
    }

    function testZeroDelayWithSignedRootsReservesOneCorrectionBlock() public {
        ProposalBase p = _newProposal(SIMPLE, vm.getBlockNumber(), 0);
        uint256 revealEnd = p.voteBlockEnd() + 1;
        assertEq(p.signedRevealBlockEnd(), revealEnd);
        p.voteSigned(keccak256("batch one"));
        p.voteSigned(keccak256("batch two"));
        assertEq(p.signedRevealBlockEnd(), revealEnd);
        assertEq(p.tabulationBlockEnd(), revealEnd + 1);
        vm.roll(revealEnd + 1);
        vm.expectRevert("Signed reveals ended");
        p.tabulateSigned(YES, 0, new bytes32[](0), "");
        vm.expectRevert("Tabulation not ended");
        p.finalize();
        vm.roll(revealEnd + 2);
        p.finalize();
        assertFalse(p.isApproved());
    }

    function testFuzzQuorumsUseTheVotingEndSnapshot(uint64 approvals, uint64 rejects, uint64 abstentions) public {
        _mint(voter, approvals);
        _mint(delegate, rejects);
        _mint(defaultVoter, abstentions);
        ProposalBase[3] memory proposals;
        for (uint8 i; i < 3; ++i) {
            proposals[i] = _newProposal(Proposal.QuorumType(i), vm.getBlockNumber(), 5);
            _vote(proposals[i], voter, YES);
            _vote(proposals[i], delegate, NO);
        }
        _tabulation(proposals[0]);
        _mint(voter, 1000); // The post-snapshot balance must not affect the vote or supply denominator.
        uint256 supply = uint256(approvals) + rejects + abstentions;
        for (uint256 i; i < 3; ++i) {
            proposals[i].tabulateDirect(voter);
            proposals[i].tabulateDirect(delegate);
            assertEq(proposals[i].results(uint8(YES)), approvals);
            assertEq(proposals[i].results(uint8(NO)), rejects);
        }
        vm.roll(proposals[0].tabulationBlockEnd() + 1);
        for (uint256 i; i < 3; ++i) proposals[i].finalize();
        assertEq(proposals[uint8(Proposal.QuorumType.Qualified)].isApproved(), approvals > (supply * 3) / 5);
        assertEq(proposals[uint8(Proposal.QuorumType.Absolute)].isApproved(), approvals > supply / 2);
        assertEq(proposals[uint8(SIMPLE)].isApproved(), approvals > rejects);
    }

    function testFinalizedControllerCanWithdrawWithoutChangingHistory() public {
        _mint(voter, 2);
        ProposalBase p = _openProposal();
        vm.deal(address(p), 1 ether);
        vm.expectRevert("Not finalized");
        p.withdrawEther(payable(voter));
        _vote(p, voter, YES);
        _tabulation(p);
        p.tabulateDirect(voter);
        _finalize(p);
        vm.prank(voter);
        vm.expectRevert("Unauthorized");
        p.withdrawEther(payable(voter));
        vm.expectRevert("Invalid recipient");
        p.withdrawEther(payable(address(0)));
        // This test controller has no payable receive or fallback.
        vm.expectRevert("Ether transfer failed");
        p.withdrawEther(payable(address(this)));
        assertEq(address(p).balance, 1 ether);

        uint256 oldBalance = voter.balance;
        vm.expectEmit(address(p));
        emit Proposal.EtherWithdrawn(voter, 1 ether);
        p.withdrawEther(payable(voter));
        assertEq(voter.balance, oldBalance + 1 ether);
        assertEq(address(p).balance, 0);
        vm.expectRevert("No Ether");
        p.withdrawEther(payable(voter));
        assertTrue(p.isApproved());
        assertEq(p.tabulated(voter), voter);
        assertEq(p.results(uint8(YES)), 2);
    }
}
