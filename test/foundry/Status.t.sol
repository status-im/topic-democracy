// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {MiniMeToken, MiniMeTokenFactory} from "../../contracts/token/MiniMeToken.sol";
import {TestToken} from "../../contracts/token/TestToken.sol";
import {SNTController} from "../../contracts/status/SNTController.sol";
import {TestStatusNetwork} from "../../contracts/status/TestStatusNetwork.sol";

contract StatusTest is Test {
    MiniMeToken private token;
    TestStatusNetwork private network;
    address payable private owner = payable(makeAddr("owner"));
    address private holder = makeAddr("holder");

    function setUp() public {
        MiniMeTokenFactory factory = new MiniMeTokenFactory();
        token = factory.createCloneToken(address(0), 0, "Status Test Token", 18, "STT", true);
        network = new TestStatusNetwork(owner, token);
        token.changeController(payable(address(network)));
    }

    function testOpenMintIncreasesSupplyAndCreditsCaller() public {
        vm.prank(owner);
        network.setOpen(true);
        vm.prank(holder);
        network.mint(100);
        assertEq(token.totalSupply(), 100);
        assertEq(token.balanceOf(holder), 100);
    }

    function testOwnershipTransferCanBeCancelledAndAcceptedOnce() public {
        vm.startPrank(owner);
        network.changeOwner(payable(holder));
        network.changeOwner(payable(address(0)));
        vm.stopPrank();
        vm.prank(holder);
        network.acceptOwnership();
        assertEq(network.owner(), owner);
        assertEq(network.newOwner(), address(0));

        vm.prank(owner);
        network.changeOwner(payable(holder));
        vm.prank(holder);
        network.acceptOwnership();
        assertEq(network.owner(), holder);
        assertEq(network.newOwner(), address(0));
    }

    function testOwnerCanBurnMintedSupply() public {
        vm.startPrank(owner);
        network.generateTokens(holder, 100);
        network.destroyTokens(holder, 100);
        vm.stopPrank();
        assertEq(token.balanceOf(holder), 0);
        assertEq(token.totalSupply(), 0);
    }

    function testMintClosedForPublicByDefault() public {
        vm.prank(holder);
        vm.expectRevert("Test Mint Disabled");
        network.mint(100);
        assertEq(token.totalSupply(), 0);
    }

    function testEmptyCallMintsOnlyWhenNoEtherIsSentByTheHolder() public {
        vm.prank(owner);
        network.setOpen(true);
        vm.deal(holder, 1 ether);
        vm.startPrank(holder);
        (bool minted,) = address(network).call("");
        (bool received,) = address(network).call{value: 1 ether}("");
        vm.stopPrank();
        assertTrue(minted);
        assertFalse(received);
        assertEq(token.balanceOf(holder), 1000 ether);
        assertEq(address(network).balance, 0);
    }

    function testOwnerRecoversEtherFromControlledToken() public {
        vm.deal(address(token), 2 ether);
        vm.deal(address(network), 1 ether);
        uint256 balanceBefore = owner.balance;
        vm.expectEmit(address(token));
        emit MiniMeToken.ClaimedTokens(address(0), address(network), 2 ether);
        vm.expectEmit(address(network));
        emit SNTController.ClaimedTokens(address(0), owner, 3 ether);
        vm.prank(owner);
        network.claimTokens(address(0));
        assertEq(address(token).balance, 0);
        assertEq(address(network).balance, 0);
        assertEq(owner.balance, balanceBefore + 3 ether);
    }

    function testOwnerRecoversTokensFromBothContracts() public {
        TestToken other = new TestToken();
        other.mint(11);
        assertTrue(other.transfer(address(token), 7));
        assertTrue(other.transfer(address(network), 4));

        vm.expectEmit(address(token));
        emit MiniMeToken.ClaimedTokens(address(other), address(network), 7);
        vm.expectEmit(address(network));
        emit SNTController.ClaimedTokens(address(other), owner, 11);
        vm.prank(owner);
        network.claimTokens(address(other));
        assertEq(other.balanceOf(address(token)), 0);
        assertEq(other.balanceOf(address(network)), 0);
        assertEq(other.balanceOf(owner), 11);
    }
}
