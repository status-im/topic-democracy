// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import "../../deploy/InstanceFactory.sol";
import "./DelegationAbstract.sol";

/**
 * @title DelegationFactory
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 * @dev Creates initialized delegation instances.
 */
contract DelegationFactory is TypedInstanceFactory {

    constructor(DelegationAbstract _base, DelegationAbstract _init)
        TypedInstanceFactory(_base, _init)
    { }

    function createDelegation(
        Delegation /*_parent*/
    ) 
        external 
        returns (DelegationAbstract instance)
    {
        return DelegationAbstract(address(defaultCreate()));
    }

    function createDelegation(
        Delegation /*_parent*/,
        address /*_controller*/,
        address /*_defaultDelegate*/
    ) 
        external 
        returns (DelegationAbstract instance)
    {
        return DelegationAbstract(address(defaultCreate()));
    }
    

}
