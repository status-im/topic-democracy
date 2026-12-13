// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Controlled} from "../common/Controlled.sol";
import {ERC1167} from "./ERC1167.sol";
import {Instance} from "./Instance.sol";
import {IInstance} from "./IInstance.sol";

/// @notice Standalone factory for callers supplying separate implementation and initializer contracts.
contract InstanceFactory is Controlled {
    IInstance public base;
    IInstance public initializer;

    event InstanceCreated(IInstance instance);
    event DeterministicInstanceCreated(IInstance indexed instance, IInstance indexed implementation);
    event ImplementationSelected(IInstance indexed implementation, IInstance indexed initializer);

    constructor(IInstance implementation, IInstance init) {
        _select(implementation, init);
    }

    /// @dev Handle ERC-165 probes without invoking the instance-creating fallback.
    function supportsInterface(bytes4 interfaceId) public pure virtual returns (bool) {
        return interfaceId == this.supportsInterface.selector;
    }

    function setImplementation(IInstance implementation, IInstance init) external onlyController {
        _select(implementation, init);
    }

    function _select(IInstance implementation, IInstance init) private {
        ERC1167.requireCode(address(implementation));
        ERC1167.requireCode(address(init));
        base = implementation;
        initializer = init;
        emit ImplementationSelected(implementation, init);
    }

    /// @dev Pass the original selector and arguments to the configured initializer.
    fallback() external {
        Instance instance = new Instance(base, initializer, msg.data);
        emit InstanceCreated(instance);
    }

    /// @notice Permissionless CREATE2 deployment. The full initialization tuple is part of the address.
    function newInstance(IInstance implementation, IInstance init, bytes calldata data, uint256 salt)
        external
        returns (Instance instance)
    {
        instance = new Instance{salt: bytes32(salt)}(implementation, init, data);
        emit DeterministicInstanceCreated(instance, implementation);
    }

    function predictInstanceAddress(IInstance implementation, IInstance init, bytes calldata data, uint256 salt)
        external
        view
        returns (address)
    {
        bytes32 codeHash = keccak256(bytes.concat(type(Instance).creationCode, abi.encode(implementation, init, data)));
        return ERC1167.predictAddress(codeHash, salt);
    }
}
