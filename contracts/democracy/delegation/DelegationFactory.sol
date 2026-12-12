// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceInstanceFactory} from "../../deploy/GovernanceInstanceFactory.sol";
import {Delegation} from "./Delegation.sol";
import {IDelegation} from "./IDelegation.sol";

/// @notice Creates a fixed-target delegation and initializes its trust settings atomically.
contract DelegationFactory is GovernanceInstanceFactory {
    constructor(Delegation implementation) GovernanceInstanceFactory(implementation) {}

    function _validateSelector(bytes4 selector) internal pure override {
        require(selector == Delegation.initialize.selector, "Invalid delegation initializer");
    }

    function createDelegation(IDelegation parent) external returns (Delegation) {
        return createDelegation(parent, address(0), address(0));
    }

    function createDelegation(IDelegation parent, address initialController, address defaultDelegate)
        public
        returns (Delegation)
    {
        bytes memory data = abi.encodeCall(Delegation.initialize, (parent, payable(initialController), defaultDelegate));
        return Delegation(_createInstance(data));
    }
}
