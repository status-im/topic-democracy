// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IProposal, Proposal, ProposalFactory} from "./GovernanceFixture.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";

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
