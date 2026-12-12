// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture, Proposal} from "./Democracy.t.sol";
import {ERC20Token} from "../../contracts/token/ERC20Token.sol";
import {MiniMeToken} from "../../contracts/token/MiniMeToken.sol";
import {StakeEscrow} from "../../contracts/democracy/StakeEscrow.sol";
import {ProposalBond} from "../../contracts/democracy/ProposalBond.sol";
import {
    DemocracyFactory,
    DemocracyCore,
    SpawnedDemocracy,
    DelegationChoice,
    SpawnPolicy,
    ProposalFactory
} from "../../contracts/democracy/DemocracyFactory.sol";

contract NoReturnBondToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public fee;

    constructor(address holder, address spender) {
        balanceOf[holder] = 100;
        allowance[holder][spender] = 100;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "Clear existing allowance first");
        allowance[msg.sender][spender] = amount;
    }

    function setFee(uint256 amount) external {
        fee = amount;
    }

    function transfer(address to, uint256 value) external {
        _transfer(msg.sender, to, value);
    }

    function transferFrom(address from, address to, uint256 value) external {
        allowance[from][msg.sender] -= value;
        _transfer(from, to, value);
    }

    function _transfer(address from, address to, uint256 value) private {
        balanceOf[from] -= value;
        balanceOf[to] += value - fee;
    }
}

contract SeparateBondTest is DemocracyFixture {
    NoReturnBondToken private bond;

    function setUp() public override {
        super.setUp();
        bond = new NoReturnBondToken(voter, address(democracy));
        vm.prank(address(democracy));
        democracy.setBondAsset(ERC20Token(address(bond)));
    }

    function testSeparateBondPreservesVotingWeightAndRefundsAfterBothAssetsRotate() public {
        (Proposal approval, Proposal veto) = _propose(0, delegate, "");
        (ERC20Token lockedAsset, uint256 owed) = democracy.proposalBond(address(approval));
        assertEq(address(lockedAsset), address(bond));
        assertEq(owed, STAKE);
        assertEq(bond.balanceOf(address(democracy.stakeEscrow())), STAKE);
        _decide(approval, veto, false);
        assertEq(approval.results(uint8(YES)), 100);

        MiniMeToken nativeWeight = MiniMeToken(payable(deployCode("NativeETHWeight.sol:NativeETHWeight")));
        vm.startPrank(address(democracy));
        democracy.setToken(nativeWeight);
        democracy.setBondAsset(ERC20Token(address(token)));
        vm.stopPrank();
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(bond.balanceOf(voter), 100);
        assertEq(token.balanceOf(voter), 100);
    }

    function testInexactPaymentAndRefundRollBackAndRefundCanRetry() public {
        bond.setFee(1);
        uint256 start = block.number + START_DELAY;
        vm.prank(voter);
        vm.expectRevert(ProposalBond.InexactTransfer.selector);
        democracy.newProposal(0, delegate, "", start);
        assertEq(bond.balanceOf(voter), 100);
        assertEq(bond.allowance(voter, address(democracy)), 100);
        bond.setFee(0);
        (Proposal approval, Proposal veto) = _propose(0, delegate, "");
        _decide(approval, veto, false);
        bond.setFee(1);
        vm.expectRevert(ProposalBond.InexactTransfer.selector);
        democracy.executeProposal(approval);
        assertEq(bond.balanceOf(address(democracy.stakeEscrow())), STAKE);
        bond.setFee(0);
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(bond.balanceOf(voter), 100);
    }

    function testGuardedProposalRejectsAssetChangeBeforeCollecting() public {
        vm.prank(voter);
        vm.expectRevert("Bond asset changed");
        democracy.newProposalWithBond(
            0, delegate, "", block.number + START_DELAY, keccak256("manifest"), ERC20Token(address(token))
        );
        assertEq(bond.balanceOf(voter), 100);
    }

    function testSpawnChoosesIndependentFactoryAndNativeWeightWithErc20Bond() public {
        DemocracyFactory factory = DemocracyFactory(
            deployCode("DemocracyFactory.sol:DemocracyFactory", abi.encode(delegationFactory, proposalFactory))
        );
        MiniMeToken nativeWeight = MiniMeToken(payable(deployCode("NativeETHWeight.sol:NativeETHWeight")));
        ProposalFactory alternate = ProposalFactory(
            deployCode("ProposalFactory.sol:ProposalFactory", abi.encode(deployCode("Proposal.sol:Proposal")))
        );
        DelegationChoice memory choice = DelegationChoice(delegation, false, address(0));
        SpawnedDemocracy child = factory.spawnWithPolicy(
            DemocracyCore(address(0)),
            0,
            nativeWeight,
            choice,
            choice,
            5,
            SIMPLE,
            [uint256(3), 8, 12],
            keccak256("manifest"),
            SpawnPolicy(ERC20Token(address(token)), alternate, new address[](0))
        );
        assertEq(address(child.topicInfo(0).proposalFactory), address(alternate));
        assertEq(address(child.token()), address(nativeWeight));
        assertEq(address(child.bondAsset()), address(token));
        vm.startPrank(voter);
        token.approve(address(child), 5);
        child.newProposalWithBond(0, delegate, "", block.number + 3, keccak256("manifest"), ERC20Token(address(token)));
        vm.stopPrank();
        assertEq(token.balanceOf(address(child)), 0);
        assertEq(token.balanceOf(address(child.stakeEscrow())), 5);
        SpawnedDemocracy sibling = factory.spawn(
            DemocracyCore(address(0)), 0, token, choice, choice, 0, SIMPLE, [uint256(3), 8, 12], keccak256("sibling")
        );
        assertNotEq(address(child.stakeEscrow()), address(sibling.stakeEscrow()));
        assertFalse(child.isTopicAllowed(0, address(child.stakeEscrow()), ""));
        ERC20Token asset = ERC20Token(address(token));
        StakeEscrow escrow = child.stakeEscrow();
        vm.prank(address(sibling));
        vm.expectRevert("Unauthorized");
        escrow.release(asset, voter, 5);
    }
}
