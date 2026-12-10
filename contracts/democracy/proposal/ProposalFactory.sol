// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import "../../deploy/InstanceFactory.sol";
import {IInstance} from "../../deploy/IInstance.sol";
import "./ProposalAbstract.sol";

/**
 * @title ProposalFactory
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 * @dev Creates Proposal instances. 
 */
contract ProposalFactory is TypedInstanceFactory {

    constructor(IInstance _base, IInstance _init)
        TypedInstanceFactory(_base, _init)
    { }

    function createProposal(
        MiniMeToken _token,
        Delegation _delegation,
        bytes32 _dataHash,
        uint256 _tabulationBlockDelay,
        uint256 _blockStart,
        uint256 _blockEndDelay,
        Proposal.QuorumType _quorum
    ) 
        external
        returns (ProposalAbstract instance)
    {
        instance = this.createProposal(
            _token,
            _delegation,
            _dataHash,
            _tabulationBlockDelay,
            _blockStart,
            _blockEndDelay,
            _quorum,
            payable(msg.sender)
        );
    }

    function createProposal(
        MiniMeToken /*_token*/,
        Delegation /*_delegation*/,
        bytes32 /*_dataHash*/,
        uint256 /*_tabulationBlockDelay*/,
        uint256 /*_blockStart*/,
        uint256 /*_blockEndDelay*/,
        Proposal.QuorumType /*_quorum*/,
        address payable /*_controller*/
    ) 
        external
        returns (ProposalAbstract instance)
    {
        return ProposalAbstract(address(defaultCreate()));
    }

}
