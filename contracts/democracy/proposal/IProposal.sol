// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @dev Grace period after tabulation for retrying either track of a packed proposal.
uint256 constant PACKED_TALLY_RETRY_BLOCKS = 7200;

/**
 * @title IProposal
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 */
interface IProposal {
    event VoteSignatures(uint256 position, bytes32 merkleTree);
    event Voted(Vote indexed vote, address voter);
    event PartialResult(Vote indexed vote, uint256 total);
    event Claimed(Vote indexed vote, address claimer, address source);
    event FinalResult(Vote result);
    event EtherWithdrawn(address indexed recipient, uint256 amount);

    enum Vote {
        Null,
        Reject,
        Approve,
        Conflict, // Different signed choices were proven. This weight remains in the quorum base.
        Blank // Explicit abstention. Stops delegation and removes this weight from supply-based quorums.
    }

    enum QuorumType {
        Qualified, // More than 60% of non-blank supply
        Absolute, // More than 50% of non-blank supply
        Simple // More approvals than rejections
    }

    function voteSigned(bytes32 _signatures) external;
    function voteDirect(Vote _vote) external;
    function tabulateDirect(address _voter) external;
    function tabulateSigned(Vote _vote, uint256 _position, bytes32[] calldata _proof, bytes calldata _signature)
        external;

    function tabulateDelegated(address _source, bool _cached) external;
    function precomputeDelegation(address _start, bool _clean) external;
    function finalize() external;
    function withdrawEther(address payable recipient) external;
    function isApproved() external view returns (bool);
    function isFinalized() external view returns (bool);
    function getVoteHash(Vote _vote) external view returns (bytes32);
    /// @notice Last block in which a committed signed ballot can be proven.
    function signedRevealBlockEnd() external view returns (uint256);
}
