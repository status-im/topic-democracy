// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import "./DelegationAbstract.sol";

/**
 * @title DelegationInit
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 * @notice Initialization Model for Delegation. Is library of functions to initialize instance as Delegation.
 */
contract DelegationInit is DelegationAbstract {

    modifier notInModel { //avoids control of Init contract
        require(address(parentDelegation) == address(0), "Bad call"); 
        _;
    }

    modifier notImplemented {
        if(address(base) == address(0)) revert("Wrong model");
        _;
    }

    /**
     * @notice Constructor of the model
     */
    constructor() {
        parentDelegation = Delegation(address(type(uint160).max)); //avoids calling create delegation within the Init contract.
    }

    /**
     * @notice Creates a new Delegation with parent as `_parentDelegation` 
     * @param _parentDelegation lookup delegation of unset users
     */
    function createDelegation(Delegation _parentDelegation) external notInModel { 
        parentDelegation = _parentDelegation;
    }

    /**
     * @notice Creates a new Delegation with `_parentDelegation` as default delegation.
     */
    function createDelegation(
        Delegation _parentDelegation, 
        address payable _controller, 
        address _defaultDelegate
    ) external notInModel {
        controller = _controller; 
        parentDelegation = _parentDelegation;
        if (_defaultDelegate != address(0)) updateDelegate(address(0), _defaultDelegate);
    }
    
    function delegate(address) override external notImplemented {}
    function delegatedTo(address) override external view notImplemented returns (address) {}  
    function delegatedToAt(address,uint) override external view notImplemented returns (address) {}
    
}
