// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture} from "./Democracy.t.sol";
import {Proposal, ProposalFactory} from "./GovernanceFixture.sol";
import {ProposalCreator} from "../../contracts/democracy/proposal/ProposalFactory.sol";
import {QuorumExceptions} from "../../contracts/democracy/QuorumExceptions.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {ERC1167} from "../../contracts/deploy/ERC1167.sol";
import {IInstance} from "../../contracts/deploy/IInstance.sol";
import {Instance} from "../../contracts/deploy/Instance.sol";
import {InstanceFactory} from "../../contracts/deploy/InstanceFactory.sol";

contract FactoryTest is DemocracyFixture {
    function testProposalCreationInterfaceMatchesTheControllerAssigningOverload() public view {
        bytes4 selector = ProposalCreator.createProposal.selector;
        assertTrue(proposalFactory.supportsInterface(selector));
        assertTrue(proposalFactory.supportsInterface(type(ProposalCreator).interfaceId));
        assertFalse(delegationFactory.supportsInterface(selector));
        assertTrue(proposalFactory.supportsInterface(InstanceFactory.supportsInterface.selector));
        assertFalse(proposalFactory.supportsInterface(0xffffffff));
    }

    function testExceptionPolicyMustMatchTheModelAtRegistrationAndCreation() public {
        vm.expectRevert("Invalid quorum policy");
        proposalFactory.createProposalWithExceptions(
            token, delegation, bytes32(0), 10, block.number, 5, SIMPLE, QuorumExceptions(address(token))
        );
        Proposal model = Proposal(address(proposalFactory.base()));
        vm.mockCall(address(model), abi.encodeCall(model.quorumPolicyCodeHash, ()), abi.encode(bytes32(0)));
        vm.prank(address(democracy));
        vm.expectRevert("Incompatible quorum policy");
        democracy.addTopic(keccak256("child"), proposalFactory, 0, 0, SIMPLE, 3, 7, 12, new address[](0), new bytes4[](0));
    }

    function testGenericFactoryCannotReplaceRootProposalFactory() public {
        IInstance implementation = proposalFactory.base();
        InstanceFactory generic = new InstanceFactory(implementation, implementation);
        ProposalFactory candidate = ProposalFactory(address(generic));
        (Proposal approval, Proposal veto) =
            _propose(0, address(democracy), abi.encodeCall(democracy.setProposalFactory, (bytes32(0), candidate)));
        _decide(approval, veto, false);
        vm.expectRevert("Invalid proposal factory");
        democracy.executeProposal(approval);

        // The original factory must still create the next approval and veto pair.
        _pass(0, address(token), abi.encodeCall(token.approve, (delegate, 1)));
        assertEq(token.allowance(address(democracy), delegate), 1);
    }

    function testExceptionUpdateRechecksEveryActiveFactoryAtExecution() public {
        Proposal replacement = Proposal(deployCode("Proposal.sol:Proposal"));
        ProposalFactory childFactory = new ProposalFactory(Proposal(address(proposalFactory.base())));
        vm.prank(address(democracy));
        democracy.addTopic(keccak256("child"), childFactory, 0, 0, SIMPLE, 3, 7, 12, new address[](0), new bytes4[](0));

        address[] memory owners = new address[](1);
        owners[0] = delegate;
        (Proposal approval, Proposal veto) = _propose(0, address(democracy), abi.encodeCall(democracy.setQuorumExceptions, (owners)));
        _decide(approval, veto, false);
        // The child factory selects a model built against a different exception policy after the vote.
        vm.mockCall(address(replacement), abi.encodeCall(replacement.quorumPolicyCodeHash, ()), abi.encode(bytes32(0)));
        childFactory.setImplementation(replacement);
        vm.expectRevert("Incompatible quorum policy");
        democracy.executeProposal(approval);
        assertEq(democracy.quorumExceptions().length, 0);

        // A clone forwards all policy getters but cannot initialize another valid factory clone.
        childFactory.setImplementation(approval);
        vm.expectRevert("Invalid clone target");
        democracy.executeProposal(approval);
        assertEq(democracy.quorumExceptions().length, 0);

        childFactory.setImplementation(proposalFactory.base());
        democracy.executeProposal(approval);
        assertEq(democracy.quorumExceptions(), owners);
        childFactory.setImplementation(replacement);
        _pass(0, address(democracy), abi.encodeCall(democracy.setQuorumExceptions, (new address[](0))));
        assertEq(democracy.quorumExceptions().length, 0);
    }

    function testTypedFactoriesRequireDeployedCodeForTheirUnifiedModel() public {
        IInstance implementation = proposalFactory.base();
        vm.expectRevert(abi.encodeWithSelector(ERC1167.MissingCode.selector, voter));
        new ProposalFactory(Proposal(voter));
        vm.expectRevert(abi.encodeWithSelector(ERC1167.MissingCode.selector, voter));
        proposalFactory.setImplementation(IInstance(voter));
        assertEq(address(proposalFactory.base()), address(implementation));
        assertEq(address(_openProposal().token()), address(token));
    }

    function testRetiredModelCannotCreateNewProposalsButExistingInstancesStayFixed() public {
        IInstance oldBase = proposalFactory.base();
        Proposal first = _openProposal();
        Proposal replacement = Proposal(deployCode("Proposal.sol:Proposal"));
        proposalFactory.setImplementation(replacement);
        assertEq(address(first.base()), address(oldBase));
        assertEq(address(_openProposal().base()), address(replacement));
        bytes memory data = _initialization(voter);
        vm.expectRevert("Unregistered implementation");
        proposalFactory.newInstance(oldBase, data, 42);
    }

    function testMissingInitializerAtCreationRollsBackStake() public {
        address implementation = address(proposalFactory.base());
        vm.etch(implementation, "");
        uint256 start = vm.getBlockNumber() + START_DELAY;
        vm.prank(voter);
        vm.expectRevert(abi.encodeWithSelector(ERC1167.MissingCode.selector, implementation));
        democracy.newProposal(0, delegate, "", start);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.allowance(voter, address(democracy)), 100);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
    }

    function testDelegationRejectsMissingInitializerAndNonInitializingCalls() public {
        IInstance implementation = delegationFactory.base();
        bytes memory data = abi.encodeCall(Delegation.initialize, (delegation, payable(voter), delegate));
        IInstance wrongBase = proposalFactory.base();
        vm.expectRevert("Unregistered implementation");
        delegationFactory.newInstance(wrongBase, data, 42);
        vm.expectRevert("Invalid delegation initializer");
        delegationFactory.newInstance(implementation, abi.encodeWithSignature("parentDelegation()"), 42);
        vm.expectRevert("Invalid delegation initializer");
        delegationFactory.newInstance(implementation, "", 42);
        assertEq(Delegation(delegationFactory.newInstance(implementation, data, 42)).controller(), voter);
        vm.etch(address(implementation), "");
        vm.expectRevert(abi.encodeWithSelector(ERC1167.MissingCode.selector, address(implementation)));
        delegationFactory.createDelegation(delegation);
    }

    function testCloneCannotBeUsedAsAnUninitializedModel() public {
        Proposal clone = _openProposal();
        proposalFactory.setImplementation(clone);
        bytes memory data = _initialization(voter);
        vm.expectRevert("Invalid clone target");
        proposalFactory.newInstance(clone, data, 42);
        vm.expectRevert("Invalid clone target");
        _openProposal();
    }

    function _initialization(address controller) private view returns (bytes memory) {
        return abi.encodeCall(
            Proposal.initialize, (token, delegation, keccak256("agenda"), 10, vm.getBlockNumber(), 5, SIMPLE, payable(controller))
        );
    }

    function testDeterministicProposalRequiresExplicitController() public {
        IInstance implementation = proposalFactory.base();
        bytes memory implicitData = abi.encodeWithSignature(
            "initialize(address,address,bytes32,uint256,uint256,uint256,uint8)",
            token,
            delegation,
            keccak256("agenda"),
            10,
            vm.getBlockNumber(),
            5,
            SIMPLE
        );
        vm.expectRevert("Explicit controller required");
        proposalFactory.newInstance(implementation, implicitData, 42);
        vm.expectRevert("Explicit controller required");
        proposalFactory.newInstance(implementation, abi.encodeWithSignature("voteBlockEnd()"), 42);
        vm.prank(voter);
        Proposal ordinary = _openProposal();
        bytes memory data = _initialization(voter);
        Proposal deterministic = Proposal(proposalFactory.newInstance(implementation, data, 42));
        assertEq(address(deterministic), proposalFactory.predictInstanceAddress(implementation, data, 42));
        assertEq(ordinary.controller(), voter);
        assertEq(deterministic.controller(), ordinary.controller());
        vm.prank(voter);
        deterministic.changeController(payable(delegate));
        _finalize(deterministic);
        vm.deal(address(deterministic), 1 ether);
        vm.prank(voter);
        vm.expectRevert("Unauthorized");
        deterministic.withdrawEther(payable(voter));
        vm.prank(delegate);
        deterministic.withdrawEther(payable(voter));
        assertEq(voter.balance, 1 ether);
    }

    function testGenericFactoryStillAllowsInstancesWithoutInitialization() public {
        IInstance implementation = delegationFactory.base();
        InstanceFactory generic = new InstanceFactory(implementation, implementation);
        Instance clone = generic.newInstance(implementation, IInstance(address(0)), "", 42);
        assertEq(address(clone.base()), address(implementation));
    }
}
