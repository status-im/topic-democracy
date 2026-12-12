// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import "./Instance.sol";
import "./PrototypeRegistry.sol";


/**
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH) 
 * @notice creates Instance and registry for updates and extensions
 */
contract InstanceFactory is PrototypeRegistry {

    InstanceAbstract public base;

    event InstanceCreated(InstanceAbstract instance);

    constructor(InstanceAbstract _base, InstanceAbstract _init, InstanceAbstract _emergency) {
        base = _base;
        newPrototype(_base, _init, _emergency);
    }

    /// @dev Handle ERC-165 probes without invoking the instance-creating fallback.
    function supportsInterface(bytes4 interfaceId) public pure virtual returns (bool) {
        return interfaceId == this.supportsInterface.selector;
    }

    /** 
     * @notice creates instance, passing msg.data to Instance constructor that delegatecalls to init 
     * @dev should be the same method signature of `init` function 
     */
     
    fallback() 
        external 
    {
        defaultCreate();
    }

    function newInstance(
        InstanceAbstract _base,
        InstanceAbstract _init,
        bytes memory _data,
        uint256 _salt
    ) public returns (Instance createdContract) {
        validateCreation(_base, _init, bytes4(_data));
        bool failed;
        bytes memory _code = abi.encodePacked(type(Instance).creationCode, abi.encode(_base,_init,_data));
        assembly {
            createdContract := create2(0, add(_code, 0x20), mload(_code), _salt) //deploy
            failed := iszero(extcodesize(createdContract))
        }
        require(!failed, "deploy failed");
    }

    function updateBase(
        InstanceAbstract _base,
        InstanceAbstract _init,
        InstanceAbstract _emergency,
        bool upgradable,
        bool downgradable
    ) 
        external 
        onlyController
    {
        newPrototype(_base, _init, _emergency);
        if (upgradable) {
            setUpgradable(base, _base, true);
        }
        if (downgradable) {
            setUpgradable(_base, base, true);
        }
        base = _base;
    }

    function clearPrototype(InstanceAbstract _base) internal override {
        require(address(_base) != address(base), "Active prototype");
        super.clearPrototype(_base);
    }

    // The generic factory also supports instances without an initializer.
    function validateCreation(InstanceAbstract, InstanceAbstract, bytes4) internal view virtual {}

    /**
     * @notice creates instance, passing msg.data to Instance constructor that delegatecalls to init 
     * @dev should be the same method signature of `init` function 
     */
    function defaultCreate()
        internal returns (Instance instance)
    {
        InstanceAbstract init = prototypes[address(base)].init;
        validateCreation(base, init, msg.sig);
        instance = new Instance(base, init, msg.data);
        emit InstanceCreated(instance);
    }
}

/// @dev Typed factories require a registered pair and an actual initialization call.
abstract contract InitializedInstanceFactory is InstanceFactory {
    function newPrototype(InstanceAbstract _base, InstanceAbstract _init, InstanceAbstract _emergency) internal override {
        requireCode(_base, _init);
        super.newPrototype(_base, _init, _emergency);
    }

    function validateCreation(InstanceAbstract _base, InstanceAbstract _init, bytes4 selector) internal view override {
        requireCode(_base, _init);
        require(address(prototypes[address(_base)].init) == address(_init), "Unregistered initializer");
        validateSelector(selector);
    }

    function requireCode(InstanceAbstract _base, InstanceAbstract _init) private view {
        require(address(_base).code.length != 0, "Invalid base");
        require(address(_init).code.length != 0, "Invalid initializer");
    }

    function validateSelector(bytes4 selector) internal pure virtual;
}
