// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC1167} from "./ERC1167.sol";
import {IInstance} from "./IInstance.sol";

/// @dev Governance clones report their fixed target without a per-clone storage write.
abstract contract GovernanceInstance is IInstance {
    error InitializationClosed();

    IInstance private immutable model = IInstance(address(this));
    // The standalone split-model Instance constructor writes its base here after initialization.
    // Reserve the full slot so it can also deploy a unified model without overwriting governance state.
    uint256 private legacyInstanceSlot;

    /// @dev GovernanceProxy calls the initializer before its runtime code is installed.
    modifier onlyDuringConstruction() {
        if (address(this).code.length != 0) revert InitializationClosed();
        _;
    }

    function base() external view returns (IInstance) {
        return address(this) == address(model) ? IInstance(address(0)) : model;
    }
}

/// @notice Initialize the clone using its own implementation, then install its fixed-target runtime.
contract GovernanceProxy {
    constructor(IInstance implementation, bytes memory initialization) {
        ERC1167.delegateInitialize(address(implementation), initialization);
        ERC1167.install(address(implementation));
    }
}
