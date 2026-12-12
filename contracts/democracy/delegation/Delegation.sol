// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Controlled} from "../../common/Controlled.sol";
import {GovernanceInstance} from "../../deploy/GovernanceInstance.sol";
import {IDelegation, IDefaultChain, IDelegationLevels} from "./IDelegation.sol";

/// @notice Personal choices inherit from the nearest topic. Defaults run from the root to this topic.
contract Delegation is GovernanceInstance, Controlled, IDelegation, IDefaultChain, IDelegationLevels {
    struct DelegateSet {
        uint96 fromBlock;
        address to;
    }

    IDelegation public parentDelegation;
    // Keep the common parent lookup in one slot. Only legacy boundaries need another read.
    uint64 public override parentLevels;
    bool private hasDefaultSource;
    mapping(address => DelegateSet[]) public delegations;
    IDefaultChain private inheritedDefaults;

    struct DefaultPath {
        address[] entries;
        IDefaultChain prefix;
        uint256 first;
    }

    function initialize(IDelegation parent, address payable initialController, address defaultDelegate)
        external
        onlyDuringConstruction
    {
        if (address(parent) != address(0)) _configureParent(parent);
        if (initialController != address(0)) controller = initialController;
        if (defaultDelegate != address(0)) _setDelegate(address(0), defaultDelegate);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == this.supportsInterface.selector || id == type(IDelegation).interfaceId
            || id == type(IDefaultChain).interfaceId || id == type(IDelegationLevels).interfaceId
            || id == this.delegatedToAfterReset.selector;
    }

    /// @dev Only copy one word from a capability or topology probe. Missing methods are optional here.
    function _probe(IDelegation target, bytes memory data) private view returns (uint256 value) {
        assembly ("memory-safe") {
            let ok := staticcall(30000, target, add(data, 32), mload(data), 0, 32)
            value := mload(0)
            if iszero(and(ok, eq(returndatasize(), 32))) { value := not(0) }
        }
    }

    function _supports(IDelegation target, bytes4 id) private view returns (bool) {
        return _probe(target, abi.encodeCall(Delegation.supportsInterface, (id))) == 1;
    }

    /// @dev Pin capabilities once. Follow only topic parents, stopping at a missing or cyclic link.
    function _configureParent(IDelegation parent) private {
        parentDelegation = parent;
        IDelegation topic = parent;
        for (uint256 span = 1;; span *= 2) {
            IDelegation checkpoint = topic;
            for (uint256 i; i < span; ++i) {
                if (
                    _supports(topic, this.supportsInterface.selector)
                        && _probe(topic, abi.encodeCall(Delegation.supportsInterface, (0xffffffff))) == 0
                ) {
                    if (_supports(topic, type(IDelegationLevels).interfaceId)) {
                        parentLevels = IDelegationLevels(address(topic)).parentLevels() + 1;
                        if (address(topic) != address(parent)) {
                            hasDefaultSource = true;
                            inheritedDefaults = IDefaultChain(address(topic));
                        }
                        return;
                    }
                    if (_supports(topic, type(IDefaultChain).interfaceId)) {
                        hasDefaultSource = true;
                        inheritedDefaults = IDefaultChain(address(topic));
                        return;
                    }
                }
                uint256 word = _probe(topic, abi.encodeWithSelector(this.parentDelegation.selector));
                if (word == 0 || word > type(uint160).max) return;
                topic = IDelegation(address(uint160(word)));
                if (address(topic) == address(checkpoint)) return;
            }
        }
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

    function delegationStepAt(address who, uint256 atBlock) public view override returns (address next, bool atTail) {
        if (who != address(0)) {
            address choice = _localChoiceAt(delegations[who], atBlock);
            if (choice != address(0)) return (choice, false);
        }
        return _inheritedAt(who, atBlock);
    }

    /// @notice Preview a personal reset, or removal of this topic's default for address zero.
    function delegatedToAfterReset(address who) external view returns (address) {
        if (who == address(0)) {
            IDelegation parent = parentDelegation;
            return address(parent) == address(0) ? address(0) : parent.delegatedToAt(who, block.number);
        }
        (address next,) = _inheritedAt(who, block.number);
        return next;
    }

    function localChoicesAt(address who, uint256 atBlock)
        external
        view
        override
        returns (address personal, address localDefault, IDelegation parent, IDefaultChain source)
    {
        if (who != address(0)) personal = _localChoiceAt(delegations[who], atBlock);
        if (personal == address(0)) localDefault = _localChoiceAt(delegations[address(0)], atBlock);
        parent = parentDelegation;
        if (hasDefaultSource) source = inheritedDefaults;
    }

    /// @dev Read each native level once, saving the defaults in root-to-leaf order. A nonzero
    /// answer from a legacy parent already includes personal choices and inherited successors.
    function _collect(address who, uint256 atBlock, bool defaultsOnly)
        private
        view
        returns (address choice, DefaultPath memory path)
    {
        uint256 level = parentLevels;
        path.entries = new address[](level + 2);
        path.entries[level + 1] = _localChoiceAt(delegations[address(0)], atBlock);
        IDelegation parent = parentDelegation;
        IDefaultChain source;
        if (hasDefaultSource) source = inheritedDefaults;
        address[] memory heads;
        while (address(parent) != address(0)) {
            if (address(parent) == address(source)) {
                path.prefix = source;
                break;
            }
            if (level == 0 || address(source) != address(0)) {
                if (!defaultsOnly) {
                    choice = parent.delegatedToAt(who, atBlock);
                    if (choice != address(0) || who == address(0)) return (choice, path);
                    // The forwarded read already exhausted personal choices above this point.
                    defaultsOnly = true;
                    who = address(0);
                }
                address head = parent.delegatedToAt(address(0), atBlock);
                if (head == address(0)) break;
                if (address(source) == address(0)) {
                    path.entries[0] = head;
                    break;
                }
                if (heads.length == 0) heads = new address[](level + 1);
                heads[level] = head;
                if (level == 0) {
                    path.prefix = source;
                    break;
                }
                parent = IDelegation(address(source));
            }
            (choice, path.entries[level], parent, source) =
                IDelegationLevels(address(parent)).localChoicesAt(who, atBlock);
            if (choice != address(0)) return (choice, path);
            --level;
        }
        // A legacy override may start partway along a forwarded chain. Only an unrelated head
        // replaces the earlier defaults. Keep repeated names for the first-occurrence check.
        for (uint256 i; i < heads.length; ++i) {
            if (heads[i] != address(0) && !_contains(path, i + 1, heads[i], atBlock)) {
                path.first = i;
                path.prefix = IDefaultChain(address(0));
                path.entries[i] = heads[i];
            }
        }
    }

    function isDefaultAt(address who, uint256 atBlock) external view override returns (bool) {
        if (who == address(0)) return false;
        (, DefaultPath memory path) = _collect(address(0), atBlock, true);
        return _contains(path, path.entries.length, who, atBlock);
    }

    function _contains(DefaultPath memory path, uint256 end, address who, uint256 atBlock) private view returns (bool) {
        for (uint256 i = path.first; i < end; ++i) {
            if (path.entries[i] == who) return true;
        }
        return address(path.prefix) != address(0) && path.prefix.isDefaultAt(who, atBlock);
    }

    function _inheritedAt(address who, uint256 atBlock) private view returns (address next, bool atTail) {
        (address choice, DefaultPath memory path) = _collect(who, atBlock, false);
        if (choice != address(0)) return (choice, false);
        atTail = who == address(0);
        if (address(path.prefix) != address(0)) {
            (next, atTail) = path.prefix.delegationStepAt(who, atBlock);
            if (next != address(0)) return (next, false);
        }
        for (uint256 i = path.first; i < path.entries.length; ++i) {
            address candidate = path.entries[i];
            if (candidate == address(0)) continue;
            if (candidate == who) atTail = true;
            else if (atTail && !_contains(path, i, candidate, atBlock)) return (candidate, false);
        }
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
