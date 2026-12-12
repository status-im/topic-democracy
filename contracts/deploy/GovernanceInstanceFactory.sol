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

    function supportsInterface(bytes4 interfaceId) public pure virtual returns (bool) {
        return interfaceId == this.supportsInterface.selector;
    }

    function setImplementation(IInstance implementation) external onlyController {
        _select(implementation);
    }

    function _select(IInstance implementation) private {
        ERC1167.requireCode(address(implementation));
        base = implementation;
        emit ImplementationSelected(implementation);
    }

    function _validateSelector(bytes4 selector) internal pure virtual;

    // A fallback alone can accept the initializer without producing a governance instance.
    function _checkTarget(address instance, IInstance implementation) private view {
        require(address(IInstance(instance).base()) == address(implementation), "Invalid clone target");
    }

    function _createInstance(bytes memory initialization) internal returns (address instance) {
        IInstance implementation = base;
        instance = address(new GovernanceProxy(implementation, initialization));
        _checkTarget(instance, implementation);
        emit InstanceCreated(IInstance(instance));
    }

    function newInstance(IInstance implementation, bytes calldata initialization, uint256 salt)
        external
        returns (address instance)
    {
        require(address(implementation) == address(base), "Unregistered implementation");
        _validateSelector(bytes4(initialization));
        instance = address(new GovernanceProxy{salt: bytes32(salt)}(implementation, initialization));
        _checkTarget(instance, implementation);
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
