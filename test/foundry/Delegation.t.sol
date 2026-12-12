// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {DelegationAbstract} from "../../contracts/democracy/delegation/DelegationAbstract.sol";
import {DelegationBase} from "../../contracts/democracy/delegation/DelegationBase.sol";
import {DelegationFactory} from "../../contracts/democracy/delegation/DelegationFactory.sol";
import {DelegationInit} from "../../contracts/democracy/delegation/DelegationInit.sol";
import {Instance} from "../../contracts/deploy/Instance.sol";
import {InstanceFactory} from "../../contracts/deploy/InstanceFactory.sol";

contract DelegationTest is Test {
    DelegationBase private implementation;
    DelegationInit private initializer;
    DelegationFactory private factory;
    DelegationAbstract private root;
    address private alice = makeAddr("alice");
    address private bob = makeAddr("bob");
    address private carol = makeAddr("carol");
    address private dana = makeAddr("dana");

    function setUp() public {
        vm.roll(100);
        implementation = new DelegationBase(Delegation(address(0)));
        initializer = new DelegationInit();
        factory = new DelegationFactory(implementation, initializer, DelegationAbstract(address(0)));
        root = factory.createDelegation(Delegation(address(0)));
    }

    function childOf(Delegation parent, address defaultDelegate) private returns (DelegationAbstract) {
        return factory.createDelegation(parent, address(this), defaultDelegate);
    }

    function testRootStartsWithoutDelegates() public view {
        assertEq(address(root.base()), address(implementation));
        assertEq(address(root.parentDelegation()), address(0));
        assertEq(root.delegatedTo(alice), address(0));
        assertEq(root.delegatedTo(address(0)), address(0));
    }

    function testFactoryCreatesChildWithDefaultDelegate() public {
        address predicted = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        vm.expectEmit(address(factory));
        emit InstanceFactory.InstanceCreated(DelegationAbstract(predicted));
        DelegationAbstract child = childOf(root, bob);
        assertEq(address(child), predicted);
        assertEq(address(child.parentDelegation()), address(root));
        assertEq(child.controller(), address(this));
        assertEq(child.delegatedTo(address(0)), bob);
        assertEq(child.delegatedTo(alice), address(0));
    }

    function setAndCheckDelegate(Delegation child, address from, address to) private {
        vm.expectEmit(address(child));
        emit Delegation.Delegate(from, to);
        vm.prank(from);
        child.delegate(to);
        assertEq(child.delegatedTo(from), to);
    }

    function testDirectDelegationsEmitEachLinkInOrder() public {
        DelegationAbstract child = childOf(root, dana);
        setAndCheckDelegate(child, alice, bob);
        setAndCheckDelegate(child, bob, carol);
        setAndCheckDelegate(child, carol, dana);
    }

    function testGrandchildInheritsThenOverridesParentDelegation() public {
        DelegationAbstract child = childOf(root, bob);
        DelegationAbstract grandchild = childOf(child, carol);
        assertEq(address(grandchild.parentDelegation()), address(child));
        setAndCheckDelegate(child, alice, bob);
        assertEq(grandchild.delegatedTo(alice), bob);
        setAndCheckDelegate(grandchild, alice, dana);
        assertEq(child.delegatedTo(alice), bob);
    }

    function testDefaultDelegateCanAlsoDelegate() public {
        DelegationAbstract child = childOf(root, alice);
        DelegationAbstract grandchild = childOf(child, bob);
        setAndCheckDelegate(grandchild, alice, bob);
        assertEq(child.delegatedTo(address(0)), alice);
        assertEq(grandchild.delegatedTo(address(0)), bob);
    }

    function testSnapshotsUseParentOrZeroBeforeFirstLocalCheckpoint() public {
        DelegationAbstract child = childOf(root, dana);
        vm.roll(101);
        setAndCheckDelegate(root, alice, bob);
        vm.roll(102);
        setAndCheckDelegate(child, alice, carol);
        assertEq(root.delegatedToAt(alice, 100), address(0));
        assertEq(child.delegatedToAt(alice, 100), address(0));
        assertEq(child.delegatedToAt(alice, 101), bob);
        assertEq(child.delegatedToAt(alice, 102), carol);
        vm.roll(103);
        vm.prank(alice);
        child.delegate(address(0));
        assertEq(child.delegatedTo(alice), bob);
        vm.roll(104);
        setAndCheckDelegate(root, alice, dana);
        assertEq(child.delegatedToAt(alice, 102), carol);
        assertEq(child.delegatedToAt(alice, 103), bob);
        assertEq(child.delegatedTo(alice), dana);
    }

    function testSameBlockHistoryKeepsTheLastChoiceAfterLaterChanges() public {
        DelegationAbstract child = childOf(root, dana);
        setAndCheckDelegate(root, alice, bob);
        vm.roll(101);
        setAndCheckDelegate(child, alice, bob);
        setAndCheckDelegate(child, alice, carol);
        vm.roll(102);
        vm.prank(alice);
        child.delegate(address(0));
        vm.roll(103);
        setAndCheckDelegate(child, alice, dana);
        assertEq(child.delegatedToAt(alice, 100), bob);
        assertEq(child.delegatedToAt(alice, 101), carol);
        assertEq(child.delegatedToAt(alice, 102), bob);
        assertEq(child.delegatedToAt(alice, 103), dana);
    }

    function testDelegationRejectsUnrepresentableBlock() public {
        vm.roll(uint256(type(uint96).max) + 1);
        vm.prank(alice);
        vm.expectRevert("Checkpoint block overflow");
        root.delegate(bob);
        assertEq(root.delegatedTo(alice), address(0));
    }

    function testDeterministicProxyUsesCurrentCreationCodeAndForwardsCalls() public {
        uint256 salt = 42;
        bytes memory data =
            abi.encodeWithSignature("createDelegation(address,address,address)", address(root), address(this), bob);
        bytes32 codeHash =
            keccak256(abi.encodePacked(type(Instance).creationCode, abi.encode(implementation, initializer, data)));
        address predicted = vm.computeCreate2Address(bytes32(salt), codeHash, address(factory));
        Instance clone = factory.newInstance(implementation, initializer, data, salt);
        assertEq(address(clone), predicted);
        DelegationBase child = DelegationBase(address(clone));
        assertEq(child.delegatedTo(address(0)), bob);
        (bool readOk, bytes memory raw) = address(child).staticcall(abi.encodeCall(child.delegatedTo, (address(0))));
        assertTrue(readOk);
        assertEq(raw, abi.encode(bob));
        vm.prank(carol);
        (bool writeOk, bytes memory reason) = address(child).call(abi.encodeCall(child.setDefaultDelegate, (alice)));
        assertFalse(writeOk);
        assertEq(reason, abi.encodeWithSignature("Error(string)", "Unauthorized"));
        vm.prank(carol);
        vm.expectRevert("Unauthorized");
        child.setDefaultDelegate(alice);
        child.setDefaultDelegate(alice);
        assertEq(child.delegatedTo(address(0)), alice);
    }
}
