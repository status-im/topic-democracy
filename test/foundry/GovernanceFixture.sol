// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {MiniMeToken} from "../../contracts/token/MiniMeToken.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {DelegationFactory} from "../../contracts/democracy/delegation/DelegationFactory.sol";
import {Proposal} from "../../contracts/democracy/proposal/Proposal.sol";
import {ProposalBase} from "../../contracts/democracy/proposal/ProposalBase.sol";
import {ProposalFactory} from "../../contracts/democracy/proposal/ProposalFactory.sol";

abstract contract GovernanceFixture is Test {
    MiniMeToken internal token;
    DelegationFactory internal delegationFactory;
    ProposalFactory internal proposalFactory;
    Delegation internal delegation;

    address internal tokenController;
    address internal voter;
    address internal delegate;
    address internal defaultVoter;

    Proposal.Vote internal constant YES = Proposal.Vote.Approve;
    Proposal.Vote internal constant NO = Proposal.Vote.Reject;
    Proposal.Vote internal constant CONFLICT = Proposal.Vote.Conflict;
    Proposal.QuorumType internal constant SIMPLE = Proposal.QuorumType.Simple;

    function setUp() public virtual {
        vm.roll(100);
        tokenController = makeAddr("token controller");
        voter = makeAddr("voter");
        delegate = makeAddr("delegate");
        defaultVoter = makeAddr("default voter");

        address tokenFactory = deployCode("MiniMeToken.sol:MiniMeTokenFactory");
        token = MiniMeToken(
            payable(deployCode(
                    "MiniMeToken.sol:MiniMeToken",
                    abi.encode(tokenFactory, address(0), 0, "Topic Token", uint8(18), "TOP", true)
                ))
        );
        token.changeController(payable(tokenController));

        address delegationBase = deployCode("DelegationBase.sol:DelegationBase", abi.encode(address(0)));
        address delegationInit = deployCode("DelegationInit.sol:DelegationInit");
        delegationFactory = DelegationFactory(
            deployCode(
                "DelegationFactory.sol:DelegationFactory", abi.encode(delegationBase, delegationInit, address(0))
            )
        );
        delegation = delegationFactory.createDelegation(Delegation(address(0)), address(this), defaultVoter);

        address proposalBase = deployCode("ProposalBase.sol:ProposalBase");
        address proposalInit = deployCode("ProposalInit.sol:ProposalInit");
        proposalFactory = ProposalFactory(
            deployCode("ProposalFactory.sol:ProposalFactory", abi.encode(proposalBase, proposalInit, address(0)))
        );
    }

    function _mint(address recipient, uint256 amount) internal {
        vm.prank(tokenController);
        assertTrue(token.generateTokens(recipient, amount));
    }

    function _delegate(address from, address to) internal {
        vm.prank(from);
        delegation.delegate(to);
    }

    function _newProposal(Proposal.QuorumType quorum, uint256 start, uint256 tabulationDelay)
        internal
        returns (ProposalBase)
    {
        return ProposalBase(
            address(
                proposalFactory.createProposal(
                    token, delegation, keccak256("agenda"), tabulationDelay, start, 5, quorum
                )
            )
        );
    }

    function _openProposal() internal returns (ProposalBase) {
        return _newProposal(SIMPLE, vm.getBlockNumber(), 10);
    }

    function _vote(ProposalBase p, address who, Proposal.Vote choice) internal {
        vm.prank(who);
        p.voteDirect(choice);
    }

    function _tabulation(ProposalBase p) internal {
        vm.roll(p.voteBlockEnd() + 1);
    }

    function _finalize(ProposalBase p) internal {
        vm.roll(p.tabulationBlockEnd() + 1);
        p.finalize();
    }
}
