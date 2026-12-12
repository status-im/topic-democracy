// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import "../../common/MessageSigned.sol";
import "../../common/MerkleProof.sol";
import "./ProposalAbstract.sol";

/**
 * @title ProposalBase
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 * Store votes and tabulate results for Democracy. Cannot be used stand alone, only as base of Instance.
 */
contract ProposalBase is ProposalAbstract, MessageSigned {
    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Topic Democracy");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant BALLOT_TYPEHASH = keccak256("Ballot(uint8 choice)");
    
    /**
     * @notice constructs a "ProposalAbstract Library Contract" for Instance and ProposalFactory
     */
    constructor() {
        blockStart = type(uint256).max;
        voteBlockEnd = type(uint256).max;
        tabulationBlockEnd = type(uint256).max;
        signedRevealBlockEnd = type(uint256).max;
    }

    /** 
     * @notice include a merkle root of vote signatures 
     * @dev A relayer commits a batch of signed ballots in a sorted-pair Merkle tree.
     * Anyone can pay to prove and tabulate a committed ballot after voting closes.
     * @param _signatures Merkle root with leaves keccak256(0x00 || vote digest || voter || signature)
     */
    function voteSigned(bytes32 _signatures)
        override
        external
        votingPeriod
    {
        if (signatures.length == 0) {
            // Leave a full period to update delegated balances after the last reveal.
            tabulationBlockEnd += signedRevealBlockEnd - voteBlockEnd;
        }
        emit VoteSignatures(
            signatures.length, 
            _signatures
        );
        signatures.push(_signatures);
    } 

    /**
     * @notice include `msg.sender` vote
     * @dev votes can be included by a direct call for contracts to vote directly
     * contracts can also delegate to a externally owned account and submit by voteSigned method
     * still important that contracts are able to vote directly is to allow a multisig to take a decision
     * this is important because the safest delegates would be a Multisig
     * @param _vote vote 
     */
    function voteDirect(Vote _vote)
        override
        external
        votingPeriod
    {
        require(_vote == Vote.Approve || _vote == Vote.Reject, "Bad _vote parameter");
        votedDirectly[msg.sender] = true;
        voteMap[msg.sender] = _vote;
        emit Voted(_vote, msg.sender);
    } 

    /**
     * @notice tabulates influence of a direct vote
     * @param _voter address which called voteDirect
     */
    function tabulateDirect(address _voter) 
        override
        external
        tabulationPeriod
    {
        Vote vote = voteMap[_voter];
        require(vote != Vote.Null, "Not voted");
        setTabulation(_voter, _voter, vote );
    }

    /**
     * @notice tabulate influence of signed vote
     * @param _vote vote used in signature
     * @param _position position where the signature is sealed
     * @param _proof merkle proof
     * @param _signature plain signature used to produce the merkle leaf
     */
    function tabulateSigned(Vote _vote, uint256 _position, bytes32[] calldata _proof, bytes calldata _signature)
        override
        external
        tabulationPeriod
    {
        require(block.number <= signedRevealBlockEnd, "Signed reveals ended");
        address voter = checkSignedVote(_vote, _position, _proof, _signature);
        require(!votedDirectly[voter], "Already voted directly");
        Vote previous = voteMap[voter];
        if (previous == Vote.Null) {
            voteMap[voter] = _vote;
            delegationCacheEpoch++;
            emit Voted(_vote, voter);
            setTabulation(voter, voter, _vote);
        } else {
            require(previous != _vote && previous != Vote.Conflict, "Already voted");
            voteMap[voter] = Vote.Conflict;
            emit Voted(Vote.Conflict, voter);
            uint256 weight = claimedWeight[voter];
            if (weight > 0) {
                emit PartialResult(previous, results[uint8(previous)] -= weight);
                emit PartialResult(Vote.Conflict, results[uint8(Vote.Conflict)] += weight);
                lastTabulationBlock = block.number;
            }
        }
    }

    /**
     * @notice tabulates influence of non voter to his nearest delegate that voted
     * @dev might run out of gas, to prevent this, precompute the delegation
     * Should be called every time a nearer delegate tabulate their vote
     * @param _source holder which not voted but have a delegate that voted
     * @param _cached true if should use lookup values from precomputed
     */
    function tabulateDelegated(address _source, bool _cached)
        override 
        external
        tabulationPeriod
    {
        require(voteMap[_source] == Vote.Null, "Source already voted");
        address claimer = delegateOfAt(_source, voteBlockEnd, _cached);
        setTabulation(_source, claimer, voteMap[claimer]);
    } 

    /** 
     * @notice precomputes a delegate vote based on current votes tabulated
     * @dev to precompute a very long delegate chain, go from the end to start with _clean false. 
     * @param _start who will have delegate precomputed
     * @param _revalidate if true dont use precomputed results 
     */
    function precomputeDelegation(
        address _start,
        bool _revalidate
    )
        override
        external 
        tabulationPeriod
    {
        precomputeDelegateOf(_start, voteBlockEnd, _revalidate);
    }
    
    /**
     * TODO:
     * cannot have votes claimed for votes: accumulators(hold more than 1%) and burned SNT (held by TokenController address).  
     * when informed to contract, these accounts reduces totalSupply used for Qualified and Absolute quorums. 
     * if someone rich wants to use their influence, they will have to devide their balance in multiple addresses and delegate them to one address
     * the objective is to make one rule for all on how to remove "out of circulation" in addresses like "Dev Reserve" 
     * this enhances the democracy, otherwise this locked accounts will end up influence of defaultDelegate
     * function invalidate(address _accumulator) external;
     */
     
    /**
     * @notice finalizes and set result
     */
    function finalize()
        override
        external
        tabulationFinished
    {
        require(result == Vote.Null, "Already finalized");
        Vote finalResult = calculateResult();
        emit FinalResult(finalResult);
        result = finalResult;
    }

    /// @notice Recover the Ether held by this finalized proposal.
    function withdrawEther(address payable recipient) external override onlyController {
        require(result != Vote.Null, "Not finalized");
        require(recipient != address(0), "Invalid recipient");
        uint256 amount = address(this).balance;
        require(amount != 0, "No Ether");
        (bool success, ) = recipient.call{value: amount}("");
        require(success, "Ether transfer failed");
        emit EtherWithdrawn(recipient, amount);
    }

    function isApproved() override external view returns (bool) {
        require(result != Vote.Null, "Not finalized");
        return result == Vote.Approve;
    }

    function isFinalized() override external view returns (bool) {
        return result != Vote.Null;
    }  

    function checkSignedVote(
        Vote _vote,
        uint256 _position,
        bytes32[] calldata _proof,
        bytes calldata _signature
    ) 
        public
        view 
        returns (address) 
    {
        require(_position < signatures.length, "Unknown ballot batch");
        bytes32 digest = voteHash(_vote);
        address voter = recoverAddress(digest, _signature);
        bytes32 leaf = keccak256(abi.encodePacked(bytes1(0), digest, voter, _signature));
        require(MerkleProof.verifyProof(_proof, signatures[_position], leaf), "Invalid proof");
        return voter;
    }

    function getVoteHash(Vote _vote) override external view returns (bytes32) { 
        return voteHash(_vote);
    }

    /// @notice Alias of getVoteHash. Both return the full EIP-712 digest, including the 0x1901 prefix.
    function getVotePrefixedHash(Vote _vote) external view returns (bytes32) {
        return voteHash(_vote);
    }

    function votingChainId() public view returns (uint256) {
        return block.chainid;
    }

    function delegateOf(address _who) external view returns(address) {
        return delegateOfAt(_who, voteBlockEnd, false);
    }

    function cachedDelegateOf(address _who) external view returns(address) {
        return delegateOfAt(_who, voteBlockEnd, true);
    }
    
    /**
     * @notice get result
     */
    function calculateResult()
        public
        view
        returns(Vote finalResult)
    {
        uint256 approvals = results[uint8(Vote.Approve)];
        bool approved;

        if(quorum == QuorumType.Simple){
            uint256 rejects = results[uint8(Vote.Reject)];
            approved = approvals > rejects;
        } else {
            uint256 totalTokens = token.totalSupplyAt(voteBlockEnd);
            if(quorum == QuorumType.Absolute) {
                approved = approvals > (totalTokens / 2);
            } else if(quorum == QuorumType.Qualified) {
                approved = approvals > (totalTokens * 3) / 5;
            }
        }
        finalResult = approved ? Vote.Approve : Vote.Reject;
    }
    
    function setTabulation(address _source, address _claimer, Vote _vote) internal {
        require(_vote != Vote.Null, "Cannot be Vote.Null");
        uint256 voterBalance = token.balanceOfAt(_source, voteBlockEnd);
        if(voterBalance == 0) {
            return;
        }
        address currentClaimer = tabulated[_source];
        tabulated[_source] = _claimer;
        claimedWeight[_claimer] += voterBalance;
        emit Claimed(_vote, _claimer, _source);
        if(currentClaimer != address(0))
        {
            require(currentClaimer != _source, "Voter already tabulated");
            require(currentClaimer != _claimer, "Claimer already tabulated");
            claimedWeight[currentClaimer] -= voterBalance;
            Vote oldVote = voteMap[currentClaimer];
            if(oldVote == _vote) {
                return;
            }
            emit PartialResult(oldVote, results[uint8(oldVote)] -= voterBalance);
        } 
        emit PartialResult(_vote, results[uint8(_vote)] += voterBalance);
        lastTabulationBlock = block.number;
    }

    function voteHash(Vote _vote) internal view returns (bytes32) {
        require(_vote == Vote.Approve || _vote == Vote.Reject, "Bad _vote parameter");
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, votingChainId(), address(this)));
        bytes32 ballot = keccak256(abi.encode(BALLOT_TYPEHASH, _vote));
        return keccak256(abi.encodePacked("\x19\x01", domain, ballot));
    }

}
