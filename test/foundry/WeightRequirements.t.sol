// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IProposal, MiniMeToken, Proposal, ProposalFactory} from "./GovernanceFixture.sol";
import {
    DemocracyFactory,
    DemocracyCore,
    SpawnedDemocracy,
    DelegationChoice,
    SpawnPolicy
} from "../../contracts/democracy/DemocracyFactory.sol";
import {ERC20Token} from "../../contracts/token/ERC20Token.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";
import {WeightRequirements} from "../../contracts/democracy/WeightRequirements.sol";

contract WeightRequirementsTest is GovernanceFixture {
    DemocracyFactory private factory;
    MiniMeToken private nativeWeight;

    function setUp() public override {
        super.setUp();
        factory = DemocracyFactory(
            deployCode("DemocracyFactory.sol:DemocracyFactory", abi.encode(delegationFactory, proposalFactory))
        );
        nativeWeight = MiniMeToken(payable(deployCode("NativeETHWeight.sol:NativeETHWeight")));
    }

    function _spawn(MiniMeToken source, IProposal.QuorumType quorum, uint256 stake) private returns (SpawnedDemocracy) {
        DelegationChoice memory track = DelegationChoice(delegation, false, address(0));
        return factory.spawn(
            DemocracyCore(address(0)), 0, source, track, track, stake, quorum, [uint256(0), 5, 5], keccak256("manifest")
        );
    }

    function _addTopic(SpawnedDemocracy democracy, IProposal.QuorumType quorum, uint256 stake) private {
        vm.prank(address(democracy));
        democracy.addTopicWithManifest(
            keccak256("child"),
            proposalFactory,
            0,
            stake,
            quorum,
            [uint256(0), 5, 5],
            new address[](0),
            new bytes4[](0),
            keccak256("manifest")
        );
    }

    function testNativeSourceWorksForSimpleRootAndSpecializedTopic() public {
        SpawnedDemocracy democracy = _spawn(nativeWeight, SIMPLE, 0);
        _addTopic(democracy, SIMPLE, 0);
        assertEq(address(democracy.token()), address(nativeWeight));
        assertTrue(address(democracy.topicInfo(keccak256("child")).approveDelegation) != address(delegation));
    }

    function testNativeSourceRejectsSupplyQuorumsAndTokenBondsAtCreation() public {
        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        _spawn(nativeWeight, IProposal.QuorumType.Absolute, 0);
        vm.expectRevert(WeightRequirements.MissingTokenAllowance.selector);
        _spawn(nativeWeight, SIMPLE, 1);

        SpawnedDemocracy democracy = _spawn(nativeWeight, SIMPLE, 0);
        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        _addTopic(democracy, IProposal.QuorumType.Qualified, 0);
        vm.expectRevert(WeightRequirements.MissingTokenAllowance.selector);
        _addTopic(democracy, SIMPLE, 1);

        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        proposalFactory.createProposal(
            nativeWeight, delegation, bytes32(0), 5, block.number, 5, IProposal.QuorumType.Absolute
        );
    }

    function testTokenRotationChecksChildPolicies() public {
        SpawnedDemocracy democracy = _spawn(token, SIMPLE, 0);
        vm.prank(address(democracy));
        democracy.setToken(nativeWeight);
        assertEq(address(democracy.token()), address(nativeWeight));
        vm.prank(address(democracy));
        democracy.setToken(token);

        _addTopic(democracy, IProposal.QuorumType.Qualified, 0);
        vm.prank(address(democracy));
        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        democracy.setToken(nativeWeight);
        assertEq(address(democracy.token()), address(token));

        SpawnedDemocracy bonded = _spawn(token, SIMPLE, 0);
        _addTopic(bonded, SIMPLE, 1);
        vm.prank(address(bonded));
        vm.expectRevert(WeightRequirements.MissingTokenAllowance.selector);
        bonded.setToken(nativeWeight);
        assertEq(address(bonded.token()), address(token));
    }

    function _whole(MiniMeToken source) private returns (ProposalFactory) {
        return ProposalFactory(deployCode(
            "PackedProposalFactory.sol:PackedProposalFactory", abi.encode(source, address(0), bytes32(0))
        ));
    }

    function testSpawnAndTopicConfigurationCheckPinnedSource() public {
        ProposalFactory pinned = _whole(token);
        DelegationChoice memory track = DelegationChoice(delegation, false, address(0));
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        factory.spawnWithPolicy(DemocracyCore(address(0)), 0, nativeWeight, track, track, 0, SIMPLE,
            [uint256(0), 5, 5], keccak256("manifest"), SpawnPolicy(ERC20Token(address(0)), pinned, new address[](0)));

        SpawnedDemocracy democracy = _spawn(nativeWeight, SIMPLE, 0);
        vm.startPrank(address(democracy));
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        democracy.addTopicWithManifest(keccak256("child"), pinned, 0, 0, SIMPLE, [uint256(0), 5, 5],
            new address[](0), new bytes4[](0), keccak256("manifest"));
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        democracy.setProposalFactory(0, pinned);
        vm.stopPrank();
        assertEq(address(democracy.topicInfo(0).proposalFactory), address(proposalFactory));
        assertEq(address(democracy.topicInfo(keccak256("child")).approveDelegation), address(0));
    }

    function testMigrationChecksEveryRemainingPolicyAndPreservesExistingTracks() public {
        SpawnedDemocracy democracy = _spawn(token, SIMPLE, 0);
        _addTopic(democracy, SIMPLE, 0);
        ProposalFactory pinned = _whole(token);
        MiniMeToken replacement = MiniMeToken(payable(token.createCloneToken("New token", 18, "NEW", block.number, true)));
        ProposalFactory next = _whole(replacement);
        vm.startPrank(address(democracy));
        democracy.setProposalFactory(0, pinned);
        democracy.setProposalFactory(keccak256("child"), pinned);
        vm.stopPrank();
        Proposal oldTrack = Proposal(vm.computeCreateAddress(address(pinned), vm.getNonce(address(pinned))));
        democracy.newProposalWithManifest(0, voter, "", block.number, keccak256("first"));

        bytes32[] memory changed = new bytes32[](1);
        ProposalFactory[] memory factories = new ProposalFactory[](1);
        factories[0] = next;
        vm.startPrank(address(democracy));
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        democracy.setToken(replacement);
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        democracy.setTokenAndProposalFactories(replacement, changed, factories);
        assertEq(address(democracy.topicInfo(0).proposalFactory), address(pinned));
        assertEq(address(democracy.token()), address(token));

        changed = new bytes32[](2);
        changed[1] = keccak256("child");
        factories = new ProposalFactory[](2);
        factories[0] = next;
        factories[1] = proposalFactory;
        democracy.setTokenAndProposalFactories(replacement, changed, factories);
        vm.stopPrank();
        Proposal newTrack = Proposal(vm.computeCreateAddress(address(next), vm.getNonce(address(next))));
        democracy.newProposalWithManifest(0, voter, "", block.number, keccak256("second"));
        assertEq(address(oldTrack.token()), address(token));
        assertEq(address(newTrack.token()), address(replacement));
        assertEq(address(democracy.topicInfo(keccak256("child")).proposalFactory), address(proposalFactory));
    }

    function testFactoryControllerCanUpgradeAnEarlierImplementationForAdmission() public {
        SpawnedDemocracy democracy = _spawn(token, SIMPLE, 0);
        Proposal previous = Proposal(address(proposalFactory.base()));
        vm.mockCallRevert(address(previous), abi.encodeWithSelector(Proposal.validateSource.selector), "");
        vm.prank(address(democracy));
        vm.expectRevert("Factory lacks source validation");
        democracy.setToken(nativeWeight);

        Proposal upgraded = Proposal(deployCode("Proposal.sol:Proposal"));
        proposalFactory.setImplementation(upgraded);
        vm.prank(address(democracy));
        democracy.setToken(nativeWeight);
        democracy.newProposalWithManifest(0, voter, "", block.number, keccak256("new tracks"));
    }

    function testSourceRotationValidatesCurrentFactoryImplementation() public {
        SpawnedDemocracy democracy = _spawn(token, SIMPLE, 0);
        ProposalFactory pinned = _whole(token);
        proposalFactory.setImplementation(pinned.base());
        vm.prank(address(democracy));
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        democracy.setToken(nativeWeight);
        assertEq(address(democracy.token()), address(token));
    }
}
