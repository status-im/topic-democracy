// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Controlled} from "../../common/Controlled.sol";
import {GovernanceInstance} from "../../deploy/GovernanceInstance.sol";
import {IDelegation} from "./IDelegation.sol";

/// @notice Stores checkpointed delegation choices for one topic. Unset choices resolve in the parent.
contract Delegation is GovernanceInstance, Controlled, IDelegation {
    struct DelegateSet {
        uint96 fromBlock;
        address to;
    }

    IDelegation public parentDelegation;
    mapping(address => DelegateSet[]) public delegations;

    function initialize(IDelegation parent, address payable initialController, address defaultDelegate)
        external
        onlyDuringConstruction
    {
        if (address(parent) != address(0)) parentDelegation = parent;
        if (initialController != address(0)) controller = initialController;
        if (defaultDelegate != address(0)) _setDelegate(address(0), defaultDelegate);
    }

    function delegate(address to) external override {
        _setDelegate(msg.sender, to);
    }

    /// @notice Sets the default used when a delegation chain reaches address zero.
    function setDefaultDelegate(address defaultDelegate) external onlyController {
        _setDelegate(address(0), defaultDelegate);
    }

    function _setDelegate(address who, address to) private {
        require(block.number <= type(uint96).max, "Checkpoint block overflow");
        delegations[who].push(DelegateSet(uint96(block.number), to));
        emit Delegate(who, to);
    }

    function delegatedTo(address who) external view override returns (address) {
        return delegatedToAt(who, block.number);
    }

    function delegatedToAt(address who, uint256 atBlock) public view override returns (address) {
        address choice = _localChoiceAt(delegations[who], atBlock);
        if (choice != address(0)) return choice;
        IDelegation parent = parentDelegation;
        return address(parent) == address(0) ? address(0) : parent.delegatedToAt(who, atBlock);
    }

    function _localChoiceAt(DelegateSet[] storage history, uint256 atBlock) private view returns (address) {
        uint256 count = history.length;
        if (count == 0) return address(0);
        uint256 last = count - 1;
        DelegateSet memory latest = history[last];
        if (atBlock >= latest.fromBlock) return latest.to;
        if (atBlock < history[0].fromBlock) return address(0);

        // The first checkpoint qualifies and the newest does not. Find the last qualifying checkpoint.
        uint256 first;
        while (first + 1 < last) {
            uint256 mid = first + (last - first) / 2;
            if (history[mid].fromBlock <= atBlock) first = mid;
            else last = mid;
        }
        return history[first].to;
    }
}
