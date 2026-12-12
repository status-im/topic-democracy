// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Vm} from "forge-std/Vm.sol";
import {GovernanceFixture, Proposal, MiniMeToken, IDelegation} from "./GovernanceFixture.sol";
import {
    DemocracyFactory,
    DemocracyCore,
    SpawnedDemocracy,
    DelegationChoice
} from "../../contracts/democracy/DemocracyFactory.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";

contract SubDemocracyTest is GovernanceFixture {
    DemocracyFactory private factory;
    SpawnedDemocracy private origin;
    bytes32 private constant MANIFEST = 0x66444334cfc47d81840f88c1e690564d3c130e9237482a58d7631124e9b9a815;

    function setUp() public override {
        super.setUp();
        factory = DemocracyFactory(
            deployCode("DemocracyFactory.sol:DemocracyFactory", abi.encode(delegationFactory, proposalFactory))
        );
        origin = _spawn(DemocracyCore(address(0)), bytes32(0), token, _fresh(), _fresh());
    }

    function _fresh() private pure returns (DelegationChoice memory) {
        return DelegationChoice(IDelegation(address(0)), true, address(0));
    }

    function _spawn(
        DemocracyCore parent,
        bytes32 topic,
        MiniMeToken votingToken,
        DelegationChoice memory approval,
        DelegationChoice memory veto
    ) private returns (SpawnedDemocracy) {
        return factory.spawn(parent, topic, votingToken, approval, veto, 0, SIMPLE, [uint256(3), 7, 12], MANIFEST);
    }

    function _checkTrack(IDelegation track, DelegationChoice memory choice, address democracy) private view {
        if (choice.specialize) {
            Delegation specialized = Delegation(address(track));
            assertTrue(address(track) != address(choice.source));
            assertEq(address(specialized.parentDelegation()), address(choice.source));
            assertEq(specialized.controller(), democracy);
            assertEq(specialized.delegatedTo(address(0)), choice.defaultDelegate);
        } else {
            assertEq(address(track), address(choice.source));
            assertEq(Delegation(address(track)).controller(), address(origin));
        }
    }

    function testAnyoneCanLaunchWithEachIndependentApprovalAndVetoCombination() public {
        DemocracyCore.Topic memory parent = origin.topicInfo(bytes32(0));
        for (uint256 i; i < 4; ++i) {
            bool specializeApproval = i & 1 != 0;
            bool specializeVeto = i & 2 != 0;
            DelegationChoice memory approval = DelegationChoice(
                parent.approveDelegation, specializeApproval, specializeApproval ? delegate : address(0)
            );
            DelegationChoice memory veto =
                DelegationChoice(parent.vetoDelegation, specializeVeto, specializeVeto ? defaultVoter : address(0));
            address predicted = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
            vm.expectEmit(address(factory));
            emit DemocracyFactory.DemocracySpawned(predicted, address(origin), bytes32(0), MANIFEST);
            vm.prank(voter);
            SpawnedDemocracy child = _spawn(origin, bytes32(0), token, approval, veto);
            assertEq(address(child), predicted);
            assertEq(address(child).code.length, 45);
            DemocracyCore.Topic memory root = child.topicInfo(bytes32(0));
            _checkTrack(root.approveDelegation, approval, address(child));
            _checkTrack(root.vetoDelegation, veto, address(child));
            assertEq(root.votingBlockDelay, 7);
            assertEq(address(root.proposalFactory), address(proposalFactory));
        }
    }

    function testGrandchildUsesIndependentTokenAndMayReuseAnUnrelatedDelegation() public {
        SpawnedDemocracy sibling = _spawn(origin, 0, token, _fresh(), _fresh());
        SpawnedDemocracy child = _spawn(origin, 0, token, _fresh(), _fresh());
        IDelegation siblingTrack = sibling.topicInfo(0).vetoDelegation;
        MiniMeToken other = MiniMeToken(
            payable(deployCode(
                    "MiniMeToken.sol:MiniMeToken",
                    abi.encode(token.tokenFactory(), address(0), 0, "Community Token", uint8(18), "COM", true)
                ))
        );
        SpawnedDemocracy grandchild =
            _spawn(child, 0, other, DelegationChoice(siblingTrack, false, address(0)), _fresh());
        assertEq(address(grandchild.token()), address(other));
        assertEq(address(grandchild.topicInfo(0).approveDelegation), address(siblingTrack));
        assertEq(address(origin.token()), address(token));
        vm.prank(address(grandchild));
        vm.expectRevert("Unauthorized");
        sibling.setToken(other);
        vm.prank(address(grandchild));
        vm.expectRevert("Unauthorized");
        Delegation(address(siblingTrack)).setDefaultDelegate(voter);
    }

    function testLocalResetFollowsParentAtEachSnapshotIncludingDefault() public {
        DelegationChoice memory inheritApproval = DelegationChoice(delegation, true, address(0));
        SpawnedDemocracy child = _spawn(origin, 0, token, inheritApproval, _fresh());
        Delegation local = Delegation(address(child.topicInfo(0).approveDelegation));
        assertEq(local.delegatedTo(address(0)), defaultVoter);
        _delegate(voter, delegate);
        vm.roll(101);
        vm.prank(voter);
        local.delegate(voter);
        vm.roll(102);
        _delegate(voter, defaultVoter);
        vm.roll(103);
        vm.prank(voter);
        local.delegate(address(0));
        assertEq(local.delegatedToAt(voter, 100), delegate);
        assertEq(local.delegatedToAt(voter, 101), voter);
        assertEq(local.delegatedToAt(voter, 102), voter);
        assertEq(local.delegatedTo(voter), defaultVoter);
        vm.roll(104);
        vm.prank(address(child));
        local.setDefaultDelegate(delegate);
        vm.roll(105);
        vm.prank(address(child));
        local.setDefaultDelegate(address(0));
        assertEq(local.delegatedToAt(address(0), 104), defaultVoter);
        assertEq(local.delegatedToAt(defaultVoter, 104), delegate);
        assertEq(local.delegatedTo(defaultVoter), address(0));
        assertEq(local.delegatedTo(address(0)), defaultVoter);
    }

    function testInvalidSourcesTokensAndTopicsRevert() public {
        vm.expectRevert();
        _spawn(origin, 0, token, DelegationChoice(IDelegation(voter), false, address(0)), _fresh());
        vm.expectRevert("Invalid reuse");
        _spawn(origin, 0, token, DelegationChoice(delegation, false, delegate), _fresh());
        vm.expectRevert("Invalid reuse");
        _spawn(origin, 0, token, DelegationChoice(IDelegation(address(0)), false, address(0)), _fresh());
        vm.expectRevert();
        _spawn(origin, 0, MiniMeToken(payable(address(delegation))), _fresh(), _fresh());
        vm.expectRevert("Invalid parent topic");
        _spawn(origin, MANIFEST, token, _fresh(), _fresh());
        vm.expectRevert("Unauthorized");
        origin.initialize(token, _fresh(), _fresh(), 0, SIMPLE, [uint256(3), 7, 12]);
    }

    function testOnlyLocalBootstrapCanOmitAContentDigest() public {
        vm.expectRevert("Missing manifest");
        origin.newProposalWithManifest(bytes32(0), address(token), "", block.number + 3, bytes32(0));
        vm.prank(address(origin));
        vm.expectRevert("Missing manifest");
        origin.addTopicWithManifest(
            keccak256("topic"),
            proposalFactory,
            0,
            0,
            SIMPLE,
            [uint256(3), 7, 12],
            new address[](0),
            new bytes4[](0),
            bytes32(0)
        );
        vm.expectRevert("Missing manifest");
        factory.spawn(origin, 0, token, _fresh(), _fresh(), 0, SIMPLE, [uint256(3), 7, 12], bytes32(0));
        vm.chainId(1);
        vm.expectRevert("Missing manifest");
        factory.spawn(
            DemocracyCore(address(0)), 0, token, _fresh(), _fresh(), 0, SIMPLE, [uint256(3), 7, 12], bytes32(0)
        );
        vm.chainId(31337);
        vm.prank(voter);
        vm.expectRevert("Missing manifest");
        factory.spawn(
            DemocracyCore(address(0)), 0, token, _fresh(), _fresh(), 0, SIMPLE, [uint256(3), 7, 12], bytes32(0)
        );
        factory.spawn(
            DemocracyCore(address(0)), 0, token, _fresh(), _fresh(), 0, SIMPLE, [uint256(3), 7, 12], bytes32(0)
        );
        vm.expectRevert("Missing manifest");
        factory.spawn(
            DemocracyCore(address(0)), 0, token, _fresh(), _fresh(), 0, SIMPLE, [uint256(3), 7, 12], bytes32(0)
        );
    }

    function testGovernedTopicAndPairedProposalsCanBeDiscoveredFromEvents() public {
        bytes32 topic = keccak256("topic");
        vm.expectRevert("Unauthorized");
        origin.addTopicWithManifest(
            topic, proposalFactory, 0, 0, SIMPLE, [uint256(3), 7, 12], new address[](0), new bytes4[](0), MANIFEST
        );
        vm.expectEmit(address(origin));
        emit DemocracyCore.TopicCreated(topic, 0, MANIFEST);
        vm.prank(address(origin));
        origin.addTopicWithManifest(
            topic, proposalFactory, 0, 0, SIMPLE, [uint256(3), 7, 12], new address[](0), new bytes4[](0), MANIFEST
        );
        SpawnedDemocracy child = _spawn(origin, topic, token, _fresh(), _fresh());
        bytes memory data = abi.encodeCall(token.approve, (voter, 200));
        vm.recordLogs();
        child.newProposalWithManifest(0, address(token), data, block.number + 3, MANIFEST);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory created = logs[logs.length - 1];
        assertEq(created.emitter, address(child));
        assertEq(created.topics[0], keccak256("ProposalCreated(address,address,bytes32,bytes32)"));
        assertEq(created.topics[3], bytes32(0));
        assertEq(abi.decode(created.data, (bytes32)), MANIFEST);
        Proposal approval = Proposal(address(uint160(uint256(created.topics[1]))));
        Proposal veto = Proposal(address(uint160(uint256(created.topics[2]))));
        (address destination, bytes memory action) = child.proposalAction(address(approval));
        assertEq(destination, address(token));
        assertEq(action, data);
        assertEq(approval.dataHash(), keccak256(abi.encodePacked(bytes32(0), destination, action)));
        assertEq(approval.dataHash(), veto.dataHash());
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.finalize();
        veto.finalize();
        vm.expectEmit(address(child));
        emit DemocracyCore.ProposalSettled(address(approval), DemocracyCore.Settlement.Rejected);
        child.executeProposal(approval);
        (destination, action) = child.proposalAction(address(approval));
        assertEq(destination, address(0));
        assertEq(action.length, 0);
    }
}
