// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {MiniMeToken} from "../../contracts/token/MiniMeToken.sol";
import {IDelegation} from "../../contracts/democracy/delegation/IDelegation.sol";
import {DelegationFactory} from "../../contracts/democracy/delegation/DelegationFactory.sol";
import {IProposal} from "../../contracts/democracy/proposal/IProposal.sol";
import {Proposal} from "../../contracts/democracy/proposal/Proposal.sol";
import {ProposalFactory} from "../../contracts/democracy/proposal/ProposalFactory.sol";

abstract contract GovernanceFixture is Test {
    MiniMeToken internal token;
    DelegationFactory internal delegationFactory;
    ProposalFactory internal proposalFactory;
    IDelegation internal delegation;

    address internal tokenController;
    address internal voter;
    address internal delegate;
    address internal defaultVoter;

    IProposal.Vote internal constant YES = IProposal.Vote.Approve;
    IProposal.Vote internal constant NO = IProposal.Vote.Reject;
    IProposal.Vote internal constant CONFLICT = IProposal.Vote.Conflict;
    IProposal.QuorumType internal constant SIMPLE = IProposal.QuorumType.Simple;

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

        address delegationImplementation = deployCode("Delegation.sol:Delegation");
        delegationFactory = DelegationFactory(
            deployCode(
                "DelegationFactory.sol:DelegationFactory", abi.encode(delegationImplementation)
            )
        );
        delegation = delegationFactory.createDelegation(IDelegation(address(0)), address(this), defaultVoter);

        address proposalImplementation = deployCode("Proposal.sol:Proposal");
        proposalFactory = ProposalFactory(
            deployCode("ProposalFactory.sol:ProposalFactory", abi.encode(proposalImplementation))
        );
    }

    function _one(address holder) internal pure returns (address[] memory holders) {
        holders = new address[](1);
        holders[0] = holder;
    }

    function _mint(address recipient, uint256 amount) internal {
        vm.prank(tokenController);
        assertTrue(token.generateTokens(recipient, amount));
    }

    function _delegate(address from, address to) internal {
        vm.prank(from);
        delegation.delegate(to);
    }

    function _newProposal(IProposal.QuorumType quorum, uint256 start, uint256 tabulationDelay)
        internal
        returns (Proposal)
    {
        return proposalFactory.createProposal(token, delegation, keccak256("agenda"), tabulationDelay, start, 5, quorum);
    }

    function _openProposal() internal returns (Proposal) {
        return _newProposal(SIMPLE, vm.getBlockNumber(), 10);
    }

    function _vote(Proposal p, address who, IProposal.Vote choice) internal {
        vm.prank(who);
        p.voteDirect(choice);
    }

    function _tabulation(Proposal p) internal {
        vm.roll(p.voteBlockEnd() + 1);
    }

    function _finalize(Proposal p) internal {
        vm.roll(p.tabulationBlockEnd() + 1);
        p.finalize();
    }
}
