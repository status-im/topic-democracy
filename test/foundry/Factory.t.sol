// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture} from "./Democracy.t.sol";
import {ProposalBase, ProposalFactory} from "./GovernanceFixture.sol";
import {ProposalCreator} from "../../contracts/democracy/proposal/ProposalFactory.sol";
import {Instance} from "../../contracts/deploy/Instance.sol";
import {InstanceAbstract} from "../../contracts/deploy/InstanceAbstract.sol";
import {InstanceFactory} from "../../contracts/deploy/InstanceFactory.sol";

contract FactoryTest is DemocracyFixture {
    InstanceAbstract private constant NONE = InstanceAbstract(address(0));

    function testProposalCreationInterfaceMatchesTheControllerAssigningOverload() public view {
        bytes4 selector = ProposalCreator.createProposal.selector;
        assertTrue(proposalFactory.supportsInterface(selector));
        assertFalse(delegationFactory.supportsInterface(selector));
        assertTrue(proposalFactory.supportsInterface(InstanceFactory.supportsInterface.selector));
        assertFalse(proposalFactory.supportsInterface(0xffffffff));
    }

    function testGenericFactoryCannotReplaceRootProposalFactory() public {
        InstanceAbstract implementation = proposalFactory.base();
        InstanceFactory generic = new InstanceFactory(implementation, proposalFactory.getInit(implementation), NONE);
        ProposalFactory candidate = ProposalFactory(address(generic));
        (ProposalBase approval, ProposalBase veto) =
            _propose(0, address(democracy), abi.encodeCall(democracy.setProposalFactory, (bytes32(0), candidate)));
        _decide(approval, veto, false);
        vm.expectRevert("Invalid proposal factory");
        democracy.executeProposal(approval);

        // The original factory must still create the next approval and veto pair.
        _pass(0, address(token), abi.encodeCall(token.approve, (delegate, 1)));
        assertEq(token.allowance(address(democracy), delegate), 1);
    }

    function testActivePrototypesCannotBeDeletedOrOverwrittenWithoutInitialization() public {
        InstanceAbstract implementation = proposalFactory.base();
        InstanceAbstract initializer = proposalFactory.getInit(implementation);
        vm.expectRevert("Active prototype");
        proposalFactory.delPrototype(implementation);
        vm.expectRevert("Invalid initializer");
        proposalFactory.addPrototype(implementation, NONE, NONE);
        vm.expectRevert("Invalid base");
        proposalFactory.updateBase(InstanceAbstract(voter), initializer, NONE, false, false);
        assertEq(address(proposalFactory.base()), address(implementation));
        assertEq(address(proposalFactory.getInit(implementation)), address(initializer));
        assertEq(address(_openProposal().token()), address(token));

        InstanceAbstract delegationBase = delegationFactory.base();
        vm.expectRevert("Active prototype");
        delegationFactory.delPrototype(delegationBase);
        vm.expectRevert("Invalid initializer");
        delegationFactory.updateBase(delegationBase, InstanceAbstract(voter), NONE, false, false);
        assertEq(delegationFactory.createDelegation(delegation, voter, delegate).controller(), voter);
    }

    function testTypedConstructorRejectsMissingInitializer() public {
        InstanceAbstract implementation = proposalFactory.base();
        vm.expectRevert("Invalid initializer");
        new ProposalFactory(implementation, NONE, NONE);
    }

    function testRetiredPrototypeCannotCreateNewProposalsButKeepsApprovedUpgrade() public {
        InstanceAbstract oldBase = proposalFactory.base();
        InstanceAbstract initializer = proposalFactory.getInit(oldBase);
        InstanceAbstract replacement = InstanceAbstract(deployCode("ProposalBase.sol:ProposalBase"));
        proposalFactory.updateBase(replacement, initializer, NONE, true, false);
        proposalFactory.delPrototype(oldBase);
        assertFalse(proposalFactory.isBase(oldBase));
        assertEq(address(proposalFactory.getInit(oldBase)), address(0));
        assertTrue(proposalFactory.isUpgradable(oldBase, replacement));
        assertEq(address(_openProposal().base()), address(replacement));
        bytes memory data = _initialization(voter);
        vm.expectRevert("Unregistered initializer");
        proposalFactory.newInstance(oldBase, initializer, data, 42);
    }

    function testEmergencyBaseIsRecognizedUntilItsLastReferenceIsRemoved() public {
        InstanceAbstract implementation = proposalFactory.base();
        InstanceAbstract initializer = proposalFactory.getInit(implementation);
        InstanceAbstract other = InstanceAbstract(deployCode("ProposalBase.sol:ProposalBase"));
        InstanceAbstract emergency = InstanceAbstract(deployCode("ProposalBase.sol:ProposalBase"));
        proposalFactory.addPrototype(implementation, initializer, emergency);
        proposalFactory.addPrototype(other, initializer, emergency);
        proposalFactory.delPrototype(other);
        assertTrue(proposalFactory.isBase(emergency));
        proposalFactory.addPrototype(implementation, initializer, NONE);
        assertFalse(proposalFactory.isBase(emergency));
    }

    function testMissingInitializerAtCreationRollsBackStake() public {
        vm.etch(address(proposalFactory.getInit(proposalFactory.base())), "");
        uint256 start = vm.getBlockNumber() + START_DELAY;
        vm.prank(voter);
        vm.expectRevert("Invalid initializer");
        democracy.newProposal(0, delegate, "", start);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.allowance(voter, address(democracy)), 100);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
    }

    function testDelegationRejectsMissingInitializerAndNonInitializingCalls() public {
        InstanceAbstract implementation = delegationFactory.base();
        InstanceAbstract initializer = delegationFactory.getInit(implementation);
        bytes memory data = abi.encodeWithSignature("createDelegation(address)", delegation);
        vm.expectRevert("Invalid initializer");
        delegationFactory.newInstance(implementation, NONE, data, 42);
        (bool ok,) = address(delegationFactory).call(abi.encodeWithSignature("parentDelegation()"));
        assertFalse(ok);
        vm.etch(address(initializer), "");
        vm.expectRevert("Invalid initializer");
        delegationFactory.createDelegation(delegation);
    }

    function _initialization(address controller) private view returns (bytes memory) {
        return abi.encodeWithSignature(
            "createProposal(address,address,bytes32,uint256,uint256,uint256,uint8,address)",
            token,
            delegation,
            keccak256("agenda"),
            10,
            vm.getBlockNumber(),
            5,
            SIMPLE,
            controller
        );
    }

    function testDeterministicProposalRequiresExplicitController() public {
        InstanceAbstract implementation = proposalFactory.base();
        InstanceAbstract initializer = proposalFactory.getInit(implementation);
        bytes memory implicitData = abi.encodeWithSignature(
            "createProposal(address,address,bytes32,uint256,uint256,uint256,uint8)",
            token,
            delegation,
            keccak256("agenda"),
            10,
            vm.getBlockNumber(),
            5,
            SIMPLE
        );
        vm.expectRevert("Explicit controller required");
        proposalFactory.newInstance(implementation, initializer, implicitData, 42);
        InstanceFactory generic = new InstanceFactory(implementation, initializer, NONE);
        vm.expectRevert("deploy failed");
        generic.newInstance(implementation, initializer, implicitData, 42);

        vm.prank(voter);
        ProposalBase ordinary = _openProposal();
        bytes memory data = _initialization(voter);
        ProposalBase deterministic =
            ProposalBase(address(proposalFactory.newInstance(implementation, initializer, data, 42)));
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
        InstanceAbstract implementation = delegationFactory.base();
        InstanceFactory generic = new InstanceFactory(implementation, NONE, NONE);
        Instance clone = generic.newInstance(implementation, NONE, "", 42);
        assertEq(address(clone.base()), address(implementation));
    }
}
