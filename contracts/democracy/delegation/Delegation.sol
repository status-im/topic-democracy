// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC1167} from "../../deploy/ERC1167.sol";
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
        IDelegation[] bridges;
    }

    // A legacy override changes the starting point but still forwards the earlier links.
    // Record which chains already share a tail so a later default cannot join them twice.
    struct DefaultChains {
        address[] names;
        uint256[] tails;
        IDefaultChain prefix;
        uint256 atBlock;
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

    /// @dev Pin capabilities once. A missing ancestor would freeze an incomplete default chain.
    function _configureParent(IDelegation parent) private {
        parentDelegation = parent;
        IDelegation topic = parent;
        for (uint256 span = 1;; span *= 2) {
            IDelegation checkpoint = topic;
            for (uint256 i; i < span; ++i) {
                ERC1167.requireCode(address(topic));
                if (_pinSource(topic)) return;
                uint256 word = _probe(topic, abi.encodeWithSelector(this.parentDelegation.selector));
                // An old contract with a permissive fallback can return the same word for every selector.
                if (word == 0 || word > type(uint160).max || word == _probe(topic, hex"ffffffff")) return;
                topic = IDelegation(address(uint160(word)));
                require(address(topic) != address(checkpoint), "Cyclic topic hierarchy");
            }
        }
    }

    function _pinSource(IDelegation topic) private returns (bool) {
        if (
            !_supports(topic, this.supportsInterface.selector)
                || _probe(topic, abi.encodeCall(Delegation.supportsInterface, (0xffffffff))) != 0
        ) return false;

        if (_supports(topic, type(IDelegationLevels).interfaceId)) {
            parentLevels = IDelegationLevels(address(topic)).parentLevels() + 1;
            if (address(topic) == address(parentDelegation)) return true;
        } else if (!_supports(topic, type(IDefaultChain).interfaceId)) {
            return false;
        }
        hasDefaultSource = true;
        inheritedDefaults = IDefaultChain(address(topic));
        return true;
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
        IDefaultChain source = IDefaultChain(address(0));
        if (hasDefaultSource) source = inheritedDefaults;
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
                if (address(source) == address(0)) {
                    path.entries[0] = parent.delegatedToAt(address(0), atBlock);
                    break;
                }
                // Defer legacy head reads. Most holders never appear in the default chain.
                if (path.bridges.length == 0) path.bridges = new IDelegation[](level + 1);
                path.bridges[level] = parent;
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
    }

    function isDefaultAt(address who, uint256 atBlock) external view override returns (bool) {
        if (who == address(0)) return false;
        (, DefaultPath memory path) = _collect(address(0), atBlock, true);
        if (_contains(path, path.entries.length, who, atBlock)) return true;
        for (uint256 i; i < path.bridges.length; ++i) {
            IDelegation bridge = path.bridges[i];
            if (address(bridge) != address(0) && bridge.delegatedToAt(address(0), atBlock) == who) return true;
        }
        return false;
    }

    function _contains(DefaultPath memory path, uint256 end, address who, uint256 atBlock) private view returns (bool) {
        for (uint256 i; i < end; ++i) {
            if (path.entries[i] == who) return true;
        }
        return address(path.prefix) != address(0) && path.prefix.isDefaultAt(who, atBlock);
    }

    /// @dev A parent can retain several disconnected sequences. Use each sequence's last
    /// default as its key. Index zero denotes an empty chain.
    function _node(DefaultChains memory chains, address name) private view returns (uint256 index) {
        if (address(chains.prefix) != address(0)) name = chains.prefix.defaultTailAt(name, chains.atBlock);
        if (name == address(0)) return 0;
        index = 1 + uint256(keccak256(abi.encode(name))) % (chains.names.length - 1);
        while (chains.names[index] != address(0) && chains.names[index] != name) {
            if (++index == chains.names.length) index = 1;
        }
        chains.names[index] = name;
    }

    function _tail(DefaultChains memory chains, uint256 node) private pure returns (uint256) {
        while (chains.tails[node] != 0) {
            uint256 next = chains.tails[node];
            if (chains.tails[next] != 0) chains.tails[node] = chains.tails[next];
            node = next;
        }
        return node;
    }

    /// @dev A legacy topic can replace A with X while still forwarding A → B. Adding A below
    /// X then connects X to the existing A → B chain. Adding B first must skip A to avoid a cycle.
    function _mixedStep(DefaultPath memory path, address who, uint256 atBlock) private view returns (address, bool) {
        uint256 last = path.bridges.length - 1;
        address head = path.bridges[last].delegatedToAt(address(0), atBlock);
        if (head != who && !_contains(path, path.entries.length, who, atBlock)) return (address(0), false);
        if (head == who) {
            // The legacy parent already returned zero for this account. If nothing new follows
            // it, no higher bridge can change its successor.
            uint256 i = last + 1;
            while (i < path.entries.length && (path.entries[i] == address(0) || path.entries[i] == who)) ++i;
            if (i == path.entries.length) return (address(0), true);
        }

        (address next, bool atTail,) = _compose(path, who, atBlock, head);
        return (next, atTail);
    }

    function defaultTailAt(address start, uint256 atBlock) external view override returns (address) {
        (, DefaultPath memory path) = _collect(address(0), atBlock, true);
        (,, address terminal) = _compose(path, start, atBlock, address(0));
        return terminal;
    }

    /// @dev Join distinct sequences, leaving personal choices out of structural membership.
    function _compose(DefaultPath memory path, address who, uint256 atBlock, address knownHead)
        private
        view
        returns (address next, bool atTail, address terminal)
    {
        // At most one native default and one legacy head per level, plus the queried account.
        uint256 size = 4 * path.entries.length + 4;
        DefaultChains memory chains = DefaultChains(new address[](size), new uint256[](size), path.prefix, atBlock);
        uint256 tail = _node(chains, address(0));
        uint256 query = who == address(0) ? 0 : _node(chains, who);
        for (uint256 i; i < path.entries.length; ++i) {
            address candidate = path.entries[i];
            if (candidate != address(0)) {
                uint256 end = _tail(chains, _node(chains, candidate));
                if (end != tail) {
                    if (tail == query) next = candidate;
                    if (tail != 0) chains.tails[tail] = end;
                    tail = end;
                }
            }
            if (i < path.bridges.length && address(path.bridges[i]) != address(0)) {
                address start = i + 1 == path.bridges.length && knownHead != address(0)
                    ? knownHead
                    : path.bridges[i].delegatedToAt(address(0), atBlock);
                tail = _tail(chains, _node(chains, start));
            }
        }
        atTail = tail == query;
        terminal = chains.names[query == 0 ? tail : _tail(chains, query)];
    }

    function _inheritedAt(address who, uint256 atBlock) private view returns (address next, bool atTail) {
        (address choice, DefaultPath memory path) = _collect(who, atBlock, false);
        if (choice != address(0)) return (choice, false);
        if (path.bridges.length != 0) return _mixedStep(path, who, atBlock);
        atTail = who == address(0);
        if (address(path.prefix) != address(0)) {
            (next,) = path.prefix.delegationStepAt(who, atBlock);
            if (next != address(0)) return (next, false);
            (next, atTail,) = _compose(path, who, atBlock, address(0));
            return (next, atTail);
        }
        for (uint256 i; i < path.entries.length; ++i) {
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
