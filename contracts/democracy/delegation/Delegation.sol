// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Controlled} from "../../common/Controlled.sol";
import {GovernanceInstance} from "../../deploy/GovernanceInstance.sol";
import {IDelegation, IDefaultChain} from "./IDelegation.sol";

/// @notice Personal choices inherit from the nearest topic. Defaults run from the root to this topic.
contract Delegation is GovernanceInstance, Controlled, IDelegation, IDefaultChain {
    struct DelegateSet {
        uint96 fromBlock;
        address to;
    }

    IDelegation public parentDelegation;
    bool private parentHasDefaultChain;
    mapping(address => DelegateSet[]) public delegations;

    function initialize(IDelegation parent, address payable initialController, address defaultDelegate)
        external
        onlyDuringConstruction
    {
        if (address(parent) != address(0)) {
            parentDelegation = parent;
            // Pin support once. A failed historical read must never change the order of defaults.
            (bool ok, bytes memory data) = address(parent).staticcall{gas: 30_000}(
                abi.encodeCall(Delegation.supportsInterface, (type(IDefaultChain).interfaceId))
            );
            parentHasDefaultChain = ok && data.length == 32 && abi.decode(data, (uint256)) == 1;
        }
        if (initialController != address(0)) controller = initialController;
        if (defaultDelegate != address(0)) _setDelegate(address(0), defaultDelegate);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == this.supportsInterface.selector || id == type(IDelegation).interfaceId
            || id == type(IDefaultChain).interfaceId;
    }

    function delegate(address to) external override {
        _setDelegate(msg.sender, to);
    }

    /// @notice Append this topic's default after inherited defaults. Zero removes the local entry.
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
        (address next,) = delegationStepAt(who, atBlock);
        return next;
    }

    /// @dev Pass the end of the default chain to children during the same lookup.
    /// Otherwise every topic would have to search all its ancestors again for each passive holder.
    function delegationStepAt(address who, uint256 atBlock) public view override returns (address next, bool atTail) {
        if (who != address(0)) {
            address choice = _localChoiceAt(delegations[who], atBlock);
            if (choice != address(0)) return (choice, false);
        }
        return _inheritedAt(who, atBlock);
    }

    /// @notice Preview the first hop after this account clears its local choice.
    function delegatedToAfterReset(address who) external view returns (address) {
        (address next,) = _inheritedAt(who, block.number);
        return next;
    }

    function isDefaultAt(address who, uint256 atBlock) external view override returns (bool) {
        if (who == address(0)) return false;
        return _localChoiceAt(delegations[address(0)], atBlock) == who || _parentDefaultAt(who, atBlock);
    }

    function _parentDefaultAt(address who, uint256 atBlock) private view returns (bool) {
        IDelegation parent = parentDelegation;
        if (address(parent) == address(0)) return false;
        if (parentHasDefaultChain) return IDefaultChain(address(parent)).isDefaultAt(who, atBlock);
        // An IDelegation-only source exposes one effective default.
        return parent.delegatedToAt(address(0), atBlock) == who;
    }

    function _inheritedAt(address who, uint256 atBlock) private view returns (address next, bool atTail) {
        IDelegation parent = parentDelegation;
        if (address(parent) == address(0)) {
            atTail = who == address(0);
        } else if (parentHasDefaultChain) {
            (next, atTail) = IDefaultChain(address(parent)).delegationStepAt(who, atBlock);
        } else {
            next = parent.delegatedToAt(who, atBlock);
            atTail = next == address(0) && (who == address(0) || _parentDefaultAt(who, atBlock));
        }
        if (next != address(0)) return (next, false);

        // Address zero starts an empty chain. Extend only its final link, skipping
        // repeated defaults so A, B, A, C cannot strand C behind a cycle.
        address local = _localChoiceAt(delegations[address(0)], atBlock);
        if (local == address(0)) return (address(0), atTail);
        if (who == local) return (address(0), true);
        if (atTail && (who == address(0) || !_parentDefaultAt(local, atBlock))) return (local, false);
        return (address(0), atTail);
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
