// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {DelegationFactory} from "../../contracts/democracy/delegation/DelegationFactory.sol";
import {IDelegation} from "../../contracts/democracy/delegation/IDelegation.sol";

contract DelegationHistoryTest is Test {
    function testLastChoiceWithinBlockAndHistoricalReset() public {
        DelegationFactory factory = new DelegationFactory(new Delegation());
        Delegation parent = factory.createDelegation(IDelegation(address(0)));
        Delegation child = factory.createDelegation(parent);
        address alice = makeAddr("alice");
        address bob = makeAddr("bob");
        address carol = makeAddr("carol");

        vm.roll(100);
        parent.delegate(alice);
        vm.roll(101);
        child.delegate(alice);
        child.delegate(bob);
        assertEq(child.delegatedTo(address(this)), bob);
        vm.roll(103);
        child.delegate(carol);
        child.delegate(address(0));
        assertEq(child.delegatedTo(address(this)), alice);
        vm.roll(104);
        parent.delegate(carol);
        vm.roll(106);
        child.delegate(bob);

        assertEq(child.delegatedToAt(address(this), 99), address(0));
        assertEq(child.delegatedToAt(address(this), 100), alice);
        assertEq(child.delegatedToAt(address(this), 101), bob);
        assertEq(child.delegatedToAt(address(this), 102), bob);
        assertEq(child.delegatedToAt(address(this), 103), alice);
        assertEq(child.delegatedToAt(address(this), 105), carol);
        assertEq(child.delegatedTo(address(this)), bob);
    }
}
