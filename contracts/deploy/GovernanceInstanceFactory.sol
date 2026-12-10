// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Controlled} from "../common/Controlled.sol";
import {ERC1167} from "./ERC1167.sol";
import {GovernanceProxy, IInstance} from "./GovernanceInstance.sol";

/// @dev Typed factories encode their initializer explicitly. Rotation affects future default instances.
abstract contract GovernanceInstanceFactory is Controlled {
    IInstance public base;

    event InstanceCreated(IInstance instance);
    event DeterministicInstanceCreated(IInstance indexed instance, IInstance indexed implementation);
    event ImplementationSelected(IInstance indexed implementation);

    constructor(IInstance implementation) {
        _select(implementation);
    }

    function setImplementation(IInstance implementation) external onlyController {
        _select(implementation);
    }

    function _select(IInstance implementation) private {
        ERC1167.requireCode(address(implementation));
        base = implementation;
        emit ImplementationSelected(implementation);
    }

    function _createInstance(bytes memory initialization) internal returns (address instance) {
        instance = address(new GovernanceProxy(base, initialization));
        emit InstanceCreated(IInstance(instance));
    }

    function newInstance(IInstance implementation, bytes calldata initialization, uint256 salt)
        external
        returns (address instance)
    {
        instance = address(new GovernanceProxy{salt: bytes32(salt)}(implementation, initialization));
        emit DeterministicInstanceCreated(IInstance(instance), implementation);
    }

    function predictInstanceAddress(IInstance implementation, bytes calldata initialization, uint256 salt)
        external
        view
        returns (address)
    {
        bytes32 codeHash =
            keccak256(bytes.concat(type(GovernanceProxy).creationCode, abi.encode(implementation, initialization)));
        return ERC1167.predictAddress(codeHash, salt);
    }
}
