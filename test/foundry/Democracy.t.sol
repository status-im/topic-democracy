// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Vm} from "forge-std/Vm.sol";
import {GovernanceFixture, Proposal, IDelegation} from "./GovernanceFixture.sol";
import {ProposalFactory} from "../../contracts/democracy/proposal/ProposalFactory.sol";
import {Democracy, DemocracyCore} from "../../contracts/democracy/Democracy.sol";
import {MiniMeToken} from "../../contracts/token/MiniMeToken.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";

abstract contract DemocracyFixture is GovernanceFixture {
    uint256 internal constant STAKE = 3;
    uint256 internal constant START_DELAY = 3;
    uint256 internal constant VOTING_DELAY = 7;
    uint256 internal constant TABULATION_DELAY = 12;
    Democracy internal democracy;

    function setUp() public virtual override {
        super.setUp();
        democracy = Democracy(
            deployCode(
                "Democracy.sol:Democracy",
                abi.encode(
                    token,
                    delegationFactory,
                    proposalFactory,
                    IDelegation(address(0)),
                    IDelegation(address(0)),
                    STAKE,
                    SIMPLE,
                    START_DELAY,
                    VOTING_DELAY,
                    TABULATION_DELAY
                )
            )
        );
        _mint(voter, 100);
        vm.prank(voter);
        token.approve(address(democracy), 100);
    }

    function _propose(bytes32 topic, address destination, bytes memory data)
        internal
        returns (Proposal approval, Proposal veto)
    {
        uint256 start = vm.getBlockNumber() + START_DELAY;
        vm.recordLogs();
        vm.prank(voter);
        democracy.newProposal(topic, destination, data, start);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        address[2] memory instances;
        uint256 count;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(proposalFactory)
                    && logs[i].topics[0] == keccak256("InstanceCreated(address)")
            ) {
                instances[count++] = abi.decode(logs[i].data, (address));
            }
        }
        assertEq(count, 2);
        return (Proposal(instances[0]), Proposal(instances[1]));
    }

    function _decide(Proposal approval, Proposal veto, bool approveVeto) internal {
        vm.roll(approval.blockStart());
        _vote(approval, voter, YES);
        vm.roll(veto.blockStart());
        if (approveVeto) _vote(veto, voter, YES);
        _tabulation(approval);
        approval.tabulateDirect(voter);
        if (approveVeto) {
            _tabulation(veto);
            veto.tabulateDirect(voter);
        }
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.finalize();
        veto.finalize();
        assertTrue(approval.isApproved());
        assertEq(veto.isApproved(), approveVeto);
    }

    function _pass(bytes32 topic, address destination, bytes memory data) internal {
        (Proposal approval, Proposal veto) = _propose(topic, destination, data);
        _decide(approval, veto, false);
        (bool success,) = democracy.executeProposal(approval);
        assertTrue(success);
    }
}

contract DemocracyTest is DemocracyFixture {
    function testBlankStopsDelegationOnlyOnThisApproval() public {
        DemocracyCore.Topic memory topic = democracy.topicInfo(0);
        address holder = makeAddr("holder");
        _mint(holder, 20);
        vm.startPrank(holder);
        topic.approveDelegation.delegate(delegate);
        topic.vetoDelegation.delegate(defaultVoter);
        vm.stopPrank();

        (Proposal approval, Proposal veto) = _propose(0, delegate, "");
        (Proposal other,) = _propose(0, defaultVoter, "");
        vm.roll(approval.blockStart());
        _vote(approval, delegate, YES);
        _vote(approval, holder, NO);
        _vote(approval, holder, BLANK);
        _vote(other, delegate, YES);
        vm.roll(veto.blockStart());
        _vote(veto, defaultVoter, NO);

        _tabulation(veto);
        vm.expectRevert("Source already voted");
        approval.tabulateDelegated(holder, false);
        approval.tabulateDirect(holder);
        assertEq(approval.tabulated(holder), holder);
        assertEq(approval.results(uint8(BLANK)), 20);
        assertEq(approval.results(uint8(YES)), 0);
        assertEq(approval.results(uint8(NO)), 0);
        veto.tabulateDelegated(holder, false);
        other.tabulateDelegated(holder, false);
        assertEq(veto.tabulated(holder), defaultVoter);
        assertEq(veto.results(uint8(NO)), 20);
        assertEq(other.tabulated(holder), delegate);
        assertEq(other.results(uint8(YES)), 20);
        assertEq(topic.approveDelegation.delegatedTo(holder), delegate);
        assertEq(topic.vetoDelegation.delegatedTo(holder), defaultVoter);
    }

    function testDemocracyControlsBothDelegationsForRootAndChildTopics() public {
        bytes32 child = keccak256("child");
        vm.prank(address(democracy));
        democracy.addTopic(child, proposalFactory, 0, 0, SIMPLE,
            START_DELAY, VOTING_DELAY, TABULATION_DELAY, new address[](0), new bytes4[](0));
        _assertDelegationControllers(bytes32(0));
        _assertDelegationControllers(child);
        DemocracyCore.Topic memory root = democracy.topicInfo(0);
        DemocracyCore.Topic memory branch = democracy.topicInfo(child);
        vm.startPrank(voter);
        root.approveDelegation.delegate(delegate);
        root.vetoDelegation.delegate(defaultVoter);
        vm.stopPrank();
        assertEq(branch.approveDelegation.delegatedTo(voter), delegate);
        assertEq(branch.vetoDelegation.delegatedTo(voter), defaultVoter);
    }

    function _assertDelegationControllers(bytes32 topicId) private view {
        DemocracyCore.Topic memory topic = democracy.topicInfo(topicId);
        assertEq(Delegation(address(topic.approveDelegation)).controller(), address(democracy));
        assertEq(Delegation(address(topic.vetoDelegation)).controller(), address(democracy));
    }

    function testRejectsUnusableGovernanceDependenciesAndUnknownTopics() public {
        address empty = makeAddr("not deployed");
        bytes32 child = keccak256("child");
        vm.startPrank(address(democracy));
        vm.expectRevert("Invalid token");
        democracy.setToken(MiniMeToken(payable(empty)));
        vm.expectRevert("Invalid proposal factory");
        democracy.setProposalFactory(0, ProposalFactory(empty));
        vm.expectRevert("Invalid topic");
        democracy.setProposalFactory(child, proposalFactory);
        vm.expectRevert("Invalid proposal factory");
        democracy.addTopic(child, ProposalFactory(empty), 0, 0, SIMPLE, 1, 2, 3, new address[](0), new bytes4[](0));
        vm.expectRevert();
        democracy.setToken(MiniMeToken(payable(address(delegationFactory))));
        vm.expectRevert();
        democracy.setProposalFactory(0, ProposalFactory(address(delegationFactory)));
        democracy.addTopic(child, proposalFactory, 0, 0, SIMPLE, 1, 2, 3, new address[](0), new bytes4[](0));
        democracy.setProposalFactory(child, proposalFactory);
        vm.stopPrank();
        assertEq(address(democracy.token()), address(token));
        _pass(0, address(democracy), abi.encodeCall(democracy.setProposalFactory, (bytes32(0), proposalFactory)));
        _pass(0, address(token), abi.encodeCall(token.approve, (delegate, 1)));
        assertEq(token.allowance(address(democracy), delegate), 1);
    }

    function testInvalidGovernanceChangeRollsBackAndLeavesRootUsable() public {
        ProposalFactory missing = ProposalFactory(makeAddr("not deployed"));
        (Proposal approval, Proposal veto) =
            _propose(0, address(democracy), abi.encodeCall(democracy.setProposalFactory, (bytes32(0), missing)));
        _decide(approval, veto, false);
        vm.expectRevert("Invalid proposal factory");
        democracy.executeProposal(approval);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        _pass(0, address(token), abi.encodeCall(token.approve, (delegate, 1)));
        assertEq(token.allowance(address(democracy), delegate), 1);
    }

    function testZeroDestinationIsRejectedBeforeCollectingStake() public {
        uint256 start = vm.getBlockNumber() + START_DELAY;
        vm.prank(voter);
        vm.expectRevert("Missing destination");
        democracy.newProposal(0, address(0), "", start);
        assertEq(token.balanceOf(voter), 100);
    }

    function testRevokedActionSettlesWithoutExecutionAndRefundsLockedStake() public {
        bytes32 topic = keccak256("payments");
        address[] memory destinations = new address[](1);
        destinations[0] = address(token);
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = token.approve.selector;
        vm.prank(address(democracy));
        democracy.addTopicWithManifest(topic, proposalFactory, bytes32(0), STAKE, SIMPLE,
            [START_DELAY, VOTING_DELAY, TABULATION_DELAY], destinations, selectors, keccak256("metadata"));
        (Proposal approval, Proposal veto) =
            _propose(topic, address(token), abi.encodeCall(token.approve, (delegate, 42)));
        _decide(approval, veto, false);
        vm.prank(address(democracy));
        democracy.changeTopicAllowance(topic, destinations, selectors, new bool[](1));
        vm.expectEmit(address(democracy));
        emit DemocracyCore.ProposalSettled(address(approval), DemocracyCore.Settlement.PermissionRevoked);
        (bool executed,) = democracy.executeProposal(approval);
        assertFalse(executed);
        assertEq(token.allowance(address(democracy), delegate), 0);
        assertEq(token.balanceOf(voter), 100);
    }

    function testApprovalAndVetoUseTheConfiguredDurations() public {
        uint256 start = vm.getBlockNumber() + START_DELAY;
        (Proposal approval, Proposal veto) = _propose(0, delegate, "");
        assertEq(approval.blockStart(), start);
        assertEq(approval.voteBlockEnd(), start + VOTING_DELAY);
        assertEq(veto.blockStart(), start + VOTING_DELAY);
        assertEq(veto.voteBlockEnd(), start + VOTING_DELAY + START_DELAY);
        assertEq(approval.tabulationBlockEnd(), approval.voteBlockEnd() + TABULATION_DELAY);
        assertEq(veto.tabulationBlockEnd(), veto.voteBlockEnd() + TABULATION_DELAY);
    }

    function testFundedProposalExecutesOnceAndItsFinalizedHistoryRemainsReadable() public {
        bytes memory action = abi.encodeCall(token.approve, (delegate, 42));
        (Proposal approval, Proposal veto) = _propose(0, address(token), action);
        assertEq(token.balanceOf(voter), 100 - STAKE);
        vm.deal(address(approval), 1 ether);
        vm.deal(address(veto), 2 ether);
        vm.expectRevert("Approve not finalized");
        democracy.executeProposal(approval);
        _decide(approval, veto, false);
        // A rejecting withdrawal recipient cannot block the independent governance execution.
        vm.prank(address(democracy));
        vm.expectRevert("Ether transfer failed");
        approval.withdrawEther(payable(address(this)));
        (bool ok,) = democracy.executeProposal(approval);
        assertTrue(ok);
        assertTrue(approval.isApproved());
        assertFalse(veto.isApproved());
        assertEq(approval.results(uint8(YES)), 100 - STAKE);
        assertEq(address(approval).balance, 1 ether);
        assertEq(address(veto).balance, 2 ether);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.allowance(address(democracy), delegate), 42);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
        uint256 beforeBalance = delegate.balance;
        _pass(0, address(approval), abi.encodeCall(approval.withdrawEther, (payable(delegate))));
        assertEq(delegate.balance, beforeBalance + 1 ether);
        assertTrue(approval.isApproved());
    }

    function testVetoBlocksActionAndForfeitsStakeToTreasury() public {
        (Proposal approval, Proposal veto) =
            _propose(0, address(token), abi.encodeCall(token.approve, (delegate, 42)));
        _decide(approval, veto, true);
        (bool executed,) = democracy.executeProposal(approval);
        assertFalse(executed);
        assertEq(token.allowance(address(democracy), delegate), 0);
        assertEq(token.balanceOf(address(democracy)), STAKE);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        assertTrue(approval.isFinalized());
        assertTrue(veto.isApproved());
    }

    function testScopedAndWildcardPermissionsControlChildActions() public {
        bytes32 topic = keccak256("payments");
        bytes memory approve = abi.encodeCall(token.approve, (voter, 42));
        bytes memory transfer = abi.encodeCall(token.transfer, (voter, 1));
        address[] memory destinations = new address[](2);
        bytes4[] memory selectors = new bytes4[](2);
        destinations[0] = address(token);
        destinations[1] = delegate;
        selectors[0] = MiniMeToken.approve.selector;
        selectors[1] = MiniMeToken.transfer.selector;
        _pass(
            0,
            address(democracy),
            abi.encodeCall(
                democracy.addTopic,
                (
                    topic,
                    proposalFactory,
                    bytes32(0),
                    0,
                    SIMPLE,
                    START_DELAY,
                    VOTING_DELAY,
                    TABULATION_DELAY,
                    destinations,
                    selectors
                )
            )
        );
        assertTrue(democracy.isTopicAllowed(topic, address(token), approve));
        assertTrue(democracy.isTopicAllowed(topic, delegate, transfer));
        assertFalse(democracy.isTopicAllowed(topic, delegate, approve));
        assertFalse(democracy.isTopicAllowed(topic, address(token), transfer));
        assertFalse(democracy.isTopicAllowed(topic, address(token), hex"01"));
        _pass(topic, address(token), approve);
        assertEq(token.allowance(address(democracy), voter), 42);

        (Proposal pending, Proposal veto) =
            _propose(topic, address(token), abi.encodeCall(token.approve, (voter, 0)));
        _decide(pending, veto, false);

        destinations = new address[](3);
        selectors = new bytes4[](3);
        bool[] memory allowed = new bool[](3);
        destinations[0] = address(token);
        selectors[0] = MiniMeToken.approve.selector;
        selectors[1] = MiniMeToken.transfer.selector; // Any destination for this selector.
        allowed[1] = true;
        destinations[2] = defaultVoter; // Any selector for this destination.
        allowed[2] = true;
        _pass(
            0,
            address(democracy),
            abi.encodeCall(democracy.changeTopicAllowance, (topic, destinations, selectors, allowed))
        );
        assertFalse(democracy.isTopicAllowed(topic, address(token), approve));
        (bool executed,) = democracy.executeProposal(pending);
        assertFalse(executed);
        assertEq(token.allowance(address(democracy), voter), 42);
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(pending);
        assertTrue(democracy.isTopicAllowed(topic, address(token), transfer));
        assertTrue(democracy.isTopicAllowed(topic, defaultVoter, ""));
        assertFalse(democracy.isTopicAllowed(topic, delegate, ""));
    }
}
