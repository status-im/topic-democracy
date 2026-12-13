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

    /// @notice Follow only default links from start, ignoring personal choices.
    /// @dev Zero starts the active chain. An address with no default successor is its own tail.
    function defaultTailAt(address start, uint256 atBlock) external view returns (address);
}

/// @notice Optional local reads for resolving a hierarchy in one pass.
interface IDelegationLevels {
    /// @notice Number of ancestors on this path that support local reads.
    function parentLevels() external view returns (uint64);

    /// @notice Read this level's personal choice or, if unset, its default.
    /// @dev If the parent lacks local reads, source identifies the next source of default metadata.
    function localChoicesAt(address who, uint256 atBlock)
        external
        view
        returns (address personal, address localDefault, IDelegation parent, IDefaultChain source);
}
