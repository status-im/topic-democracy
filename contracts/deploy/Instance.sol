// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC1167} from "./ERC1167.sol";
import {IInstance, InstanceStorage} from "./IInstance.sol";

/// @notice Deploys an ERC-1167 instance with a separate, construction-only initializer.
contract Instance is InstanceStorage {
    error MissingInitializer();

    constructor(IInstance implementation, IInstance initializer, bytes memory data) payable {
        if (address(initializer) != address(0)) {
            ERC1167.requireCode(address(initializer));
            (bool ok, bytes memory reason) = address(initializer).delegatecall(data);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(reason, 32), mload(reason))
                }
            }
        } else if (data.length != 0) {
            revert MissingInitializer();
        }

        // Split models reserve slot zero. Populate it after their constructor logic has run.
        base = implementation;
        ERC1167.install(address(implementation));
    }
}
