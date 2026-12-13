// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IProposal, Proposal} from "./GovernanceFixture.sol";

contract ProposalLifecycleTest is GovernanceFixture {
    function testRoundedBalancesCannotApproveATieOrExhaustTheQuorumSupply() public {
        _mint(voter, 1);
        _mint(delegate, 1);
        address abstainer = makeAddr("abstainer");
        _mint(abstainer, 100);
        for (uint8 i; i < 2; ++i) {
            Proposal p = _newProposal(IProposal.QuorumType(i), vm.getBlockNumber(), 5);
            _vote(p, voter, YES);
            _vote(p, delegate, NO);
            _vote(p, abstainer, BLANK);
            _tabulation(p);
            p.tabulateDirect(voter);
            p.tabulateDirect(abstainer);
            // Individually rounded balances can exceed the token's reported supply.
            bytes memory query = abi.encodeCall(token.totalSupplyAt, (p.voteBlockEnd()));
            vm.mockCall(address(token), query, abi.encode(uint256(100)));
            assertEq(uint8(p.calculateResult()), uint8(NO), "empty denominator");
            p.tabulateDirect(delegate);
            vm.mockCall(address(token), query, abi.encode(uint256(101)));
            assertEq(uint8(p.calculateResult()), uint8(NO), "tie with a positive denominator");
            vm.mockCall(address(token), query, abi.encode(uint256(99)));
            _finalize(p);
            assertFalse(p.isApproved());
        }
    }

    function testFuzzIncreasingBlankCannotOverturnTiesOrRejections(
        uint64 approvalWeight,
        uint64 extraRejections,
        uint64 extraBlank,
        bool tied
    ) public {
        uint256 approvals = uint256(approvalWeight) + 1;
        uint256 rejects = tied ? approvals : approvals + extraRejections + 1;
        uint256 blank = approvals + extraBlank;
        address abstainer = makeAddr("abstainer");
        _mint(voter, approvals);
        _mint(delegate, rejects);
        _mint(abstainer, blank);

        for (uint8 i; i < 2; ++i) {
            Proposal p = _newProposal(IProposal.QuorumType(i), vm.getBlockNumber(), 5);
            _vote(p, voter, YES);
            _vote(p, delegate, NO);
            _vote(p, abstainer, BLANK);
            _tabulation(p);
            p.tabulateDirect(voter);
            p.tabulateDirect(delegate);

            // Rounded balances can exceed reported supply. Counting blank leaves a quorum base equal to approvals.
            vm.mockCall(
                address(token), abi.encodeCall(token.totalSupplyAt, (p.voteBlockEnd())), abi.encode(approvals + blank)
            );
            assertEq(uint8(p.calculateResult()), uint8(NO), "before counting blank");
            p.tabulateDirect(abstainer);
            assertEq(p.results(uint8(BLANK)), blank);
            assertEq(uint8(p.calculateResult()), uint8(NO), "after counting blank");
        }
    }

    function testSupplyQuorumsCanRejectWithoutASnapshotOnlyWithZeroApprovalWeight() public {
        _mint(voter, 8);
        _checkMissingSupply(IProposal.QuorumType.Absolute);
        _checkMissingSupply(IProposal.QuorumType.Qualified);
    }

    function _checkMissingSupply(IProposal.QuorumType quorum) private {
        Proposal empty = _newProposal(quorum, vm.getBlockNumber(), 5);
        Proposal active = _newProposal(quorum, vm.getBlockNumber(), 5);
        _vote(active, voter, YES);
        _tabulation(active);
        active.tabulateDirect(voter);
        uint256 close = empty.voteBlockEnd();
        vm.mockCallRevert(
            address(token), abi.encodeCall(token.totalSupplyAt, (close)), abi.encodeWithSignature("MissingWeight()")
        );
        vm.expectRevert("Tabulation not ended");
        empty.finalize();
        vm.roll(close + 257);
        empty.finalize();
        assertTrue(empty.isFinalized());
        assertFalse(empty.isApproved());
        vm.expectRevert(bytes4(keccak256("MissingWeight()")));
        active.finalize();
    }

    function testFactorySetsControllerAndInclusivePeriodBoundaries() public {
        uint256 start = vm.getBlockNumber() + 3;
        Proposal p = _newProposal(SIMPLE, start, 2);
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
        emit IProposal.Voted(YES, voter);
        _vote(p, voter, YES);
        vm.roll(start + 5);
        vm.expectEmit(address(p));
        emit IProposal.VoteSignatures(0, keccak256("root"));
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
        Proposal p = _openProposal();
        _vote(p, voter, YES);
        vm.roll(p.tabulationBlockEnd());
        vm.expectEmit(address(p));
        emit IProposal.Claimed(YES, voter, voter);
        vm.expectEmit(address(p));
        emit IProposal.PartialResult(YES, 8);
        p.tabulateDirect(voter);
        assertEq(p.lastTabulationBlock(), p.tabulationBlockEnd());
        vm.expectRevert("Tabulation not ended");
        p.finalize();

        vm.roll(p.tabulationBlockEnd() + 1);
        _assertTabulationClosed(p);
        vm.expectEmit(address(p));
        emit IProposal.FinalResult(YES);
        p.finalize();
        assertTrue(p.isApproved());
        assertTrue(p.isFinalized());
        _assertTabulationClosed(p);
        vm.expectRevert("Already finalized");
        p.finalize();
    }

    function _assertTabulationClosed(Proposal p) private {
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
        Proposal p = _newProposal(SIMPLE, vm.getBlockNumber(), 0);
        assertEq(p.tabulationBlockEnd(), p.voteBlockEnd() + 1);
        _tabulation(p);
        vm.expectRevert("Tabulation not ended");
        p.finalize();
        _finalize(p);
        assertFalse(p.isApproved());
        assertEq(uint8(p.result()), uint8(NO));
    }

    function testZeroDelayWithSignedRootsReservesOneCorrectionBlock() public {
        Proposal p = _newProposal(SIMPLE, vm.getBlockNumber(), 0);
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

    function testFuzzQuorumsUseTheVotingEndSnapshot(uint64 approvals, uint64 rejects, uint64 absent, uint64 blank)
        public
    {
        _mint(voter, approvals);
        _mint(delegate, rejects);
        _mint(defaultVoter, absent);
        address abstainer = makeAddr("abstainer");
        _mint(abstainer, blank);
        Proposal[3] memory proposals;
        for (uint8 i; i < 3; ++i) {
            proposals[i] = _newProposal(IProposal.QuorumType(i), vm.getBlockNumber(), 5);
            _vote(proposals[i], voter, YES);
            _vote(proposals[i], delegate, NO);
            _vote(proposals[i], abstainer, BLANK);
        }
        _tabulation(proposals[0]);
        _mint(voter, 1000); // The post-snapshot balance must not affect the vote or supply denominator.
        uint256 supply = uint256(approvals) + rejects + absent;
        for (uint256 i; i < 3; ++i) {
            proposals[i].tabulateDirect(voter);
            proposals[i].tabulateDirect(delegate);
            proposals[i].tabulateDirect(abstainer);
            assertEq(proposals[i].results(uint8(BLANK)), blank);
            assertEq(proposals[i].results(uint8(YES)), approvals);
            assertEq(proposals[i].results(uint8(NO)), rejects);
        }
        vm.roll(proposals[0].tabulationBlockEnd() + 1);
        for (uint256 i; i < 3; ++i) proposals[i].finalize();
        assertEq(proposals[uint8(IProposal.QuorumType.Qualified)].isApproved(), approvals > (supply * 3) / 5);
        assertEq(proposals[uint8(IProposal.QuorumType.Absolute)].isApproved(), approvals > supply / 2);
        assertEq(proposals[uint8(SIMPLE)].isApproved(), approvals > rejects);
    }

    function testFinalizedControllerCanWithdrawWithoutChangingHistory() public {
        _mint(voter, 2);
        Proposal p = _openProposal();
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
        emit IProposal.EtherWithdrawn(voter, 1 ether);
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
