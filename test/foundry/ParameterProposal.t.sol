// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Vm} from "forge-std/Vm.sol";
import {DemocracyCore, Proposal, ProposalFactory} from "./Democracy.t.sol";
import {OptimisticFixture, OptimisticProposal} from "./OptimisticProposal.t.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";
import {ERC20Token} from "../../contracts/token/ERC20Token.sol";

contract ParameterProposalTest is OptimisticFixture {
    bytes32 private constant MANIFEST = keccak256("limit choices");
    Proposal private approval;
    Proposal private veto;
    Proposal[] private choices;
    uint256 private calls;
    uint256 private limit;
    address private representative;
    bool private paused;

    function setLimit(uint256 value) external {
        require(msg.sender == address(democracy), "Only democracy");
        require(!paused, "Paused");
        ++calls;
        limit = value;
    }

    function elect(address candidate) external {
        require(msg.sender == address(democracy), "Only democracy");
        representative = candidate;
    }

    function noArgumentAction() external {
        ++calls;
    }

    function _values() private pure returns (bytes32[] memory values) {
        values = new bytes32[](3);
        values[1] = bytes32(uint256(11));
        values[2] = bytes32(uint256(22));
    }

    function _open(bytes32 topic) private {
        _openAt(topic, address(this), this.setLimit.selector, _values());
    }

    function _openAt(bytes32 topic, address target, bytes4 selector, bytes32[] memory options) private {
        _createAt(topic, target, selector, options);
        _loadTracks(options);
    }

    function _createAt(bytes32 topic, address target, bytes4 selector, bytes32[] memory options)
        private returns (uint256 gasUsed)
    {
        vm.recordLogs();
        uint256 start = vm.getBlockNumber() + START_DELAY;
        vm.prank(voter);
        uint256 before = gasleft();
        Proposal created = democracy.newParameterProposal(
            topic, target, selector, options, start, MANIFEST, ERC20Token(address(token))
        );
        gasUsed = before - gasleft();
        approval = created;
    }

    function _loadTracks(bytes32[] memory options) private {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(democracy) && logs[i].topics[0] == DemocracyCore.ProposalCreated.selector) {
                veto = Proposal(address(uint160(uint256(logs[i].topics[2]))));
            }
        }
        (bytes32[] memory values, Proposal[] memory tracks) = democracy.parameterChoices(address(approval));
        assertEq(values, options);
        assertEq(tracks.length, values.length);
        choices = tracks;
        vm.roll(approval.blockStart());
    }

    function _approveParent() private {
        _vote(approval, voter, YES);
        _tabulation(approval);
        approval.tabulateDirect(voter);
    }

    function _finish(uint256 finalizedChoices) private {
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.finalize();
        veto.finalize();
        for (uint256 i; i < finalizedChoices; ++i) choices[i].finalize();
    }

    function _settleWithoutCall(DemocracyCore.Settlement outcome, bool refund) private {
        vm.expectEmit(address(democracy));
        emit DemocracyCore.ProposalSettled(address(approval), outcome);
        (bool executed,) = democracy.executeProposal(approval);
        assertFalse(executed);
        assertEq(calls, 0);
        assertEq(token.balanceOf(voter), refund ? 100 : 100 - STAKE);
        assertEq(token.balanceOf(address(democracy)), refund ? 0 : STAKE);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
    }

    function testUniqueHighestWeightExecutesExactlyOnceDespiteAppendedCallerValue() public {
        _mint(delegate, 10);
        _open(0);
        bytes32[] memory values = _values();
        bytes32 hash = keccak256(
            abi.encode(
                keccak256("TopicDemocracy.ParameterProposal.v1"),
                bytes32(0),
                address(this),
                this.setLimit.selector,
                values
            )
        );
        assertEq(approval.dataHash(), hash);
        assertEq(veto.dataHash(), hash);
        for (uint256 i; i < choices.length; ++i) {
            assertEq(choices[i].dataHash(), keccak256(abi.encode(hash, values[i])));
            assertEq(choices[i].voteBlockEnd(), approval.voteBlockEnd());
        }
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        // A tie between the first two values must not mask a stronger third choice.
        DemocracyCore.Topic memory topic = democracy.topicInfo(0);
        vm.prank(voter);
        topic.approveDelegation.delegate(defaultVoter);
        _vote(choices[0], delegate, YES);
        _vote(choices[1], delegate, YES);
        _vote(choices[2], defaultVoter, YES);
        _approveParent();
        choices[0].tabulateDirect(delegate);
        choices[1].tabulateDirect(delegate);
        choices[2].tabulateDelegated(voter, false);
        _finish(3);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(choices[1]);

        bytes memory payload = abi.encodePacked(abi.encodeCall(democracy.executeProposal, (approval)), uint256(11));
        vm.expectEmit(address(democracy));
        emit DemocracyCore.ParameterSelected(address(approval), bytes32(uint256(22)));
        vm.prank(delegate);
        (bool ok, bytes memory result) = address(democracy).call(payload);
        assertTrue(ok && abi.decode(result, (bool)));
        assertEq(limit, 22);
        assertEq(calls, 1);
        assertEq(token.balanceOf(voter), 100);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
    }

    function testReorderedChoicesChangeEverySignedBallotDigest() public {
        uint256 beforeCreation = vm.snapshotState();
        _open(0);
        bytes32 parentDigest = approval.getVoteHash(YES);
        bytes32 vetoDigest = veto.getVoteHash(YES);
        bytes32 firstDigest = choices[0].getVoteHash(YES);
        bytes32 lastDigest = choices[2].getVoteHash(YES);

        assertTrue(vm.revertToStateAndDelete(beforeCreation));
        bytes32[] memory reordered = _values();
        (reordered[0], reordered[1]) = (reordered[1], reordered[0]);
        _openAt(0, address(this), this.setLimit.selector, reordered);
        assertNotEq(approval.getVoteHash(YES), parentDigest);
        assertNotEq(veto.getVoteHash(YES), vetoDigest);
        assertNotEq(choices[0].getVoteHash(YES), firstDigest);
        // Even the unchanged last value belongs to a different ballot list.
        assertNotEq(choices[2].getVoteHash(YES), lastDigest);
    }

    function testOccupiedParameterTrackSaltUsesBoundedFallback() public {
        bytes32 entropy = bytes32(uint256(12345));
        bytes32 hash = keccak256(
            abi.encode(
                keccak256("TopicDemocracy.ParameterProposal.v1"),
                bytes32(0),
                address(this),
                this.setLimit.selector,
                _values()
            )
        );
        bytes memory init = abi.encodeCall(
            Proposal.initialize,
            (
                token,
                democracy.topicInfo(0).approveDelegation,
                hash,
                TABULATION_DELAY,
                vm.getBlockNumber() + START_DELAY,
                VOTING_DELAY,
                SIMPLE,
                payable(address(democracy))
            )
        );
        vm.prevrandao(entropy);
        uint256 occupiedSalt = uint256(keccak256(abi.encode(uint256(0), hash, false, entropy)));
        address occupied = proposalFactory.newInstance(proposalFactory.base(), init, occupiedSalt);
        _openAt(0, address(this), this.setLimit.selector, _values());
        assertNotEq(address(approval), occupied);
        assertEq(address(approval), proposalFactory.predictInstanceAddress(
            proposalFactory.base(), init, uint256(keccak256(abi.encode(uint256(1), hash, false, entropy)))
        ));
        assertEq(approval.controller(), address(democracy));
    }

    function testSolidityIgnoresTrailingCalldataForNoArgumentFunction() public {
        bytes memory calldataWithIgnoredWord = abi.encodePacked(this.noArgumentAction.selector, bytes32(uint256(77)));
        (bool ok,) = address(this).call(calldataWithIgnoredWord);
        assertTrue(ok);
        assertEq(calls, 1);
    }

    function testGasForMaximumSizeElection() public {
        _mint(delegate, 10);
        assertEq(democracy.MAX_PARAMETER_CHOICES(), 8);
        bytes32[] memory candidates = new bytes32[](8);
        for (uint256 i; i < candidates.length; ++i) candidates[i] = bytes32(uint256(uint160(vm.addr(i + 1))));
        uint256 creationGas = _createAt(0, address(this), this.elect.selector, candidates);
        emit log_named_uint("newParameterProposal gas (10 clones)", creationGas);
        _loadTracks(candidates);

        // All choices pass quorum so settlement must read each one's approval weight.
        uint256 last = choices.length - 1;
        for (uint256 i; i < last; ++i) _vote(choices[i], delegate, YES);
        _vote(choices[last], voter, YES);
        _approveParent();
        for (uint256 i; i < last; ++i) choices[i].tabulateDirect(delegate);
        choices[last].tabulateDirect(voter);
        _finish(choices.length);
        for (uint256 i; i < choices.length; ++i) assertTrue(choices[i].isApproved());

        uint256 before = gasleft();
        (bool executed,) = democracy.executeProposal(approval);
        uint256 executionGas = before - gasleft();
        emit log_named_uint("executeProposal gas (8 approved choices)", executionGas);
        assertTrue(executed);
        assertEq(representative, vm.addr(candidates.length));
        (bytes32[] memory values, Proposal[] memory tracks) = democracy.parameterChoices(address(approval));
        assertEq(values.length, 0);
        assertEq(tracks.length, 0);
    }

    function testRejectedChoiceCannotOutrankAnApprovedChoice() public {
        _mint(delegate, 20);
        _mint(defaultVoter, 10);
        _open(0);
        _vote(choices[0], delegate, YES);
        _vote(choices[0], voter, NO);
        _vote(choices[1], defaultVoter, YES);
        _approveParent();
        choices[0].tabulateDirect(delegate);
        choices[0].tabulateDirect(voter);
        choices[1].tabulateDirect(defaultVoter);
        _finish(3);
        democracy.executeProposal(approval);
        assertEq(limit, 11);
    }

    function testMissingChoiceBlocksExecutionAndFailedCallCanRetryWithZeroWinner() public {
        _open(0);
        _vote(choices[0], voter, YES);
        _approveParent();
        choices[0].tabulateDirect(voter);
        _finish(2);
        vm.expectRevert("Choice not finalized");
        democracy.executeProposal(approval);
        choices[2].finalize();
        paused = true;
        vm.expectRevert("Paused");
        democracy.executeProposal(approval);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        paused = false;
        democracy.executeProposal(approval);
        assertEq(limit, 0);
        assertEq(calls, 1);
        assertEq(token.balanceOf(voter), 100);
    }

    function testTiedLeadersRefundWithoutExecuting() public {
        _open(0);
        _vote(choices[0], voter, YES);
        _vote(choices[1], voter, YES);
        _approveParent();
        choices[0].tabulateDirect(voter);
        choices[1].tabulateDirect(voter);
        _finish(3);
        _settleWithoutCall(DemocracyCore.Settlement.NoWinner, true);
    }

    function testNoChoiceVotesRefundWithoutExecuting() public {
        _open(0);
        _approveParent();
        _finish(3);
        _settleWithoutCall(DemocracyCore.Settlement.NoWinner, true);
    }

    function testRejectedParentForfeitsStakeEvenWithUnfinishedChoices() public {
        _open(0);
        _finish(0);
        _settleWithoutCall(DemocracyCore.Settlement.Rejected, false);
    }

    function testRevokingSelectorAfterVoteBlocksWinningCall() public {
        bytes32 topic = keccak256("limits");
        address[] memory targets = new address[](1);
        targets[0] = address(this);
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = this.setLimit.selector;
        vm.prank(address(democracy));
        democracy.addTopicWithManifest(
            topic,
            proposalFactory,
            0,
            STAKE,
            SIMPLE,
            [START_DELAY, VOTING_DELAY, TABULATION_DELAY],
            targets,
            selectors,
            MANIFEST
        );
        _open(topic);
        _vote(choices[1], voter, YES);
        _approveParent();
        choices[1].tabulateDirect(voter);
        _finish(3);
        vm.prank(address(democracy));
        democracy.changeTopicAllowance(topic, targets, selectors, new bool[](1));
        _settleWithoutCall(DemocracyCore.Settlement.PermissionRevoked, true);
    }

    function testInvalidChoicesOrChangedTermsCannotCollectStake() public {
        uint256 start = vm.getBlockNumber() + START_DELAY;
        ERC20Token bond = ERC20Token(address(token));
        bytes32[] memory values = _values();
        vm.startPrank(voter);
        vm.expectRevert("Missing parameter target code");
        democracy.newParameterProposal(0, delegate, this.setLimit.selector, values, start, MANIFEST, bond);
        vm.expectRevert("Bond asset changed");
        democracy.newParameterProposal(
            0, address(this), this.setLimit.selector, values, start, MANIFEST, ERC20Token(delegate)
        );
        vm.expectRevert("Missing manifest");
        democracy.newParameterProposal(0, address(this), this.setLimit.selector, values, start, 0, bond);
        values[2] = values[0];
        vm.expectRevert("Duplicate choice");
        democracy.newParameterProposal(0, address(this), this.setLimit.selector, values, start, MANIFEST, bond);
        vm.expectRevert("Bad choice count");
        democracy.newParameterProposal(
            0, address(this), this.setLimit.selector, new bytes32[](1), start, MANIFEST, bond
        );
        vm.expectRevert("Bad choice count");
        democracy.newParameterProposal(
            0, address(this), this.setLimit.selector, new bytes32[](9), start, MANIFEST, bond
        );
        vm.stopPrank();
        assertEq(token.balanceOf(voter), 100);
    }

    function testMissingCodeAtExecutionCannotConsumeWinningProposal() public {
        vm.etch(delegate, hex"00");
        _openAt(0, delegate, this.setLimit.selector, _values());
        _vote(choices[1], voter, YES);
        _approveParent();
        choices[1].tabulateDirect(voter);
        _finish(3);
        vm.etch(delegate, "");
        vm.expectRevert("Missing parameter target code");
        democracy.executeProposal(approval);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        (address destination,) = democracy.proposalAction(address(approval));
        assertEq(destination, delegate);
    }

    function _openWithWinner(ProposalFactory factory) private {
        _mint(delegate, 10);
        vm.prank(address(democracy));
        democracy.setProposalFactory(0, factory);
        _open(0);
        _vote(approval, voter, YES);
        _vote(choices[0], delegate, YES);
        _vote(choices[1], voter, YES);
        _vote(choices[2], delegate, YES);
    }

    function _executeWinner() private {
        for (uint256 i; i < choices.length; ++i) assertTrue(choices[i].isApproved());
        assertEq(choices[0].results(uint8(YES)), 10);
        assertEq(choices[1].results(uint8(YES)), 100 - STAKE);
        assertEq(choices[2].results(uint8(YES)), 10);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        vm.expectEmit(address(democracy));
        emit DemocracyCore.ParameterSelected(address(approval), bytes32(uint256(11)));
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(limit, 11);
        assertEq(calls, 1);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
    }

    function _packedParents(bool approveVeto) private returns (address[] memory holders) {
        ProposalFactory packed = ProposalFactory(
            deployCode("PackedProposalFactory.sol:PackedProposalFactory", abi.encode(token, address(0), bytes32(0)))
        );
        _openWithWinner(packed);
        vm.roll(veto.blockStart());
        if (approveVeto) _vote(veto, voter, YES);
        vm.roll(veto.tabulationBlockEnd() + 1);
        holders = new address[](3);
        holders[0] = voter;
        holders[1] = address(democracy.stakeEscrow());
        holders[2] = delegate;
        PackedProposal(address(approval)).countHolders(holders);
        PackedProposal(address(veto)).countHolders(holders);
        _finish(0);
    }

    function testPackedRecountExecutesHighestWeightChoiceOnce() public {
        address[] memory holders = _packedParents(false);
        for (uint256 i; i < choices.length; ++i) {
            PackedProposal(address(choices[i])).countHolders(holders);
            choices[i].finalize();
        }
        _executeWinner();
    }

    function _claimSupport(Proposal track, uint256 support) private {
        OptimisticProposal p = OptimisticProposal(payable(address(track)));
        _close(p);
        uint256 supply = token.totalSupplyAt(p.voteBlockEnd());
        _claim(p, [support, 0, 0, supply - support, supply]);
    }

    function testOptimisticAssertionsExecuteHighestWeightChoiceOnce() public {
        _openWithWinner(_factory(address(0), false));
        _claimSupport(approval, 100 - STAKE);
        _claimSupport(choices[0], 10);
        _claimSupport(choices[1], 100 - STAKE);
        _claimSupport(choices[2], 10);
        _claimSupport(veto, 0);
        _finish(choices.length);
        for (uint256 i; i < choices.length; ++i) {
            _assertPhase(OptimisticProposal(payable(address(choices[i]))), OptimisticProposal.Phase.Accepted);
        }
        _executeWinner();
    }

    function testOneUnfinishedPackedChoicePermitsCancellationOnlyAfterGrace() public {
        address[] memory holders = _packedParents(false);
        uint256 last = choices.length - 1;
        for (uint256 i; i < last; ++i) {
            PackedProposal(address(choices[i])).countHolders(holders);
            choices[i].finalize();
        }
        assertFalse(choices[last].isFinalized());
        vm.expectRevert("Choice not finalized");
        democracy.executeProposal(approval);
        uint256 earliest = democracy.unfinishedCancellationBlock(approval);
        vm.roll(earliest - 1);
        vm.expectRevert("Cancellation unavailable");
        democracy.cancelUnfinishedProposal(approval);
        vm.roll(earliest);
        vm.expectEmit(address(democracy));
        emit DemocracyCore.ProposalSettled(address(approval), DemocracyCore.Settlement.CancelledIncomplete);
        democracy.cancelUnfinishedProposal(approval);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        assertEq(calls, 0);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
    }

    function testUnfinishedPackedChoicesCannotTurnFinalVetoIntoRefund() public {
        _packedParents(true);
        vm.roll(veto.tabulationBlockEnd() + democracy.TALLY_RETRY_BLOCKS() + 1);
        vm.expectRevert("Both tracks finalized");
        democracy.cancelUnfinishedProposal(approval);
        _settleWithoutCall(DemocracyCore.Settlement.Vetoed, false);
    }
}
