// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

library ERC1167 {
    error MissingCode(address target);

    function requireCode(address target) internal view {
        if (target.code.length == 0) revert MissingCode(target);
    }

    /// @dev Final constructor operation. Installs the canonical fixed-target runtime (ERC-1167).
    function install(address implementation) internal view {
        requireCode(implementation);
        bytes memory runtime =
            abi.encodePacked(hex"363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3");
        assembly ("memory-safe") {
            return(add(runtime, 32), mload(runtime))
        }
    }
}

/// @dev Plain clone for contracts initialized by a subsequent call in the same factory transaction.
contract MinimalProxy {
    constructor(address implementation) payable {
        ERC1167.install(implementation);
    }
}
