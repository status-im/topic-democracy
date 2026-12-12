// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20Token} from "../token/ERC20Token.sol";
import "../token/MiniMeToken.sol";
import "./delegation/DelegationFactory.sol";
import "./proposal/ProposalFactory.sol";
import {InstanceAbstract} from "../deploy/InstanceAbstract.sol";
import {ProposalAbstract} from "./proposal/ProposalAbstract.sol";
import {StakeEscrow} from "./StakeEscrow.sol";

/**
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 */
contract Democracy {

    struct Topic {
        bytes32 parent;
        Delegation approveDelegation;
        Delegation vetoDelegation;
        ProposalFactory proposalFactory;
        uint256 stakeValue;
        Proposal.QuorumType quorum;
        uint256 startBlockDelay;
        uint256 votingBlockDelay;
        uint256 tabulationBlockDelay;
    }

    struct ProposalData {
        address proponent;
        MiniMeToken stakeToken;
        Proposal vetoProposal;
        uint256 lockedStake;
        bytes32 topic;
        address destination;
        bytes data;
    }
    
    mapping (bytes32 => mapping (bytes4 => bool)) allowance;

    StakeEscrow public immutable stakeEscrow = new StakeEscrow();
    MiniMeToken public token;
    DelegationFactory public delegationFactory;
    
    mapping (bytes32 => Topic) topics;
    mapping (address => ProposalData) proposals;

    modifier selfOnly {
        require(msg.sender == address(this), "Unauthorized");
        _;
    }

    constructor(
        MiniMeToken _token, 
        DelegationFactory _delegationFactory, 
        ProposalFactory _proposalFactory, 
        Delegation _parentApproveDelegation, 
        Delegation _parentVetoDelegation, 
        uint256 _stakeValue,
        Proposal.QuorumType _quorumType,
        uint256 startBlockDelay,
        uint256 votingBlockDelay,
        uint256 tabulationBlockDelay
    ) {
        validateToken(_token);
        validateProposalFactory(_proposalFactory);
        token = _token;
        delegationFactory = _delegationFactory;

        topics[bytes32(0)] = Topic(
            bytes32(0),
            _delegationFactory.createDelegation(_parentApproveDelegation, payable(address(this)), address(0)),
            _delegationFactory.createDelegation(_parentVetoDelegation, payable(address(this)), address(0)),
            _proposalFactory,
            _stakeValue,
            _quorumType,
            startBlockDelay,
            votingBlockDelay,
            tabulationBlockDelay
        );
        
    }

 
    function newProposal(
        bytes32 _topicId,
        address _destination,
        bytes calldata _data,
        uint256 blockStart
    ) 
        external
    {
        require(_destination != address(0), "Missing destination");
        // Only the settlement path may release escrowed tokens.
        require(_destination != address(stakeEscrow), "Reserved destination");
        Topic memory topic = topics[_topicId];
        require(address(topic.approveDelegation) != address(0), "Invalid topic");
        require(isTopicAllowed(_topicId, _destination, _data)); //require call allowance
        require(blockStart >= block.number + topic.startBlockDelay, "Bad blockStart");
        MiniMeToken proposalToken = token;
        if(topic.stakeValue > 0) {
            require(proposalToken.transferFrom(msg.sender, address(stakeEscrow), topic.stakeValue), "Stake payment failed");
        }
        uint256 blockEnd = blockStart + topic.votingBlockDelay;
        bytes32 dataHash = keccak256(
            abi.encodePacked(
                _topicId,
                _destination,
                _data
            )
        );
        Proposal approveProposal = topic.proposalFactory.createProposal(proposalToken, topic.approveDelegation, dataHash, topic.tabulationBlockDelay, blockStart, topic.votingBlockDelay, topic.quorum);
        Proposal vetoProposal = topic.proposalFactory.createProposal(proposalToken, topic.vetoDelegation, dataHash, topic.tabulationBlockDelay, blockEnd, topic.startBlockDelay, topic.quorum);

        proposals[address(approveProposal)] = ProposalData(msg.sender, proposalToken, vetoProposal, topic.stakeValue, _topicId, _destination, _data);
    }

    function executeProposal(
        Proposal proposal
    ) 
        external 
        returns (bool success, bytes memory r) 
    {
        ProposalData memory pdata = proposals[address(proposal)];
        require(pdata.destination != address(0), "Invalid proposal");
        require(proposal.isFinalized(), "Approve not finalized");
        require(pdata.vetoProposal.isFinalized(), "Veto not finalized");
        delete proposals[address(proposal)];
        bool approved = proposal.isApproved() && !pdata.vetoProposal.isApproved();
        if (pdata.lockedStake > 0) {
            // Rejected and vetoed proposals forfeit their deposit to the treasury.
            stakeEscrow.release(pdata.stakeToken, approved ? pdata.proponent : address(this), pdata.lockedStake);
        }
        if (approved && isTopicAllowed(pdata.topic, pdata.destination, pdata.data)) {
            (success, r) = pdata.destination.call(pdata.data);
            checkCallResult(success, r);
            checkTokenResult(pdata, r);
        }
    }

    /// @dev Check ERC-20 write results only. Other actions can legitimately return zero.
    function checkTokenResult(ProposalData memory action, bytes memory result) private view {
        bytes4 selector = bytes4(action.data);
        if (
            selector != ERC20Token.transfer.selector && selector != ERC20Token.transferFrom.selector
                && selector != ERC20Token.approve.selector
        ) return;

        // The proposal's MiniMe token promises a bool. Other contracts can share
        // these selectors without declaring a return value.
        if (result.length == 0 && action.destination != address(action.stakeToken) && action.destination.code.length > 0) {
            return;
        }
        require(result.length == 32 && abi.decode(result, (bool)), "Token action failed");
    }

    function executeDelegateCall(
        address destination,
        bytes calldata data
    ) 
        external selfOnly
        returns (bool success, bytes memory r) 
    {
        (success, r) = destination.delegatecall(data);
        checkCallResult(success, r);
    }

    /// @dev A reverted action rolls back consumption of its proposal and any stake refund.
    function checkCallResult(bool success, bytes memory returnData) private pure {
        if (!success) {
            assembly ("memory-safe") {
                revert(add(returnData, 32), mload(returnData))
            }
        }
    }

    function addTopic(
        bytes32 topicId,
        ProposalFactory _proposalFactory,
        bytes32 parentTopic,
        uint256 _stakeValue,
        Proposal.QuorumType quorum,
        uint256 startBlockDelay,
        uint256 votingBlockDelay,
        uint256 tabulationBlockDelay,
        address[] calldata allowedDests,
        bytes4[] calldata allowedSigs 
    ) 
        external
        selfOnly  
    {       
        newTopic(
            topicId,
            _proposalFactory,
            parentTopic,
            _stakeValue,
            quorum,
            startBlockDelay,
            votingBlockDelay,
            tabulationBlockDelay
        );
        allowMultiple(topicId, allowedDests, allowedSigs);

    }

    function newTopic(
        bytes32 topicId,
        ProposalFactory _proposalFactory,
        bytes32 _parentTopic,
        uint256 _stakeValue,
        Proposal.QuorumType quorum,
        uint256 startBlockDelay,
        uint256 votingBlockDelay,
        uint256 tabulationBlockDelay
    ) private {
        require(address(topics[topicId].approveDelegation) == address(0), "Duplicated topicId");
        require(votingBlockDelay > 0, "Bad parameter votingBlockDelay");
        validateProposalFactory(_proposalFactory);
        Topic memory parentTopic = topics[_parentTopic];
        require(address(parentTopic.approveDelegation) != address(0), "Invalid parent topic");

        topics[topicId] = Topic(
            _parentTopic,
            delegationFactory.createDelegation(parentTopic.approveDelegation, payable(address(this)), address(0)),
            delegationFactory.createDelegation(parentTopic.vetoDelegation, payable(address(this)), address(0)),
            _proposalFactory,
            _stakeValue,
            quorum,
            startBlockDelay,
            votingBlockDelay,
            tabulationBlockDelay
        );
    }

    function allowMultiple(
        bytes32 topicId,
        address[] memory allowedDests,
        bytes4[] memory allowedSigs 
    ) private {
        uint256 len = allowedDests.length;
        require(len == allowedSigs.length);
        for(uint i = 0; i < len; i++) {
            allowance[keccak256(abi.encodePacked(topicId,allowedDests[i]))][allowedSigs[i]] = true;
        }
    }


    function changeTopicAllowance(
        bytes32 _topicId, 
        address[] calldata allowedDests,
        bytes4[] calldata allowedSigs,
        bool[] calldata _allowed
    ) 
        external 
        selfOnly 
    {
        require(_topicId != bytes32(0), "Cannot change root topic");
        uint256 len = allowedDests.length;
        require(len == allowedSigs.length);
        require(len == _allowed.length);
        require(address(topics[_topicId].approveDelegation) != address(0), "Invalid topic");
        for(uint i = 0; i < len; i++) {
            allowance[keccak256(abi.encodePacked(_topicId,allowedDests[i]))][allowedSigs[i]] = _allowed[i];
        }
    }

    function setProposalFactory(bytes32 topicId, ProposalFactory _proposalFactory) external selfOnly {
        require(address(topics[topicId].approveDelegation) != address(0), "Invalid topic");
        validateProposalFactory(_proposalFactory);
        topics[topicId].proposalFactory = _proposalFactory;
    }

    function setToken(MiniMeToken _token) external selfOnly {
        validateToken(_token);
        token = _token;
    }

    // Check the snapshot reads needed to count votes before accepting a new token.
    function validateToken(MiniMeToken candidate) private view {
        require(address(candidate).code.length > 0, "Invalid token");
        candidate.balanceOfAt(address(this), block.number);
        candidate.totalSupplyAt(block.number);
    }

    function validateProposalFactory(ProposalFactory candidate) private view {
        // A generic factory can share the same base and initializer but cannot supply the controller.
        require(
            address(candidate).code.length > 0
                && candidate.supportsInterface{gas: 30_000}(type(ProposalCreator).interfaceId),
            "Invalid proposal factory"
        );
        InstanceAbstract base = candidate.base();
        require(address(candidate.getInit(base)).code.length > 0, "Missing proposal initializer");
        // Check the configured implementation independently of the factory interface.
        ProposalAbstract(address(base)).voteBlockEnd();
    }

    function isTopicAllowed(
        bytes32 topic, 
        address destination, 
        bytes memory data
    ) 
        public 
        view 
        returns (bool) 
    {
        if (destination == address(stakeEscrow)) return false;
        if(topic == bytes32(0)) {
            return true; //root topic can always everything
        }
        
        bytes32 target = keccak256(abi.encodePacked(topic, destination));
        bytes32 anyTarget = keccak256(abi.encodePacked(topic, address(0)));
        if (allowance[target][bytes4(0)] || allowance[anyTarget][bytes4(0)]) {
            return true;
        }
        if (data.length < 4) {
            return false;
        }
        bytes4 calledSig = bytes4(data);
        return allowance[target][calledSig] || allowance[anyTarget][calledSig];

    }
}
