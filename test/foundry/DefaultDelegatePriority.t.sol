// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IDelegation, IProposal, Proposal, ProposalFactory} from "./GovernanceFixture.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {IDelegationLevels} from "../../contracts/democracy/delegation/IDelegation.sol";
import {ERC1167} from "../../contracts/deploy/ERC1167.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";

// The previous implementation forwarded unset account and default reads without ERC-165.
contract LegacyTopic {
    IDelegation public immutable parentDelegation;
    address private immutable localDefault;

    constructor(IDelegation parent, address nominee) {
        parentDelegation = parent;
        localDefault = nominee;
    }

    function delegatedToAt(address who, uint256 atBlock) external view returns (address) {
        if (who == address(0) && localDefault != address(0)) return localDefault;
        return parentDelegation.delegatedToAt(who, atBlock);
    }

    function delegations(address who, uint256 index) external view returns (uint96 fromBlock, address to) {
        if (who != address(0) || index != 0 || localDefault == address(0)) {
            assembly ("memory-safe") {
                mstore(0, shl(224, 0x4e487b71))
                mstore(4, 0x32)
                revert(0, 36)
            }
        }
        return (0, localDefault);
    }
}

contract DefaultDelegatePriorityTest is GovernanceFixture {
    address private ceo;
    address private swarm = makeAddr("Swarm");
    address private curator = makeAddr("Curator");
    Delegation private root;
    ProposalFactory private packedFactory;
    Proposal private individual;
    PackedProposal private packed;

    function setUp() public override {
        super.setUp();
        ceo = defaultVoter;
        root = Delegation(address(delegation));
        delegation = delegationFactory.createDelegation(root, address(this), swarm);
        delegation = delegationFactory.createDelegation(delegation, address(this), curator);
        _mint(voter, 100);
        packedFactory = ProposalFactory(
            deployCode("PackedProposalFactory.sol:PackedProposalFactory", abi.encode(token, address(0), bytes32(0)))
        );
        _openPair();
    }

    function _openPair() private {
        individual = _openProposal();
        packed = PackedProposal(
            address(
                packedFactory.createProposal(token, delegation, keccak256("agenda"), 10, vm.getBlockNumber(), 5, SIMPLE)
            )
        );
        assertEq(individual.voteBlockEnd(), packed.voteBlockEnd());
    }

    function _voteBoth(address who, IProposal.Vote choice) private {
        _vote(individual, who, choice);
        _vote(packed, who, choice);
    }

    function _checkBoth(address expected, IProposal.Vote choice) private {
        _tabulation(individual);
        if (expected == address(0)) {
            vm.expectRevert("No delegate voted");
            individual.tabulateDelegated(voter, false);
        } else if (expected == voter) {
            individual.tabulateDirect(voter);
        } else {
            assertEq(individual.delegateOf(voter), expected);
            individual.precomputeDelegation(voter, true);
            individual.tabulateDelegated(voter, true);
        }
        address[] memory holders = new address[](1);
        holders[0] = voter;
        packed.countHolders(holders);
        assertEq(individual.tabulated(voter), expected);
        assertEq(packed.tabulated(voter), expected);
        assertEq(packed.coveredWeight(), 100);
        assertEq(packed.unrepresented(), expected == address(0) ? 100 : 0);
        assertEq(individual.results(uint8(YES)), choice == YES ? 100 : 0);
        assertEq(individual.results(uint8(NO)), choice == NO ? 100 : 0);
        assertEq(packed.results(uint8(YES)), individual.results(uint8(YES)));
        assertEq(packed.results(uint8(NO)), individual.results(uint8(NO)));
    }

    function testRootWinsWhenAllThreeDefaultsVote() public {
        _voteBoth(ceo, YES);
        _voteBoth(swarm, YES);
        _voteBoth(curator, NO);
        _checkBoth(ceo, YES);
    }

    function testRootAloneCanClaim() public {
        _voteBoth(ceo, YES);
        _checkBoth(ceo, YES);
    }

    function testMiddleDefaultWinsWhenRootAbstains() public {
        _voteBoth(swarm, NO);
        _voteBoth(curator, YES);
        _checkBoth(swarm, NO);
    }

    function testClearingRootAfterClosePromotesMiddleOnlyForNextSnapshot() public {
        _voteBoth(ceo, YES);
        _voteBoth(swarm, NO);
        _tabulation(individual);
        root.setDefaultDelegate(address(0));
        _checkBoth(ceo, YES);

        _openPair();
        _voteBoth(ceo, YES);
        _voteBoth(swarm, NO);
        _checkBoth(swarm, NO);
    }

    function testClearingChildAfterCloseOnlyChangesNextSnapshot() public {
        _voteBoth(curator, YES);
        _tabulation(individual);
        Delegation(address(delegation)).setDefaultDelegate(address(0));
        _checkBoth(curator, YES);

        _openPair();
        _voteBoth(curator, YES);
        _checkBoth(address(0), IProposal.Vote.Null);
    }

    function testExplicitChoiceBeatsDefaultsAndResetRestoresPersonalInheritance() public {
        vm.prank(voter);
        root.delegate(delegate);
        _delegate(voter, curator);
        _voteBoth(ceo, YES);
        _voteBoth(curator, NO);
        _voteBoth(delegate, YES);
        _checkBoth(curator, NO);

        _openPair();
        _delegate(voter, address(0));
        _voteBoth(ceo, YES);
        _voteBoth(curator, YES);
        _voteBoth(delegate, NO);
        _checkBoth(delegate, NO);
    }

    function testHolderVoteBeatsPersonalAndDefaultDelegates() public {
        _delegate(voter, delegate);
        _voteBoth(delegate, YES);
        _voteBoth(ceo, YES);
        _voteBoth(voter, NO);
        _checkBoth(voter, NO);
    }

    function testSelfDelegationStopsBeforeDefaults() public {
        _delegate(voter, voter);
        _voteBoth(ceo, YES);
        _voteBoth(curator, YES);
        _checkBoth(address(0), IProposal.Vote.Null);
    }

    function testPersonalCycleDoesNotFallThroughToDefaults() public {
        _delegate(voter, delegate);
        _delegate(delegate, voter);
        _voteBoth(ceo, YES);
        _voteBoth(curator, YES);
        _checkBoth(address(0), IProposal.Vote.Null);
    }

    function testNobodyVotes() public {
        _checkBoth(address(0), IProposal.Vote.Null);
    }

    function _legacyChild(IDelegation parent, address nominee) private returns (IDelegation) {
        return IDelegation(address(new LegacyTopic(parent, nominee)));
    }

    function testLegacyTopicCannotHideAnUndeployedAncestor() public {
        address predicted = vm.computeCreateAddress(address(delegationFactory), vm.getNonce(address(delegationFactory)));
        IDelegation bridge = _legacyChild(IDelegation(predicted), address(0));
        vm.expectRevert(abi.encodeWithSelector(ERC1167.MissingCode.selector, predicted));
        delegationFactory.createDelegation(bridge, address(this), curator);

        Delegation middle = delegationFactory.createDelegation(root, address(this), swarm);
        assertEq(address(middle), predicted);
        Delegation leaf = delegationFactory.createDelegation(bridge, address(this), curator);
        assertEq(leaf.delegatedTo(ceo), swarm);
        assertEq(leaf.delegatedTo(swarm), curator);
    }

    function testLegacyParentCycleIsRejectedAtCreation() public {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        IDelegation first = _legacyChild(IDelegation(predicted), address(0));
        assertEq(address(first), predicted);
        IDelegation bridge = _legacyChild(first, address(0));
        vm.expectRevert("Cyclic topic hierarchy");
        delegationFactory.createDelegation(bridge, address(this), curator);
    }

    function testLegacyTopicForwardingTwoDefaultsDoesNotHideTheChild() public {
        IDelegation middle = Delegation(address(delegation)).parentDelegation();
        delegation = delegationFactory.createDelegation(_legacyChild(middle, address(0)), address(this), curator);
        _openPair();
        _voteBoth(curator, YES);
        assertEq(delegation.delegatedTo(address(0)), ceo);
        assertEq(delegation.delegatedTo(ceo), swarm);
        assertEq(delegation.delegatedTo(swarm), curator);
        _checkBoth(curator, YES);
    }

    function testConsecutiveLegacyParentsRemainVisibleInDefaultMetadata() public {
        address first = makeAddr("First legacy default");
        address second = makeAddr("Second legacy default");
        IDelegation older = _legacyChild(root, first);
        IDelegation newer = _legacyChild(older, second);
        Delegation child = delegationFactory.createDelegation(newer, address(this), curator);
        uint256 snapshot = vm.getBlockNumber();

        assertTrue(child.isDefaultAt(ceo, snapshot), "missing native root default");
        assertTrue(child.isDefaultAt(first, snapshot), "missing first legacy default");
        assertTrue(child.isDefaultAt(second, snapshot), "missing second legacy default");
        assertTrue(child.isDefaultAt(curator, snapshot), "missing new child default");
        assertEq(child.delegatedTo(address(0)), second);
        assertEq(child.delegatedTo(second), first);
        assertEq(child.delegatedTo(first), curator);
        assertEq(child.delegatedTo(curator), address(0));
    }

    function testLegacyOverrideStartsPartwayAlongTheInheritedChain() public {
        delegation = delegationFactory.createDelegation(_legacyChild(delegation, swarm), address(this), delegate);
        _openPair();
        _voteBoth(ceo, NO);
        _voteBoth(delegate, YES);
        assertEq(delegation.delegatedTo(address(0)), swarm);
        assertEq(delegation.delegatedTo(swarm), curator);
        assertEq(delegation.delegatedTo(curator), delegate);
        _checkBoth(delegate, YES);
    }

    function testReintroducedDefaultKeepsItsForwardedSuccessorAfterLegacyOverride() public {
        IDelegation middle = Delegation(address(delegation)).parentDelegation();
        IDelegation legacy = _legacyChild(middle, delegate);
        Delegation rejoin = delegationFactory.createDelegation(legacy, address(this), ceo);
        (address next, bool tail) = rejoin.delegationStepAt(swarm, vm.getBlockNumber());
        assertEq(next, address(0));
        assertTrue(tail);
        delegation = delegationFactory.createDelegation(rejoin, address(this), curator);
        _openPair();
        _voteBoth(curator, YES);
        assertEq(delegation.delegatedTo(address(0)), delegate);
        assertEq(delegation.delegatedTo(delegate), ceo);
        assertEq(delegation.delegatedTo(ceo), swarm);
        assertEq(delegation.delegatedTo(swarm), curator);
        assertTrue(Delegation(address(delegation)).isDefaultAt(swarm, vm.getBlockNumber()));
        (next, tail) = Delegation(address(delegation)).delegationStepAt(swarm, vm.getBlockNumber());
        assertEq(next, curator);
        assertFalse(tail);
        _tabulation(individual);
        rejoin.setDefaultDelegate(address(0));
        assertEq(delegation.delegatedTo(delegate), curator);
        _checkBoth(curator, YES);
    }

    function testChainOnlyParentCanReintroduceADisconnectedDefault() public {
        IDelegation middle = Delegation(address(delegation)).parentDelegation();
        IDelegation legacy = _legacyChild(middle, delegate);
        Delegation parent = delegationFactory.createDelegation(legacy, address(this), address(0));
        vm.mockCall(
            address(parent),
            abi.encodeCall(Delegation.supportsInterface, (type(IDelegationLevels).interfaceId)),
            abi.encode(false)
        );
        vm.mockCallRevert(address(parent), abi.encodeWithSelector(IDelegationLevels.localChoicesAt.selector), "");
        delegation = delegationFactory.createDelegation(parent, address(this), ceo);
        delegation = delegationFactory.createDelegation(delegation, address(this), curator);
        uint256 snapshot = vm.getBlockNumber();
        assertEq(parent.defaultTailAt(address(0), snapshot), delegate);
        assertEq(parent.defaultTailAt(ceo, snapshot), swarm);
        assertEq(parent.defaultTailAt(voter, snapshot), voter);
        assertEq(Delegation(address(delegation)).defaultTailAt(address(0), snapshot), curator);
        _openPair();
        _voteBoth(swarm, YES);
        _voteBoth(curator, NO);
        assertEq(delegation.delegatedTo(address(0)), delegate);
        assertEq(delegation.delegatedTo(delegate), ceo);
        assertEq(delegation.delegatedTo(ceo), swarm);
        assertEq(delegation.delegatedTo(swarm), curator);
        _tabulation(individual);
        vm.prank(ceo);
        root.delegate(ceo);
        assertEq(delegation.delegatedTo(ceo), ceo);
        assertEq(parent.defaultTailAt(ceo, vm.getBlockNumber()), swarm);
        assertEq(Delegation(address(delegation)).defaultTailAt(ceo, vm.getBlockNumber()), curator);
        _checkBoth(swarm, YES);
    }

    function testReintroducingForwardedDefaultsInReverseCannotCreateACycle() public {
        IDelegation middle = Delegation(address(delegation)).parentDelegation();
        IDelegation legacy = _legacyChild(middle, delegate);
        delegation = delegationFactory.createDelegation(legacy, address(this), swarm);
        delegation = delegationFactory.createDelegation(delegation, address(this), ceo);
        delegation = delegationFactory.createDelegation(delegation, address(this), curator);
        _openPair();
        _voteBoth(ceo, NO);
        _voteBoth(curator, YES);
        assertEq(delegation.delegatedTo(delegate), swarm);
        assertEq(delegation.delegatedTo(ceo), swarm);
        assertEq(delegation.delegatedTo(swarm), curator);
        _checkBoth(curator, YES);
    }

    function testAlternatingLegacyAndNewTopicsDoNotExpandRecursively() public {
        delegation = root;
        Delegation[] memory topics = new Delegation[](32);
        for (uint256 i; i < topics.length; ++i) {
            topics[i] = delegationFactory.createDelegation(_legacyChild(delegation, address(0)), address(this), ceo);
            delegation = topics[i];
        }
        delegation = delegationFactory.createDelegation(delegation, address(this), curator);
        assertEq(delegation.delegatedTo{gas: 16_777_216}(address(0)), ceo);
        assertEq(delegation.delegatedTo{gas: 16_777_216}(voter), address(0));
        assertEq(delegation.delegatedTo{gas: 16_777_216}(ceo), curator);
        _openPair();
        _voteBoth(curator, YES);
        _tabulation(individual);
        root.setDefaultDelegate(address(0));
        for (uint256 i; i < topics.length; ++i) {
            topics[i].setDefaultDelegate(address(0));
        }
        individual.precomputeDelegation{gas: 16_777_216}(address(0), false);
        individual.tabulateDelegated{gas: 16_777_216}(voter, true);
        assertEq(individual.results(uint8(YES)), 100);
        address[] memory holders = new address[](1);
        holders[0] = voter;
        for (uint256 i; i < 3; ++i) {
            packed.countHoldersWithLimit{gas: 16_777_216}(holders, 1);
        }
        assertEq(packed.tabulated(voter), curator);
        assertEq(packed.results(uint8(YES)), 100);
    }

    function testRepeatedDefaultsAcrossALegacyTopicReuseAncestorReads() public {
        delegation = IDelegation(address(0));
        for (uint256 i; i < 400; ++i) {
            if (i == 200) delegation = _legacyChild(delegation, address(0));
            address nominee = i == 399 ? curator : address(uint160(1000 + i % 200));
            delegation = delegationFactory.createDelegation(delegation, address(this), nominee);
        }
        assertEq(delegation.delegatedTo{gas: 16_777_216}(address(1199)), curator);
    }

    function testRepeatedDefaultsStayCountableAfterDeepHistoryChanges() public {
        Delegation[] memory topics = new Delegation[](120);
        delegation = IDelegation(address(0));
        // After 60 distinct defaults, skip 59 repeats to find the only voter.
        for (uint256 i; i < topics.length; ++i) {
            address nominee = i == 119 ? curator : address(uint160(1000 + i % 60));
            topics[i] = delegationFactory.createDelegation(delegation, address(this), nominee);
            delegation = topics[i];
        }
        _delegate(voter, address(1059));
        _openPair();
        _voteBoth(curator, YES);
        _tabulation(individual);
        address[] memory holders = new address[](1);
        holders[0] = voter;
        packed.countHoldersWithLimit(holders, 1);
        assertFalse(packed.counted(voter));
        for (uint256 i; i < topics.length; ++i) {
            topics[i].setDefaultDelegate(address(0));
        }
        packed.countHoldersWithLimit{gas: 16_777_216}(holders, 1);
        individual.tabulateDelegated{gas: 16_777_216}(voter, false);
        assertEq(packed.tabulated(voter), curator);
        assertEq(individual.tabulated(voter), curator);
        assertEq(packed.results(uint8(YES)), 100);
        assertEq(individual.results(uint8(YES)), 100);
    }

    function testPackedWalkResumesAcrossDefaultsAndCountsOnce() public {
        _voteBoth(curator, YES);
        _tabulation(individual);
        address[] memory holders = new address[](1);
        holders[0] = voter;
        vm.expectRevert(PackedProposal.InvalidStepLimit.selector);
        packed.countHoldersWithLimit(holders, 0);
        vm.expectRevert(PackedProposal.InvalidStepLimit.selector);
        packed.countHoldersWithLimit(holders, 33);
        packed.countHoldersWithLimit(holders, 2);
        packed.countHoldersWithLimit(holders, 1);
        assertFalse(packed.counted(voter));
        assertEq(packed.coveredWeight(), 0);
        packed.countHolders(holders);
        assertTrue(packed.counted(voter));
        _checkBoth(curator, YES);
    }
}
