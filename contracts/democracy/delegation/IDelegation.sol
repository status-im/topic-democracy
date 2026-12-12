// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @notice Topic-specific delegation with historical lookup (EIP-2502 draft).
/// @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
interface IDelegation {
    event Delegate(address who, address to);

    /// @notice A zero address restores inheritance. Delegating to yourself ends the chain.
    function delegate(address to) external;

    function delegatedTo(address who) external view returns (address);

    function delegatedToAt(address who, uint256 atBlock) external view returns (address);
}

/// @notice Optional extension for composing a chain of defaults without changing IDelegation.
interface IDefaultChain {
    /// @return next The same single link as delegatedToAt.
    /// @return atTail True if a child can append a default here, including zero for an empty chain.
    function delegationStepAt(address who, uint256 atBlock) external view returns (address next, bool atTail);

    /// @notice Whether a topic on this path named the account as its default at the snapshot.
    function isDefaultAt(address who, uint256 atBlock) external view returns (bool);
}
