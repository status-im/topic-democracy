// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {MiniMeToken, MiniMeTokenFactory} from "../../contracts/token/MiniMeToken.sol";
import {ERC20Token} from "../../contracts/token/ERC20Token.sol";
import {ERC20Receiver} from "../../contracts/token/ERC20Receiver.sol";
import {TestToken} from "../../contracts/token/TestToken.sol";

contract TokenTest is Test {
    MiniMeToken private token;
    ERC20Receiver private receiver;
    address private issuer = makeAddr("issuer");
    address private holder = makeAddr("holder");
    address private recipient = makeAddr("recipient");
    address private spender = makeAddr("spender");

    function setUp() public {
        vm.roll(100);
        MiniMeTokenFactory factory = new MiniMeTokenFactory();
        vm.prank(issuer);
        token = new MiniMeToken(address(factory), address(0), 0, "Test MiniMe", 18, "TST", true);
        receiver = new ERC20Receiver();
    }

    function mint(address to, uint256 amount) private {
        vm.prank(issuer);
        assertTrue(token.generateTokens(to, amount));
    }

    function approve(address to, uint256 amount) private {
        vm.prank(holder);
        assertTrue(token.approve(to, amount));
    }

    function testMintBalancesAndSupply() public {
        mint(holder, 10);
        mint(recipient, 3);
        assertEq(token.balanceOf(holder), 10);
        assertEq(token.balanceOf(recipient), 3);
        assertEq(token.totalSupply(), 13);
        assertEq(token.totalSupplyAt(99), 0);
        assertEq(token.totalSupplyAt(100), 13);
    }

    function testTransferPreservesSupplyAndEarlierBalances() public {
        mint(holder, 10);
        vm.roll(101);
        vm.prank(holder);
        assertTrue(token.transfer(recipient, 1));
        assertEq(token.totalSupply(), 10);
        assertEq(token.balanceOf(holder), 9);
        assertEq(token.balanceOf(recipient), 1);
        assertEq(token.balanceOfAt(holder, 100), 10);
        assertEq(token.balanceOfAt(recipient, 100), 0);
    }

    function testBurnReducesBalanceAndSupply() public {
        mint(holder, 10);
        vm.roll(101);
        vm.prank(issuer);
        assertTrue(token.destroyTokens(holder, 3));
        assertEq(token.balanceOf(holder), 7);
        assertEq(token.totalSupply(), 7);
        assertEq(token.totalSupplyAt(100), 10);
    }

    function cloneAtCurrentBlock() private returns (MiniMeToken clone) {
        mint(holder, 6);
        mint(spender, 1);
        vm.roll(101);
        vm.prank(issuer);
        clone = MiniMeToken(payable(token.createCloneToken("Clone", 18, "CLN", 0, true)));
    }

    function testCloneInheritsParentAtSnapshot() public {
        MiniMeToken clone = cloneAtCurrentBlock();
        assertEq(address(clone.parentToken()), address(token));
        assertEq(clone.controller(), issuer);
        assertEq(clone.parentSnapShotBlock(), 101);
        vm.roll(102);
        mint(holder, 3);
        assertEq(clone.balanceOfAt(holder, 100), 6);
        assertEq(clone.balanceOf(holder), 6);
        assertEq(clone.totalSupplyAt(100), 7);
        assertEq(clone.totalSupply(), 7);
    }

    function testCloneTransfersChangeOnlyChildBalances() public {
        MiniMeToken clone = cloneAtCurrentBlock();
        vm.roll(102);
        vm.prank(holder);
        assertTrue(clone.transfer(recipient, 4));
        assertEq(clone.balanceOf(holder), 2);
        assertEq(clone.balanceOf(recipient), 4);
        assertEq(clone.balanceOfAt(holder, 101), 6);
        assertEq(clone.balanceOfAt(recipient, 101), 0);
        assertEq(token.balanceOf(holder), 6);
        assertEq(token.balanceOf(recipient), 0);
        assertEq(clone.totalSupplyAt(101), 7);
        assertEq(clone.totalSupply(), 7);
    }

    function testCloneMintChangesOnlyChildSupply() public {
        MiniMeToken clone = cloneAtCurrentBlock();
        vm.roll(102);
        vm.prank(issuer);
        assertTrue(clone.generateTokens(holder, 10));
        assertEq(clone.balanceOf(holder), 16);
        assertEq(clone.totalSupply(), 17);
        assertEq(clone.totalSupplyAt(101), 7);
        assertEq(token.totalSupply(), 7);
    }

    function testCloneSupplyWaitsForParentSnapshot() public {
        MiniMeToken clone = cloneAtCurrentBlock();
        _checkSnapshotOpen(clone);
        vm.prank(holder);
        assertTrue(token.transfer(recipient, 4));
        vm.roll(102);
        vm.startPrank(issuer);
        assertTrue(clone.generateTokens(holder, 3));
        assertTrue(clone.destroyTokens(holder, 1));
        vm.stopPrank();
        assertEq(clone.balanceOfAt(holder, 101), 2);
        assertEq(clone.totalSupplyAt(101), 7);
        assertEq(clone.balanceOf(holder), 4);
        assertEq(clone.totalSupply(), 9);
        assertEq(clone.balanceOf(holder) + clone.balanceOf(recipient) + clone.balanceOf(spender), clone.totalSupply());
    }

    function testFutureSnapshotAlsoBlocksSupplyChanges() public {
        mint(holder, 6);
        vm.prank(issuer);
        MiniMeToken clone = MiniMeToken(payable(token.createCloneToken("Clone", 18, "CLN", 105, true)));
        _checkSnapshotOpen(clone);
        vm.roll(105);
        _checkSnapshotOpen(clone);
        vm.roll(106);
        vm.prank(issuer);
        assertTrue(clone.destroyTokens(holder, 1));
        assertEq(clone.balanceOf(holder), clone.totalSupply());
    }

    function _checkSnapshotOpen(MiniMeToken clone) private {
        vm.startPrank(issuer);
        vm.expectRevert("Invalid block.number");
        clone.generateTokens(holder, 1);
        vm.expectRevert("Invalid block.number");
        clone.destroyTokens(holder, 1);
        vm.stopPrank();
    }

    function testTransferFromKeepsAllowanceWhenBalanceIsInsufficient() public {
        mint(holder, 10);
        approve(spender, 11);
        vm.prank(spender);
        assertFalse(token.transferFrom(holder, recipient, 11));
        assertEq(token.allowance(holder, spender), 11);
        assertEq(token.balanceOf(holder), 10);
        assertEq(token.balanceOf(recipient), 0);
        mint(holder, 1);
        vm.prank(spender);
        assertTrue(token.transferFrom(holder, recipient, 11));
        assertEq(token.allowance(holder, spender), 0);
    }

    function testBothDepositsRevertOnFailedTransferAndCanRetry() public {
        mint(holder, 10);
        approve(address(receiver), 11);
        ERC20Token erc20 = ERC20Token(address(token));
        vm.startPrank(holder);
        vm.expectRevert("Deposit failed");
        receiver.depositToken(erc20, 11);
        vm.expectRevert("Deposit failed");
        receiver.depositToken(erc20);
        vm.stopPrank();
        assertEq(receiver.tokenBalanceOf(erc20, holder), 0);
        assertEq(token.balanceOf(address(receiver)), 0);
        assertEq(token.allowance(holder, address(receiver)), 11);
        mint(holder, 1);
        vm.prank(holder);
        receiver.depositToken(erc20);
        assertEq(receiver.tokenBalanceOf(erc20, holder), 11);
        assertEq(token.balanceOf(address(receiver)), 11);
    }

    function testApproveAndUnsetAllowance() public {
        approve(spender, 10);
        assertEq(token.allowance(holder, spender), 10);
        approve(spender, 0);
        assertEq(token.allowance(holder, spender), 0);
    }

    function testTransferFromConsumesAllowanceEvenForSelfTransfer() public {
        mint(holder, 4);
        approve(spender, 3);
        vm.startPrank(spender);
        assertTrue(token.transferFrom(holder, holder, 1));
        assertEq(token.balanceOf(holder), 4);
        assertEq(token.allowance(holder, spender), 2);
        assertTrue(token.transferFrom(holder, recipient, 2));
        vm.stopPrank();
        assertEq(token.balanceOf(holder), 2);
        assertEq(token.balanceOf(recipient), 2);
        assertEq(token.allowance(holder, spender), 0);
    }

    function testReceiverDepositsAndWithdrawsApprovedTokens() public {
        mint(holder, 10);
        approve(address(receiver), 10);
        ERC20Token erc20 = ERC20Token(address(token));
        vm.startPrank(holder);
        receiver.depositToken(erc20, 10);
        assertEq(receiver.tokenBalanceOf(erc20, holder), 10);
        assertEq(token.balanceOf(address(receiver)), 10);
        receiver.withdrawToken(erc20, 10);
        vm.stopPrank();
        assertEq(receiver.tokenBalanceOf(erc20, holder), 0);
        assertEq(token.balanceOf(address(receiver)), 0);
        assertEq(token.balanceOf(holder), 10);
    }

    function testOnlyCurrentControllerCanHandOffControlAndRestoreIt() public {
        assertEq(token.controller(), issuer);
        vm.prank(issuer);
        token.changeController(payable(recipient));
        assertEq(token.controller(), recipient);
        vm.prank(issuer);
        vm.expectRevert("Unauthorized");
        token.changeController(payable(issuer));
        vm.prank(recipient);
        token.changeController(payable(issuer));
        assertEq(token.controller(), issuer);
    }

    function testCheckpointAcceptsMaxValueAndRejectsNarrowingOverflow() public {
        mint(holder, type(uint128).max);
        vm.prank(issuer);
        vm.expectRevert("Checkpoint value overflow");
        token.generateTokens(recipient, 1);
        assertEq(token.totalSupply(), type(uint128).max);
        assertEq(token.balanceOf(holder), type(uint128).max);
        assertEq(token.balanceOf(recipient), 0);
    }

    function testCheckpointRejectsUnrepresentableBlock() public {
        vm.roll(uint256(type(uint128).max) + 1);
        vm.prank(issuer);
        vm.expectRevert("Checkpoint block overflow");
        token.generateTokens(holder, 1);
        assertEq(token.totalSupply(), 0);
    }

    function testRecoversUnrelatedTokensForController() public {
        TestToken other = new TestToken();
        other.mint(11);
        assertTrue(other.transfer(address(token), 11));
        vm.prank(issuer);
        token.claimTokens(address(other));
        assertEq(other.balanceOf(issuer), 11);
        assertEq(other.balanceOf(address(token)), 0);
    }

    function testRecoveryRejectsFailedTransfer() public {
        TestToken other = new TestToken();
        other.mint(5);
        assertTrue(other.transfer(address(token), 5));
        vm.mockCall(address(other), abi.encodeCall(other.transfer, (issuer, 5)), abi.encode(false));
        vm.prank(issuer);
        vm.expectRevert("Token recovery failed");
        token.claimTokens(address(other));
        assertEq(other.balanceOf(address(token)), 5);
        assertEq(other.balanceOf(issuer), 0);
    }
}
