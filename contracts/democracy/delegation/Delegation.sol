// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC1167} from "../../deploy/ERC1167.sol";
import {Controlled} from "../../common/Controlled.sol";
import {GovernanceInstance} from "../../deploy/GovernanceInstance.sol";
import {IDelegation, IDefaultChain, IDelegationLevels} from "./IDelegation.sol";

/// @notice Personal choices inherit from the nearest topic. Defaults run from the root to this topic.
contract Delegation is GovernanceInstance, Controlled, IDelegation, IDefaultChain, IDelegationLevels {
    bytes4 private constant LEGACY_DELEGATIONS_SELECTOR = 0x223fae09; // delegations(address,uint256)
    uint256 private constant CHECKPOINT_GAS = 30_000;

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
        address[] bridgeDefaults;
        bool[] bridgeDefaultRead;
        bool[] bridgeDefaultKnown;
        uint256[] bridgeLevels;
        uint256 bridgeCount;
    }

    // A legacy override changes the starting point but still forwards the earlier links.
    // Record which chains already share a tail so a later default cannot join them twice.
    struct DefaultChains {
        address[] names;
        uint256[] tails;
        IDefaultChain prefix;
        uint256 atBlock;
    }

    struct ComposeState {
        DefaultChains chains;
        uint256 query;
        uint256 tail;
        uint256 atBlock;
        address knownHead;
    }

    function initialize(IDelegation parent, address payable initialController, address defaultDelegate)
        external
        onlyDuringConstruction
    {
        if (address(parent) != address(0)) _configureParent(parent);
        if (initialController != address(0)) controller = initialController;
        if (defaultDelegate != address(0)) _setDelegate(address(0), defaultDelegate);
    }

    /// @dev Reset preview is an independent one-function extension, so its ERC-165 ID is its
    /// selector. The current IDefaultChain ID includes defaultTailAt. The earlier two-function
    /// ID alone cannot tell a child whether two disconnected default paths share a tail.
    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == this.supportsInterface.selector || id == type(IDelegation).interfaceId
            || id == type(IDefaultChain).interfaceId || id == type(IDelegationLevels).interfaceId
            || id == this.delegatedToAfterReset.selector;
    }

    /// @dev Optional probes copy one word and forward at most 30,000 gas. Running out of gas
    /// looks like a missing method. A failed ERC-165 check skips that capability and a failed
    /// parentDelegation() probe stops ancestor discovery, even if delegatedToAt still works.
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
        path.bridges = new IDelegation[](0);
        path.bridgeDefaults = new address[](0);
        path.bridgeDefaultRead = new bool[](0);
        path.bridgeDefaultKnown = new bool[](0);
        path.bridgeLevels = new uint256[](0);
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
                    if (who != address(0)) {
                        choice = parent.delegatedToAt(who, atBlock);
                        if (choice != address(0)) return (choice, path);
                    }
                    // The forwarded read already exhausted personal choices above this point.
                    defaultsOnly = true;
                    who = address(0);
                }
                if (address(source) == address(0)) {
                    path = _collectLegacy(path, parent, source, 0);
                    break;
                }
                // Keep every legacy level between this bridge and its native source.
                path = _collectLegacy(path, parent, source, level);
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

    function _collectLegacy(
        DefaultPath memory path,
        IDelegation topic,
        IDefaultChain source,
        uint256 level
    )
        private
        view
        returns (DefaultPath memory)
    {
        while (address(topic) != address(0) && address(topic) != address(source)) {
            path = _appendBridge(path, topic, level);
            uint256 word = _probe(topic, abi.encodeWithSelector(this.parentDelegation.selector));
            if (word == 0 || word > type(uint160).max || word == _probe(topic, hex"ffffffff")) break;
            topic = IDelegation(address(uint160(word)));
        }
        return path;
    }

    function _appendBridge(DefaultPath memory path, IDelegation bridge, uint256 level)
        private
        pure
        returns (DefaultPath memory)
    {
        uint256 count = path.bridgeCount;
        if (count == path.bridges.length) {
            uint256 capacity = count == 0 ? 1 : count * 2;
            IDelegation[] memory bridges = new IDelegation[](capacity);
            address[] memory defaults = new address[](capacity);
            bool[] memory defaultRead = new bool[](capacity);
            bool[] memory defaultKnown = new bool[](capacity);
            uint256[] memory levels = new uint256[](capacity);
            for (uint256 i; i < count; ++i) {
                bridges[i] = path.bridges[i];
                defaults[i] = path.bridgeDefaults[i];
                defaultRead[i] = path.bridgeDefaultRead[i];
                defaultKnown[i] = path.bridgeDefaultKnown[i];
                levels[i] = path.bridgeLevels[i];
            }
            path.bridges = bridges;
            path.bridgeDefaults = defaults;
            path.bridgeDefaultRead = defaultRead;
            path.bridgeDefaultKnown = defaultKnown;
            path.bridgeLevels = levels;
        }
        path.bridges[count] = bridge;
        path.bridgeLevels[count] = level;
        path.bridgeCount = count + 1;
        return path;
    }

    function _bridgeDefaultAt(DefaultPath memory path, uint256 index, uint256 atBlock)
        private
        view
        returns (address defaultDelegate, bool known)
    {
        if (!path.bridgeDefaultRead[index]) {
            (address value, bool available) = _legacyDefaultAt(path.bridges[index], atBlock);
            path.bridgeDefaultRead[index] = true;
            if (available) {
                path.bridgeDefaults[index] = value;
                path.bridgeDefaultKnown[index] = true;
            }
        }
        return (path.bridgeDefaults[index], path.bridgeDefaultKnown[index]);
    }

    /// @dev Historical Delegation contracts expose their local checkpoints through the public
    /// `delegations(address,uint256)` getter. Read that state directly so an unset legacy default
    /// does not recursively forward through every ancestor just to discover that it is unset.
    function _legacyDefaultAt(IDelegation bridge, uint256 atBlock)
        private
        view
        returns (address defaultDelegate, bool available)
    {
        (bool supported, bool present, uint96 fromBlock, address to) = _legacyCheckpointAt(bridge, 0);
        if (!supported) return (bridge.delegatedToAt(address(0), atBlock), true);
        if (!present || atBlock < fromBlock) return (address(0), true);

        uint256 low;
        uint256 high = 1;
        while (true) {
            (supported, present, fromBlock, to) = _legacyCheckpointAt(bridge, high);
            if (!supported) return (bridge.delegatedToAt(address(0), atBlock), true);
            if (!present || fromBlock > atBlock) break;
            low = high;
            if (high > type(uint256).max / 2) return (bridge.delegatedToAt(address(0), atBlock), true);
            high *= 2;
        }

        while (low + 1 < high) {
            uint256 mid = low + (high - low) / 2;
            (supported, present, fromBlock,) = _legacyCheckpointAt(bridge, mid);
            if (!supported) return (bridge.delegatedToAt(address(0), atBlock), true);
            if (present && fromBlock <= atBlock) low = mid;
            else high = mid;
        }

        (supported, present,, defaultDelegate) = _legacyCheckpointAt(bridge, low);
        if (!supported) return (bridge.delegatedToAt(address(0), atBlock), true);
        return (present ? defaultDelegate : address(0), true);
    }

    function _legacyCheckpointAt(IDelegation bridge, uint256 index)
        private
        view
        returns (bool supported, bool present, uint96 fromBlock, address to)
    {
        bytes memory data = abi.encodeWithSelector(LEGACY_DELEGATIONS_SELECTOR, address(0), index);
        uint256 beforeCall = gasleft();
        (bool ok, bytes memory result) = address(bridge).staticcall{gas: CHECKPOINT_GAS}(data);
        if (ok && result.length == 64) {
            (fromBlock, to) = abi.decode(result, (uint96, address));
            return (true, true, fromBlock, to);
        }
        // The generated array getter can revert without data past the end. Only accept
        // that after reading checkpoint zero. Keep the fallback if the call could have
        // exhausted either the explicit gas budget or the smaller EIP-150 allowance.
        if (!ok && result.length == 0 && index != 0) {
            uint256 remaining = gasleft();
            if (beforeCall - remaining < CHECKPOINT_GAS && remaining > beforeCall / 64) {
                return (true, false, 0, address(0));
            }
        }
        if (!ok && result.length == 36) {
            bytes4 selector;
            uint256 panicCode;
            assembly ("memory-safe") {
                selector := mload(add(result, 32))
                panicCode := mload(add(result, 36))
            }
            // An explicit array access can also signal an absent checkpoint with Panic(0x32).
            if (selector == 0x4e487b71 && panicCode == 0x32) return (true, false, 0, address(0));
        }
        return (false, false, 0, address(0));
    }

    function isDefaultAt(address who, uint256 atBlock) external view override returns (bool) {
        if (who == address(0)) return false;
        (, DefaultPath memory path) = _collect(address(0), atBlock, true);
        if (_contains(path, path.entries.length, who, atBlock)) return true;
        for (uint256 i; i < path.bridgeCount; ++i) {
            (address defaultDelegate, bool known) = _bridgeDefaultAt(path, i, atBlock);
            if (known && defaultDelegate == who) return true;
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
    /// default as its key. Index zero denotes an empty chain. _compose keeps fewer than half
    /// the remaining slots occupied, so a linear probe always finds a key or an empty slot.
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
        (address head, bool known) = _bridgeDefaultAt(path, 0, atBlock);
        if (!known) head = address(0);
        if (head != who && !_contains(path, path.entries.length, who, atBlock)) {
            bool found;
            for (uint256 i = 1; i < path.bridgeCount; ++i) {
                (address legacyDefault, bool bridgeKnown) = _bridgeDefaultAt(path, i, atBlock);
                if (bridgeKnown && legacyDefault == who) {
                    found = true;
                    break;
                }
            }
            if (!found) return (address(0), false);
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
        // entries[0] stays empty. Each other entry and each bridge contributes at most one
        // key, plus the query and the prefix tail. For n = entries.length + bridgeCount,
        // that is at most n + 1 keys in 2n + 3 usable slots (slot zero is reserved).
        uint256 size = 2 * (path.entries.length + path.bridgeCount) + 4;
        DefaultChains memory chains = DefaultChains(new address[](size), new uint256[](size), path.prefix, atBlock);
        ComposeState memory state =
            ComposeState(chains, who == address(0) ? 0 : _node(chains, who), _node(chains, address(0)), atBlock, knownHead);
        for (uint256 i; i < path.entries.length; ++i) {
            address candidate = path.entries[i];
            if (candidate != address(0)) {
                uint256 end = _tail(state.chains, _node(state.chains, candidate));
                if (end != state.tail) {
                    if (state.tail == state.query) next = candidate;
                    if (state.tail != 0) state.chains.tails[state.tail] = end;
                    state.tail = end;
                }
            }
            address bridgeNext = _appendBridges(path, state, i);
            if (bridgeNext != address(0)) next = bridgeNext;
        }
        atTail = state.tail == state.query;
        terminal = state.chains.names[state.query == 0 ? state.tail : _tail(state.chains, state.query)];
    }

    function _appendBridges(DefaultPath memory path, ComposeState memory state, uint256 level)
        private
        view
        returns (address next)
    {
        bool first = true;
        for (uint256 i; i < path.bridgeCount; ++i) {
            if (path.bridgeLevels[i] != level || address(path.bridges[i]) == address(0)) continue;
            (address bridgeDefault, bool known) = _bridgeDefaultAt(path, i, state.atBlock);
            if (!known || bridgeDefault == address(0)) continue;
            address start = i == 0 && state.knownHead != address(0) ? state.knownHead : bridgeDefault;
            uint256 end = _tail(state.chains, _node(state.chains, start));
            if (first) {
                // The nearest legacy parent can override the inherited chain start.
                state.tail = end;
                if (state.query == 0) next = start;
                first = false;
            } else if (end != state.tail) {
                if (state.tail == state.query) next = start;
                if (state.tail != 0) state.chains.tails[state.tail] = end;
                state.tail = end;
            }
        }
    }

    function _inheritedAt(address who, uint256 atBlock) private view returns (address next, bool atTail) {
        (address choice, DefaultPath memory path) = _collect(who, atBlock, false);
        if (choice != address(0)) return (choice, false);
        if (path.bridgeCount != 0) return _mixedStep(path, who, atBlock);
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
