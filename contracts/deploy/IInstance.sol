// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @notice Implementation reported by a Topic Democracy instance.
interface IInstance {
    function base() external view returns (IInstance);
}

/// @dev Existing proposal and delegation models share this first slot with their constructor initializer.
/// It supplies the historical base() getter. ERC-1167 dispatch reads the address embedded in the runtime.
abstract contract InstanceStorage is IInstance {
    IInstance public override base;
}
