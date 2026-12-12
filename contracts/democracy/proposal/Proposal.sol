// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceInstance} from "../../deploy/GovernanceInstance.sol";
import {Controlled} from "../../common/Controlled.sol";
import {MessageSigned} from "../../common/MessageSigned.sol";
import {MerkleProof} from "../../common/MerkleProof.sol";
import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {IDelegation} from "../delegation/IDelegation.sol";
import {DelegationReader} from "../delegation/DelegationReader.sol";
import {IProposal} from "./IProposal.sol";
import {WeightRequirements} from "../WeightRequirements.sol";
import {QuorumExceptions, QuorumPolicy} from "../QuorumExceptions.sol";

/// @notice One approval or veto ballot, initialized as its fixed-target clone is constructed.
/// @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
contract Proposal is GovernanceInstance, DelegationReader, IProposal, Controlled, MessageSigned, QuorumPolicy {
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Topic Democracy");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant BALLOT_TYPEHASH = keccak256("Ballot(uint8 choice)");

    struct RecordedBallot {
        Vote choice;
        bool direct;
    }

    MiniMeToken public token;
    QuorumType public quorum;
    Vote public result;
    bool private zeroTabulationDelay;
    bytes32 public dataHash;
    uint256 public blockStart;
    uint256 public voteBlockEnd;
    uint256 public tabulationBlockEnd;
    uint256 public override signedRevealBlockEnd;
    uint256 public lastTabulationBlock;
    bytes32[] public signatures;
    mapping(address => RecordedBallot) internal ballots;
    mapping(address => address) public tabulated;
    mapping(uint8 => uint256) public results;
    mapping(address => uint256) private claimedWeight;
    uint256 public cachedExceptionCount;
    uint256 private cachedExceptionWeight;

    error InvalidExceptionBatch();
    error InvalidQuorumSupply();

    modifier votingPeriod() {
        require(block.number >= blockStart, "Voting not started");
        require(block.number <= voteBlockEnd, "Voting ended");
        _;
    }

    modifier tabulationPeriod() {
        require(block.number > voteBlockEnd, "Voting not ended");
        require(block.number <= tabulationBlockEnd, "Tabulation ended");
        _;
    }

    modifier finalizable() {
        require(block.number > tabulationBlockEnd, "Tabulation not ended");
        require(result == Vote.Null, "Already finalized");
        _;
    }

    constructor() {
        blockStart = type(uint256).max;
        voteBlockEnd = type(uint256).max;
        tabulationBlockEnd = type(uint256).max;
        signedRevealBlockEnd = type(uint256).max;
    }

    function initialize(
        MiniMeToken snapshotToken,
        IDelegation votingDelegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        QuorumType quorumType,
        address payable ballotController
    ) public onlyDuringConstruction {
        _validateSource(snapshotToken, quorumType);
        token = snapshotToken;
        quorum = quorumType;
        zeroTabulationDelay = tabulationDelay == 0;
        delegation = votingDelegation;
        dataHash = actionHash;
        blockStart = startBlock;
        voteBlockEnd = startBlock + votingDelay;
        signedRevealBlockEnd = voteBlockEnd + (tabulationDelay == 0 ? 1 : tabulationDelay);
        tabulationBlockEnd = signedRevealBlockEnd;
        controller = ballotController;
    }

    function initializeWithExceptions(
        MiniMeToken snapshotToken,
        IDelegation votingDelegation,
        bytes32 actionHash,
        uint256 tabulationDelay,
        uint256 startBlock,
        uint256 votingDelay,
        QuorumType quorumType,
        address payable ballotController,
        QuorumExceptions policy
    ) external {
        initialize(
            snapshotToken, votingDelegation, actionHash, tabulationDelay, startBlock, votingDelay, quorumType, ballotController
        );
        if (address(policy) != address(0)) {
            require(address(policy).codehash == quorumPolicyCodeHash, "Invalid quorum policy");
        }
        exceptions = policy;
    }

    function _validateSource(MiniMeToken source, QuorumType policy) internal view virtual {
        if (policy != QuorumType.Simple) WeightRequirements.requireSupply(source);
    }

    /// @notice Preflight the same policy used by this implementation when it initializes a track.
    function validateSource(MiniMeToken source, QuorumType policy) external view returns (bool) {
        _validateSource(source, policy);
        return true;
    }

    /// @notice The configured delay, including zero when the one-block minimum applies.
    function tabulationBlockDelay() external view returns (uint256) {
        return zeroTabulationDelay ? 0 : signedRevealBlockEnd - voteBlockEnd;
    }

    function voteMap(address voter) external view returns (Vote) {
        return ballots[voter].choice;
    }

    function validDelegate(address who) internal view override returns (bool) {
        return ballots[who].choice != Vote.Null;
    }

    /**
     * @notice include a merkle root of vote signatures
     * @dev A relayer commits a batch of signed ballots in a sorted-pair Merkle tree.
     * Anyone can pay to prove and tabulate a committed ballot after voting closes.
     * @param _signatures Merkle root with leaves keccak256(0x00 || vote digest || voter || signature)
     */
    function voteSigned(bytes32 _signatures) external virtual override votingPeriod {
        if (signatures.length == 0) {
            // Leave a full period to update delegated balances after the last reveal.
            tabulationBlockEnd += signedRevealBlockEnd - voteBlockEnd;
        }
        emit VoteSignatures(signatures.length, _signatures);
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
    function voteDirect(Vote _vote) public virtual override votingPeriod {
        require(_vote == Vote.Approve || _vote == Vote.Reject, "Bad _vote parameter");
        ballots[msg.sender] = RecordedBallot(_vote, true);
        emit Voted(_vote, msg.sender);
    }

    /**
     * @notice tabulates influence of a direct vote
     * @param _voter address which called voteDirect
     */
    function tabulateDirect(address _voter) external virtual override tabulationPeriod {
        Vote vote = ballots[_voter].choice;
        require(vote != Vote.Null, "Not voted");
        setTabulation(_voter, _voter, vote);
    }

    /**
     * @notice tabulate influence of signed vote
     * @param _vote vote used in signature
     * @param _position position where the signature is sealed
     * @param _proof merkle proof
     * @param _signature plain signature used to produce the merkle leaf
     */
    function tabulateSigned(Vote _vote, uint256 _position, bytes32[] calldata _proof, bytes calldata _signature)
        external
        virtual
        override
        tabulationPeriod
    {
        require(block.number <= signedRevealBlockEnd, "Signed reveals ended");
        address voter = checkSignedVote(_vote, _position, _proof, _signature);
        RecordedBallot storage recorded = ballots[voter];
        require(!recorded.direct, "Already voted directly");
        Vote previous = recorded.choice;
        if (previous == Vote.Null) {
            recorded.choice = _vote;
            delegationCacheEpoch++;
            emit Voted(_vote, voter);
            setTabulation(voter, voter, _vote);
        } else {
            require(previous != _vote && previous != Vote.Conflict, "Already voted");
            recorded.choice = Vote.Conflict;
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
    function tabulateDelegated(address _source, bool _cached) external virtual override tabulationPeriod {
        require(ballots[_source].choice == Vote.Null, "Source already voted");
        address claimer = delegateOfAt(_source, voteBlockEnd, _cached);
        setTabulation(_source, claimer, ballots[claimer].choice);
    }

    /**
     * @notice precomputes a delegate vote based on current votes tabulated
     * @dev to precompute a very long delegate chain, go from the end to start with _clean false.
     * @param _start who will have delegate precomputed
     * @param _revalidate if true dont use precomputed results
     */
    function precomputeDelegation(address _start, bool _revalidate) external override tabulationPeriod {
        precomputeDelegateOf(_start, voteBlockEnd, _revalidate);
    }

    /// @notice Exclude the owner's balance even when delegated. The owner can still represent other holders.
    function votingWeight(address holder) public view returns (uint256) {
        if (address(exceptions) != address(0) && exceptions.contains(holder)) return 0;
        return token.balanceOfAt(holder, voteBlockEnd);
    }

    /// @notice Supply and every deduction use this track's own closing block.
    function quorumSupply() public view returns (uint256 supply) {
        supply = token.totalSupplyAt(voteBlockEnd);
        if (address(exceptions) == address(0)) return supply;
        address[] memory accounts = exceptions.accounts();
        uint256 excluded = _exceptionWeight(accounts, accounts.length);
        if (excluded > supply) revert InvalidQuorumSupply();
        return supply - excluded;
    }

    /// @notice Optionally split expensive historical reads across transactions after this track closes.
    /// The caller chooses only the batch size. The policy fixes the order and the token supplies every value.
    function cacheQuorumExceptions(uint256 maxAccounts) external {
        if (block.number <= voteBlockEnd || result != Vote.Null || maxAccounts == 0) revert InvalidExceptionBatch();
        address[] memory accounts = quorumExceptions();
        uint256 start = cachedExceptionCount;
        if (start == accounts.length) revert InvalidExceptionBatch();
        uint256 end = maxAccounts < accounts.length - start ? start + maxAccounts : accounts.length;
        cachedExceptionWeight = _exceptionWeight(accounts, end);
        cachedExceptionCount = end;
    }

    function _exceptionWeight(address[] memory accounts, uint256 end) private view returns (uint256 weight) {
        weight = cachedExceptionWeight;
        for (uint256 i = cachedExceptionCount; i < end; ++i) {
            uint256 balance = token.balanceOfAt(accounts[i], voteBlockEnd);
            if (balance > type(uint256).max - weight) revert InvalidQuorumSupply();
            weight += balance;
        }
    }

    /**
     * @notice finalizes and set result
     */
    function finalize() public virtual override finalizable {
        _recordResult(calculateResult());
    }

    function _recordResult(Vote finalResult) internal {
        emit FinalResult(finalResult);
        result = finalResult;
    }

    /// @notice Recover the Ether held by this finalized proposal.
    function withdrawEther(address payable recipient) external override onlyController {
        require(result != Vote.Null, "Not finalized");
        require(recipient != address(0), "Invalid recipient");
        uint256 amount = _recoverableEther();
        require(amount != 0, "No Ether");
        (bool success,) = recipient.call{value: amount}("");
        require(success, "Ether transfer failed");
        emit EtherWithdrawn(recipient, amount);
    }

    function _recoverableEther() internal view virtual returns (uint256) {
        return address(this).balance;
    }

    function isApproved() external view override returns (bool) {
        require(result != Vote.Null, "Not finalized");
        return result == Vote.Approve;
    }

    function isFinalized() external view override returns (bool) {
        return result != Vote.Null;
    }

    function checkSignedVote(Vote _vote, uint256 _position, bytes32[] calldata _proof, bytes calldata _signature)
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

    function getVoteHash(Vote _vote) external view override returns (bytes32) {
        return voteHash(_vote);
    }

    /// @notice Alias of getVoteHash. Both return the full EIP-712 digest, including the 0x1901 prefix.
    function getVotePrefixedHash(Vote _vote) external view returns (bytes32) {
        return voteHash(_vote);
    }

    function votingChainId() public view returns (uint256) {
        return block.chainid;
    }

    function delegateOf(address _who) external view returns (address) {
        return delegateOfAt(_who, voteBlockEnd, false);
    }

    function cachedDelegateOf(address _who) external view returns (address) {
        return delegateOfAt(_who, voteBlockEnd, true);
    }

    /// @dev Once claims close, zero approval weight cannot pass either supply threshold.
    /// An unused veto must be able to expire even if its supply snapshot was never pinned.
    function _needsQuorumSupply(uint256 approvals) internal pure virtual returns (bool) {
        return approvals != 0;
    }

    /// @notice Get the result of the currently tabulated votes.
    function calculateResult() public view returns (Vote) {
        bool needsSupply = quorum != QuorumType.Simple && _needsQuorumSupply(results[uint8(Vote.Approve)]);
        return _resultForSupply(needsSupply ? quorumSupply() : 0);
    }

    function _resultForSupply(uint256 totalTokens) internal view returns (Vote finalResult) {
        uint256 approvals = results[uint8(Vote.Approve)];
        bool approved;

        if (quorum == QuorumType.Simple) {
            uint256 rejects = results[uint8(Vote.Reject)];
            approved = approvals > rejects;
        } else if (quorum == QuorumType.Absolute) {
            approved = approvals > (totalTokens / 2);
        } else if (quorum == QuorumType.Qualified) {
            approved = approvals > (totalTokens / 5) * 3 + ((totalTokens % 5) * 3) / 5;
        }
        finalResult = approved ? Vote.Approve : Vote.Reject;
    }

    function setTabulation(address _source, address _claimer, Vote _vote) internal {
        require(_vote != Vote.Null, "Cannot be Vote.Null");
        uint256 voterBalance = votingWeight(_source);
        if (voterBalance == 0) {
            return;
        }
        address currentClaimer = tabulated[_source];
        tabulated[_source] = _claimer;
        claimedWeight[_claimer] += voterBalance;
        emit Claimed(_vote, _claimer, _source);
        if (currentClaimer != address(0)) {
            require(currentClaimer != _source, "Voter already tabulated");
            require(currentClaimer != _claimer, "Claimer already tabulated");
            claimedWeight[currentClaimer] -= voterBalance;
            Vote oldVote = ballots[currentClaimer].choice;
            if (oldVote == _vote) {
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
