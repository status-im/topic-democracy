// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import "../../common/Controlled.sol";
import {InstanceStorage} from "../../deploy/IInstance.sol";
import "../../token/MiniMeToken.sol";
import "../delegation/Delegation.sol";
import "../delegation/DelegationReader.sol";
import "./Proposal.sol";

/**
 * @title ProposalAbstract
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 * Store votes and tabulate results for Democracy. 
 */
abstract contract ProposalAbstract is InstanceStorage, DelegationReader, Proposal, Controlled {

    MiniMeToken public token;
    uint256 public tabulationBlockDelay;
    
    bytes32 public dataHash;
    uint public blockStart;
    uint public voteBlockEnd;
    QuorumType public quorum;
    //votes storage
    bytes32[] public signatures;
    mapping(address => Vote) public voteMap;

    //tabulation process 
    uint256 public lastTabulationBlock;
    mapping(address => address) public tabulated;
    mapping(uint8 => uint256) public results;

    Vote public result;
    mapping(address => bool) internal votedDirectly;
    mapping(address => uint256) internal claimedWeight;

    uint256 public tabulationBlockEnd;
    uint256 public override signedRevealBlockEnd;

    modifier votingPeriod {
        require(block.number >= blockStart, "Voting not started");
        require(block.number <= voteBlockEnd, "Voting ended");
        _;
    }

    modifier tabulationPeriod {
        require(block.number > voteBlockEnd, "Voting not ended");
        require(block.number <= tabulationBlockEnd, "Tabulation ended");
        _;
    }

    modifier tabulationFinished {
        require(block.number > tabulationBlockEnd, "Tabulation not ended");
        _;
    }

    function validDelegate(
        address _who
    )
        override
        internal
        view
        returns(bool) 
    {
        return voteMap[_who] != Vote.Null;
    }
}
