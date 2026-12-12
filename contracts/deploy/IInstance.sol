// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @notice Implementation reported by a Topic Democracy instance.
interface IInstance {
    function base() external view returns (IInstance);
}

/// @dev Storage convention for the standalone factory's split-model constructor and its legacy models.
/// It supplies their base() getter. ERC-1167 dispatch reads the address embedded in the runtime.
abstract contract InstanceStorage is IInstance {
    IInstance public override base;
}
