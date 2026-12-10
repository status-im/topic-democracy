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
