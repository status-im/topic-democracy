// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceInstanceFactory} from "../../deploy/GovernanceInstanceFactory.sol";
import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {IDelegation} from "../delegation/IDelegation.sol";
import {IProposal} from "./IProposal.sol";
import {Proposal} from "./Proposal.sol";
import {QuorumExceptions} from "../QuorumExceptions.sol";

/// @notice Both creation methods assign the caller as controller.
interface ProposalCreator {
    function createProposalWithExceptions(
        MiniMeToken token,
        IDelegation delegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        IProposal.QuorumType quorum,
        QuorumExceptions exceptions
    ) external returns (Proposal);

    function createProposal(
        MiniMeToken token,
        IDelegation delegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        IProposal.QuorumType quorum
    ) external returns (Proposal);
}

/// @notice Creates fixed-target proposal clones using the selected voting implementation.
contract ProposalFactory is GovernanceInstanceFactory, ProposalCreator {
    constructor(Proposal implementation) GovernanceInstanceFactory(implementation) {}

    function supportsInterface(bytes4 interfaceId) public pure override returns (bool) {
        // Older democracies probe the original one-method ProposalCreator ID, equal to createProposal's selector.
        return interfaceId == type(ProposalCreator).interfaceId || interfaceId == ProposalCreator.createProposal.selector
            || super.supportsInterface(interfaceId);
    }

    function _validateSelector(bytes4 selector) internal pure override {
        require(selector == Proposal.initialize.selector || selector == Proposal.initializeWithExceptions.selector,
            "Explicit controller required");
    }

    function createProposalWithExceptions(
        MiniMeToken token,
        IDelegation delegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        IProposal.QuorumType quorum,
        QuorumExceptions exceptions
    ) external override returns (Proposal) {
        return Proposal(
            _createInstance(
                abi.encodeCall(
                    Proposal.initializeWithExceptions,
                    (token, delegation, actionHash, tabulationDelay, startBlock, votingDelay, quorum, payable(msg.sender), exceptions)
                )
            )
        );
    }

    function createProposal(
        MiniMeToken token,
        IDelegation delegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        IProposal.QuorumType quorum
    ) external override returns (Proposal) {
        return createProposal(
            token, delegation, actionHash, tabulationDelay, startBlock, votingDelay, quorum, payable(msg.sender)
        );
    }

    function createProposal(
        MiniMeToken token,
        IDelegation delegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        IProposal.QuorumType quorum,
        address payable ballotController
    ) public returns (Proposal) {
        return Proposal(
            _createInstance(
                abi.encodeCall(
                    Proposal.initialize,
                    (token, delegation, actionHash, tabulationDelay, startBlock, votingDelay, quorum, ballotController)
                )
            )
        );
    }
}
