// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IProposal, MiniMeToken} from "./GovernanceFixture.sol";
import {
    DemocracyFactory,
    DemocracyCore,
    SpawnedDemocracy,
    DelegationChoice
} from "../../contracts/democracy/DemocracyFactory.sol";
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
}
