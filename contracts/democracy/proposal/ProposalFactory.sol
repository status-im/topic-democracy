// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceInstanceFactory} from "../../deploy/GovernanceInstanceFactory.sol";
import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {IDelegation} from "../delegation/IDelegation.sol";
import {IProposal} from "./IProposal.sol";
import {Proposal} from "./Proposal.sol";

/// @notice Creates fixed-target proposal clones using the selected voting implementation.
contract ProposalFactory is GovernanceInstanceFactory {
    constructor(Proposal implementation) GovernanceInstanceFactory(implementation) {}

    function createProposal(
        MiniMeToken token,
        IDelegation delegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        IProposal.QuorumType quorum
    ) external returns (Proposal) {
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
