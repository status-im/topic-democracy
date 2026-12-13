// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyCore, DemocracyFixture, Proposal, IProposal, IDelegation} from "./Democracy.t.sol";
import {OptimisticFixture, OptimisticProposal} from "./OptimisticProposal.t.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";
import {QuorumExceptions} from "../../contracts/democracy/QuorumExceptions.sol";
import {MiniMeToken} from "../../contracts/token/MiniMeToken.sol";

contract QuorumExceptionsTest is DemocracyFixture {
    function testOnlyAnExecutedSelfCallReplacesOrClearsThePolicyForFuturePairs() public {
        _mint(delegate, 900);
        _mint(defaultVoter, 50);
        democracy = _standalone(token, 0, SIMPLE, _one(delegate));
        address[] memory next = _one(defaultVoter);
        vm.expectRevert("Unauthorized");
        democracy.setQuorumExceptions(next);

        bytes memory change = abi.encodeCall(democracy.setQuorumExceptions, (next));
        (Proposal rejected, Proposal veto) = _propose(0, address(democracy), change);
        _decide(rejected, veto, true);
        democracy.executeProposal(rejected);
        assertEq(democracy.quorumExceptions(), _one(delegate));

        (Proposal update, Proposal noVeto) = _propose(0, address(democracy), change);
        _decide(update, noVeto, false);
        (Proposal pending, Proposal pendingVeto) = _propose(0, voter, "");
        vm.expectEmit(address(democracy));
        emit DemocracyCore.QuorumExceptionsConfigured(next);
        democracy.executeProposal(update);
        assertEq(democracy.quorumExceptions(), next);
        (Proposal future, Proposal futureVeto) = _propose(0, voter, "");
        _pass(0, address(democracy), abi.encodeCall(democracy.setQuorumExceptions, (new address[](0))));

        assertEq(democracy.quorumExceptions().length, 0);
        assertEq(pending.quorumSupply(), 150);
        assertEq(pendingVeto.quorumSupply(), 150);
        assertEq(future.quorumSupply(), 1000);
        assertEq(futureVeto.quorumSupply(), 1000);
        assertEq(pending.votingWeight(delegate), 0);
        assertEq(future.votingWeight(delegate), 900);
        (Proposal cleared,) = _propose(0, voter, "");
        assertEq(cleared.quorumSupply(), 1050);
    }

    function testBoundedSetRejectsInvalidAccountsAndCollapsesOverlappingRoles() public {
        address[] memory owners = new address[](32);
        for (uint256 i; i < owners.length; ++i) owners[i] = tokenController;
        _mint(tokenController, 900);
        democracy = _standalone(token, 0, SIMPLE, owners);
        assertEq(democracy.quorumExceptions(), _one(tokenController));
        (Proposal approval,) = _propose(0, voter, "");
        assertEq(approval.quorumSupply(), 100);
        vm.startPrank(address(democracy));
        vm.expectRevert("Invalid quorum exception");
        democracy.setQuorumExceptions(new address[](1));
        vm.expectRevert("Too many quorum exceptions");
        democracy.setQuorumExceptions(new address[](33));
        vm.stopPrank();
        assertEq(democracy.quorumExceptions(), _one(tokenController));
    }

    function testStrictAbsoluteThresholdOnBothTracks() public {
        _threshold(IProposal.QuorumType.Absolute, 50);
    }

    function testStrictQualifiedThresholdOnBothTracks() public {
        _threshold(IProposal.QuorumType.Qualified, 60);
    }

    function _threshold(IProposal.QuorumType quorum, uint256 boundary) private {
        _mint(tokenController, 900);
        democracy = _standalone(token, 0, quorum, _one(tokenController));
        vm.prank(voter);
        token.transfer(delegate, 100 - boundary);
        for (uint256 i; i < 2; ++i) {
            (Proposal approval, Proposal veto) = _propose(0, voter, "");
            vm.roll(approval.blockStart());
            _vote(approval, voter, YES);
            _vote(approval, tokenController, YES);
            vm.roll(veto.blockStart());
            _vote(veto, voter, YES);
            _vote(veto, tokenController, YES);
            _tabulation(veto);
            for (uint256 side; side < 2; ++side) {
                Proposal track = side == 0 ? approval : veto;
                track.tabulateDirect(voter);
                track.tabulateDirect(tokenController);
                assertEq(track.quorumSupply(), 100);
                assertEq(track.results(uint8(YES)), boundary + i);
            }
            vm.roll(veto.tabulationBlockEnd() + 1);
            approval.finalize();
            veto.finalize();
            assertEq(approval.isApproved(), i == 1);
            assertEq(veto.isApproved(), i == 1);
            vm.prank(delegate);
            token.transfer(voter, 1);
        }
    }

    function testBalancesUseEachCloseAndIgnoreLaterTransfers() public {
        _mint(delegate, 900);
        democracy = _standalone(token, 0, IProposal.QuorumType.Absolute, _one(delegate));
        (Proposal approval, Proposal veto) = _propose(0, voter, "");
        vm.roll(approval.voteBlockEnd());
        _vote(approval, voter, YES);
        _vote(veto, voter, YES);
        vm.prank(delegate);
        token.transfer(voter, 10);
        vm.roll(veto.voteBlockEnd());
        vm.prank(delegate);
        token.transfer(defaultVoter, 110);
        _tabulation(veto);
        vm.prank(delegate);
        token.transfer(voter, 780);
        approval.tabulateDirect(voter);
        veto.tabulateDirect(voter);
        assertEq(approval.quorumSupply(), 110);
        assertEq(veto.quorumSupply(), 220);
        _finalize(approval);
        _finalize(veto);
        assertTrue(approval.isApproved());
        assertFalse(veto.isApproved());
    }

    function testIgnoredOwnersCannotSupplySignedOrDelegatedWeightButCanRepresentOthers() public {
        address signer = vm.addr(1);
        _mint(signer, 500);
        _mint(delegate, 400);
        address[] memory owners = new address[](2);
        owners[0] = signer;
        owners[1] = delegate;
        democracy = _standalone(token, 0, SIMPLE, owners);
        (Proposal p,) = _propose(0, voter, "");
        vm.roll(p.blockStart());
        IDelegation graph = p.delegation();
        vm.prank(delegate);
        graph.delegate(signer);
        vm.prank(voter);
        graph.delegate(signer);
        bytes32 digest = p.getVoteHash(YES);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(1, digest);
        bytes memory sig = abi.encodePacked(r, s, v);
        p.voteSigned(keccak256(abi.encodePacked(bytes1(0), digest, signer, sig)));
        _tabulation(p);
        p.tabulateSigned(YES, 0, new bytes32[](0), sig);
        p.precomputeDelegation(delegate, false);
        p.tabulateDelegated(delegate, true);
        assertEq(p.results(uint8(YES)), 0);
        p.tabulateDelegated(voter, false);
        assertEq(p.results(uint8(YES)), 100);
        assertEq(p.tabulated(voter), signer);
    }

    function testAnyoneCanCacheClosingDeductionsWithoutChangingEitherTrack() public {
        _mint(delegate, 900);
        _mint(defaultVoter, 50);
        address[] memory accounts = new address[](3);
        accounts[0] = delegate;
        accounts[1] = delegate;
        accounts[2] = defaultVoter;
        democracy = _standalone(token, 0, IProposal.QuorumType.Absolute, accounts);
        (Proposal approval, Proposal veto) = _propose(0, voter, "");
        vm.roll(approval.voteBlockEnd());
        _vote(approval, voter, YES);
        vm.expectRevert(Proposal.InvalidExceptionBatch.selector);
        approval.cacheQuorumExceptions(1);
        _tabulation(approval);
        approval.tabulateDirect(voter);
        vm.prank(delegate);
        token.transfer(voter, 10);
        assertEq(approval.quorumSupply(), 100);
        vm.expectRevert(Proposal.InvalidExceptionBatch.selector);
        approval.cacheQuorumExceptions(0);
        vm.prank(defaultVoter);
        approval.cacheQuorumExceptions(1);
        assertEq(approval.cachedExceptionCount(), 1);
        assertEq(veto.cachedExceptionCount(), 0);
        // The first balance should never be read again for this track, even during finalization.
        vm.mockCallRevert(address(token), abi.encodeCall(token.balanceOfAt, (delegate, approval.voteBlockEnd())), "cached");
        assertEq(approval.quorumSupply(), 100);
        approval.cacheQuorumExceptions(type(uint256).max);
        assertEq(approval.cachedExceptionCount(), 2);
        vm.expectRevert(Proposal.InvalidExceptionBatch.selector);
        approval.cacheQuorumExceptions(1);
        _finalize(approval);
        assertTrue(approval.isApproved());
        assertEq(veto.quorumSupply(), 110);
    }

    function testInvalidSupplyIncludesDeductionsThatOverflowAcrossBatches() public {
        address[] memory owners = new address[](2);
        owners[0] = delegate;
        owners[1] = defaultVoter;
        democracy = _standalone(token, 0, IProposal.QuorumType.Absolute, owners);
        (Proposal approval,) = _propose(0, voter, "");
        _tabulation(approval);
        uint256 close = approval.voteBlockEnd();
        vm.mockCall(address(token), abi.encodeCall(token.totalSupplyAt, (close)), abi.encode(type(uint256).max));
        vm.mockCall(address(token), abi.encodeCall(token.balanceOfAt, (delegate, close)), abi.encode(type(uint256).max));
        vm.mockCall(address(token), abi.encodeCall(token.balanceOfAt, (defaultVoter, close)), abi.encode(uint256(1)));
        vm.expectRevert(Proposal.InvalidQuorumSupply.selector);
        approval.quorumSupply();
        approval.cacheQuorumExceptions(1);
        vm.expectRevert(Proposal.InvalidQuorumSupply.selector);
        approval.quorumSupply();
        vm.expectRevert(Proposal.InvalidQuorumSupply.selector);
        approval.cacheQuorumExceptions(1);
        assertEq(approval.cachedExceptionCount(), 1);
    }

    function testInconsistentSupplyCannotTurnAnInvalidDenominatorIntoApproval() public {
        _mint(delegate, 105);
        democracy = _standalone(token, 0, IProposal.QuorumType.Absolute, _one(delegate));
        (Proposal approval,) = _propose(0, voter, "");
        vm.roll(approval.blockStart());
        _vote(approval, voter, YES);
        _tabulation(approval);
        approval.tabulateDirect(voter);
        vm.mockCall(address(token), abi.encodeCall(token.totalSupplyAt, (approval.voteBlockEnd())), abi.encode(uint256(104)));
        vm.expectRevert(Proposal.InvalidQuorumSupply.selector);
        approval.quorumSupply();
        approval.cacheQuorumExceptions(1);
        vm.roll(approval.tabulationBlockEnd() + 1);
        vm.expectRevert(Proposal.InvalidQuorumSupply.selector);
        approval.finalize();
        assertFalse(approval.isFinalized());
    }
}

contract QuorumExceptionPackedTest is OptimisticFixture {
    function testEmptyPolicyAlwaysUsesTheOriginalTallySource() public {
        vm.expectRevert("Empty quorum policy");
        new QuorumExceptions(new address[](0));

        proposalFactory = _factory(address(0), false);
        Proposal track = proposalFactory.createProposalWithExceptions(
            token, delegation, bytes32(0), 10, block.number, 5, SIMPLE, QuorumExceptions(address(0))
        );
        assertEq(track.quorumExceptions().length, 0);
        assertEq(PackedProposal(address(track)).tallySource(), address(token));
    }

    function _withReserve(bool enrolled) private returns (OptimisticProposal track) {
        _mint(delegate, 900);
        proposalFactory = _factory(address(0), enrolled);
        democracy = _standalone(token, 0, IProposal.QuorumType.Absolute, _one(delegate));
        (Proposal approval,) = _propose(0, voter, "");
        track = OptimisticProposal(payable(address(approval)));
        vm.roll(track.blockStart());
        _vote(track, delegate, NO);
        _vote(track, voter, YES);
    }

    function testFilteredTallySourceOnlyServesItsClosingBlock() public {
        OptimisticProposal track = _withReserve(false);
        _close(track);
        uint256 close = track.voteBlockEnd();
        assertEq(track.tallySource(), address(track));
        assertEq(track.balanceOfAt(voter, close), 100);
        assertEq(track.totalSupplyAt(close), 100);
        vm.expectRevert(PackedProposal.SnapshotUnavailable.selector);
        track.balanceOfAt(delegate, close - 1);
        vm.expectRevert(PackedProposal.SnapshotUnavailable.selector);
        track.balanceOfAt(voter, close + 1);
        vm.expectRevert(PackedProposal.SnapshotUnavailable.selector);
        track.totalSupplyAt(close - 1);
        vm.expectRevert(PackedProposal.SnapshotUnavailable.selector);
        track.totalSupplyAt(close + 1);
    }

    function testCannotRotateToASingleClosingSnapshotEvenAtItsClose() public {
        democracy = _standalone(token, 0, IProposal.QuorumType.Absolute, new address[](0));
        Proposal externalTrack = _factory(address(0), false).createProposalWithExceptions(
            token, delegation, bytes32(0), 10, block.number, 60, SIMPLE, new QuorumExceptions(_one(delegate))
        );
        address snapshot = PackedProposal(address(externalTrack)).tallySource();
        assertEq(snapshot, address(externalTrack));
        (Proposal change, Proposal veto) = _propose(0, address(democracy),
            abi.encodeCall(democracy.setToken, (MiniMeToken(payable(snapshot)))));
        _decide(change, veto, false);
        vm.roll(externalTrack.voteBlockEnd());
        assertEq(MiniMeToken(payable(snapshot)).totalSupplyAt(vm.getBlockNumber()), 100);
        vm.expectRevert("Single snapshot source");
        democracy.executeProposal(change);
        assertEq(address(democracy.token()), address(token));
        vm.roll(vm.getBlockNumber() + 1);
        _propose(0, voter, "");
    }

    function testFullRecountReadsEachExcludedBalanceOnceOnFinalization() public {
        OptimisticProposal track = _withReserve(false);
        _close(track);
        track.countHolders(_one(voter));
        vm.expectCall(address(token), abi.encodeCall(token.balanceOfAt, (delegate, track.voteBlockEnd())), 1);
        _finalize(track);
        _assertPhase(track, OptimisticProposal.Phase.Recounted);
        assertTrue(track.isApproved());
    }

    function testUnchallengedClaimReadsEachExcludedBalanceOnceOnFinalization() public {
        OptimisticProposal track = _withReserve(false);
        _close(track);
        _claim(track, [uint256(100), 0, 0, 0, 100]);
        vm.expectCall(address(token), abi.encodeCall(token.balanceOfAt, (delegate, track.voteBlockEnd())), 1);
        _finalize(track);
        _assertPhase(track, OptimisticProposal.Phase.Accepted);
        assertTrue(track.isApproved());
    }

    function testWholeSupplyRejectsRawAssertionsAndReceiptsAndAcceptsAdjustedTotals() public {
        OptimisticProposal track = _withReserve(false);
        _close(track);
        assertEq(track.tallySource(), address(track));
        assertEq(track.balanceOfAt(delegate, track.voteBlockEnd()), 0);
        assertEq(track.totalSupplyAt(track.voteBlockEnd()), 100);
        track.cacheQuorumExceptions(1);
        assertEq(track.totalSupplyAt(track.voteBlockEnd()), 100);
        vm.prank(claimant);
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        track.assertTally{value: CLAIM}([uint256(100), 900, 0, 0, 1000], "ipfs://tally", claimantReviewer);
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        track.submitTallyProof("receipt", 100, 900, 0, 0, 1000);
        _claim(track, [uint256(100), 0, 0, 0, 100]);
        _finalize(track);
        _assertPhase(track, OptimisticProposal.Phase.Accepted);
        assertTrue(track.isApproved());
    }

    function testEnrolledReceiptCannotUseRawTokenJournalEvenWithBalancedTotals() public {
        OptimisticProposal track = _withReserve(true);
        track.enroll(_one(delegate));
        track.enroll(_one(voter));
        _close(track);
        uint256[5] memory totals = [uint256(100), 0, 0, 0, 100];
        verifier.allow(
            sha256(
                abi.encode(
                    block.chainid,
                    track,
                    track.dataHash(),
                    token,
                    track.delegation(),
                    track.voteBlockEnd(),
                    track.snapshotHash(),
                    track.inboxDigest(),
                    track.inboxCount(),
                    uint256(track.quorum()),
                    totals
                )
            )
        );
        vm.expectRevert("Invalid receipt");
        track.submitTallyProof("receipt", 100, 0, 0, 0, 100);
        _prove(track, totals);
        _finalize(track);
        assertTrue(track.isApproved());
    }
}
