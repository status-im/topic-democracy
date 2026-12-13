// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {IDelegation, IDefaultChain, IDelegationLevels} from "../../contracts/democracy/delegation/IDelegation.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {DelegationFactory} from "../../contracts/democracy/delegation/DelegationFactory.sol";
import {GovernanceProxy} from "../../contracts/deploy/GovernanceInstance.sol";
import {ERC1167} from "../../contracts/deploy/ERC1167.sol";
import {GovernanceInstanceFactory} from "../../contracts/deploy/GovernanceInstanceFactory.sol";

contract ExpensiveLegacyTopic {
    IDelegation private immutable parent;

    constructor(IDelegation ancestor) {
        parent = ancestor;
    }

    function _spendProbeBudget() private view {
        uint256 start = gasleft();
        while (start - gasleft() < 31_000) {}
    }

    function parentDelegation() external view returns (IDelegation) {
        _spendProbeBudget();
        return parent;
    }

    function delegations(address, uint256 index) external view returns (uint96, address) {
        if (index == 0) return (1, address(0));
        _spendProbeBudget();
        revert();
    }

    function delegatedToAt(address who, uint256 atBlock) external view returns (address) {
        return parent.delegatedToAt(who, atBlock);
    }
}

contract DelegationTest is Test {
    Delegation private implementation;
    DelegationFactory private factory;
    Delegation private root;
    address private alice = makeAddr("alice");
    address private bob = makeAddr("bob");
    address private carol = makeAddr("carol");
    address private dana = makeAddr("dana");

    function setUp() public {
        vm.roll(100);
        implementation = new Delegation();
        factory = new DelegationFactory(implementation);
        root = factory.createDelegation(IDelegation(address(0)));
    }

    function childOf(IDelegation parent, address defaultDelegate) private returns (Delegation) {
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
        emit GovernanceInstanceFactory.InstanceCreated(Delegation(predicted));
        Delegation child = childOf(root, bob);
        assertEq(address(child), predicted);
        assertEq(address(child.parentDelegation()), address(root));
        assertEq(child.controller(), address(this));
        assertEq(child.delegatedTo(address(0)), bob);
        assertEq(child.delegatedTo(alice), address(0));
    }

    function setAndCheckDelegate(IDelegation child, address from, address to) private {
        vm.expectEmit(address(child));
        emit IDelegation.Delegate(from, to);
        vm.prank(from);
        child.delegate(to);
        assertEq(child.delegatedTo(from), to);
    }

    function testDirectDelegationsEmitEachLinkInOrder() public {
        Delegation child = childOf(root, dana);
        setAndCheckDelegate(child, alice, bob);
        setAndCheckDelegate(child, bob, carol);
        setAndCheckDelegate(child, carol, dana);
    }

    function testGrandchildInheritsThenOverridesParentDelegation() public {
        Delegation child = childOf(root, bob);
        Delegation grandchild = childOf(child, carol);
        assertEq(address(grandchild.parentDelegation()), address(child));
        setAndCheckDelegate(child, alice, bob);
        assertEq(grandchild.delegatedTo(alice), bob);
        setAndCheckDelegate(grandchild, alice, dana);
        assertEq(child.delegatedTo(alice), bob);
    }

    function testDefaultDelegateCanAlsoDelegate() public {
        Delegation child = childOf(root, alice);
        Delegation grandchild = childOf(child, bob);
        setAndCheckDelegate(child, alice, carol);
        assertEq(child.delegatedTo(address(0)), alice);
        assertEq(grandchild.delegatedTo(address(0)), alice);
        assertEq(grandchild.delegatedTo(alice), carol);
        setAndCheckDelegate(grandchild, alice, alice);
        assertEq(grandchild.delegatedToAfterReset(alice), carol);
        vm.prank(alice);
        child.delegate(address(0));
        assertEq(grandchild.delegatedToAfterReset(alice), bob);
        vm.prank(alice);
        grandchild.delegate(address(0));
        assertEq(grandchild.delegatedTo(alice), bob);
    }

    function testEmptyAndRepeatedDefaultsDoNotHideLaterDelegates() public {
        Delegation first = childOf(root, alice);
        Delegation second = childOf(childOf(first, address(0)), bob);
        Delegation leaf = childOf(childOf(childOf(second, bob), alice), carol);
        assertEq(leaf.delegatedTo(dana), address(0));
        assertEq(leaf.delegatedTo(address(0)), alice);
        assertEq(leaf.delegatedTo(alice), bob);
        assertEq(leaf.delegatedTo(bob), carol);
        assertEq(leaf.delegatedTo(carol), address(0));
        assertEq(second.delegatedTo(bob), address(0));
        assertEq(first.delegatedTo(alice), address(0));
    }

    function testDefaultTailSurvivesHashCollisionsAcrossSlotZero() public {
        // Two native topics give nine usable slots. All three names hash to the last one.
        address first = address(1011);
        address second = address(1015);
        address outsider = address(1030);
        Delegation child = childOf(childOf(IDelegation(address(0)), first), second);
        assertEq(child.defaultTailAt(first, 100), second);
        assertEq(child.defaultTailAt(outsider, 100), outsider);
    }

    function testExpensiveParentProbeStopsDiscoveryButPreservesForwardedReads() public {
        Delegation parent = childOf(childOf(root, alice), bob);
        ExpensiveLegacyTopic legacy = new ExpensiveLegacyTopic(parent);
        assertEq(address(legacy.parentDelegation()), address(parent));
        (bool ok,) = address(legacy).staticcall{gas: 30_000}(abi.encodeCall(legacy.parentDelegation, ()));
        assertFalse(ok);

        Delegation child = childOf(IDelegation(address(legacy)), carol);
        assertEq(child.parentLevels(), 0);
        // The second checkpoint probe also runs out of gas. Treating it as the end
        // of the array would use the local zero and skip the forwarded default.
        assertEq(child.delegatedTo(address(0)), alice);
        assertEq(child.delegatedTo(alice), bob);
        assertFalse(child.isDefaultAt(bob, 100));
    }

    function testParentWithOnlyIDelegationExposesOneDefault() public {
        Delegation parent = childOf(root, alice);
        setAndCheckDelegate(parent, carol, dana);
        vm.mockCallRevert(address(parent), abi.encodeWithSelector(Delegation.supportsInterface.selector), "");
        vm.mockCallRevert(address(parent), abi.encodeWithSelector(IDefaultChain.delegationStepAt.selector), "");
        vm.mockCallRevert(address(parent), abi.encodeWithSelector(IDefaultChain.isDefaultAt.selector), "");
        Delegation child = childOf(parent, bob);
        assertEq(child.delegatedTo(carol), dana);
        assertEq(child.delegatedTo(dana), address(0));
        assertEq(child.delegatedTo(address(0)), alice);
        assertEq(child.delegatedTo(alice), bob);
        assertEq(child.delegatedTo(bob), address(0));
    }

    function testPermissiveFallbackCannotAdvertiseChainSupport() public {
        Delegation parent = childOf(IDelegation(address(0)), alice);
        vm.mockCall(address(parent), abi.encodeWithSelector(Delegation.supportsInterface.selector), abi.encode(true));
        // Returning the same word for every selector must not invent a parent at address(1).
        vm.mockCall(address(parent), abi.encodeWithSignature("parentDelegation()"), abi.encode(true));
        vm.mockCall(address(parent), abi.encodeWithSelector(0xffffffff), abi.encode(true));
        vm.mockCallRevert(address(parent), abi.encodeWithSelector(IDefaultChain.delegationStepAt.selector), "");
        vm.mockCallRevert(address(parent), abi.encodeWithSelector(IDelegationLevels.localChoicesAt.selector), "");
        Delegation child = childOf(parent, bob);
        assertEq(child.parentLevels(), 0);
        assertEq(child.delegatedTo(address(0)), alice);
        assertEq(child.delegatedTo(alice), bob);
    }

    function testResetPreviewForZeroMatchesClearingTheLocalDefault() public {
        Delegation first = childOf(IDelegation(address(0)), alice);
        Delegation second = childOf(first, bob);
        assertTrue(first.supportsInterface(Delegation.delegatedToAfterReset.selector));
        address preview = second.delegatedToAfterReset(address(0));
        second.setDefaultDelegate(address(0));
        assertEq(preview, second.delegatedTo(address(0)));
        assertEq(preview, alice);
        preview = first.delegatedToAfterReset(address(0));
        first.setDefaultDelegate(address(0));
        assertEq(preview, first.delegatedTo(address(0)));
        assertEq(preview, address(0));
    }

    function testHistoricalReadFailureCannotSilentlyDropAncestorDefaults() public {
        Delegation parent = childOf(root, alice);
        Delegation child = childOf(parent, bob);
        vm.mockCallRevert(
            address(parent), abi.encodeCall(IDelegationLevels.localChoicesAt, (alice, 100)), "unavailable"
        );
        vm.expectRevert(bytes("unavailable"));
        child.delegatedToAt(alice, 100);
    }

    function testSnapshotsUseParentOrZeroBeforeFirstLocalCheckpoint() public {
        Delegation child = childOf(root, dana);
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
        Delegation child = childOf(root, dana);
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

    function testChildCannotPinCapabilitiesBeforeDeterministicParentDeployment() public {
        Delegation first = childOf(root, alice);
        bytes memory init = abi.encodeCall(Delegation.initialize, (first, payable(address(this)), bob));
        address predicted = factory.predictInstanceAddress(implementation, init, 42);
        vm.expectRevert(abi.encodeWithSelector(ERC1167.MissingCode.selector, predicted));
        childOf(IDelegation(predicted), carol);
        assertEq(factory.newInstance(implementation, init, 42), predicted);
        Delegation leaf = childOf(IDelegation(predicted), carol);
        assertEq(leaf.delegatedTo(alice), bob);
        assertEq(leaf.delegatedTo(bob), carol);
    }

    function testDeterministicProxyUsesCurrentCreationCodeAndForwardsCalls() public {
        uint256 salt = 42;
        bytes memory data = abi.encodeCall(Delegation.initialize, (root, payable(address(this)), bob));
        bytes32 codeHash =
            keccak256(abi.encodePacked(type(GovernanceProxy).creationCode, abi.encode(implementation, data)));
        address predicted = vm.computeCreate2Address(bytes32(salt), codeHash, address(factory));
        assertEq(factory.predictInstanceAddress(implementation, data, salt), predicted);
        Delegation child = Delegation(address(factory.newInstance(implementation, data, salt)));
        assertEq(address(child), predicted);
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
