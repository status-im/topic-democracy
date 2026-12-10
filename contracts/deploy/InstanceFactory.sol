// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Controlled} from "../common/Controlled.sol";
import {ERC1167} from "./ERC1167.sol";
import {Instance} from "./Instance.sol";
import {IInstance} from "./IInstance.sol";

/// @notice The controller selects the pair used by future default deployments.
abstract contract TypedInstanceFactory is Controlled {
    IInstance public base;
    IInstance public initializer;

    event InstanceCreated(IInstance instance);
    event DeterministicInstanceCreated(IInstance indexed instance, IInstance indexed implementation);
    event ImplementationSelected(IInstance indexed implementation, IInstance indexed initializer);

    constructor(IInstance implementation, IInstance init) {
        _select(implementation, init);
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

    function defaultCreate() internal returns (Instance instance) {
        instance = new Instance(base, initializer, msg.data);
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
        bytes32 digest = keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(salt), codeHash));
        return address(uint160(uint256(digest)));
    }
}

/// @notice Generic factory that accepts arbitrary initializer selectors through its fallback.
contract InstanceFactory is TypedInstanceFactory {
    constructor(IInstance implementation, IInstance init) TypedInstanceFactory(implementation, init) {}

    fallback() external {
        defaultCreate();
    }
}
