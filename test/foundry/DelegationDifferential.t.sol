// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";
import {DelegationFactory} from "../../contracts/democracy/delegation/DelegationFactory.sol";
import {IDelegation} from "../../contracts/democracy/delegation/IDelegation.sol";

// Old topics used the nearest nonzero choice even for address zero.
contract LegacyCheckpoints {
    struct Choice {
        uint96 fromBlock;
        address to;
    }

    IDelegation public immutable parentDelegation;
    mapping(address => Choice[]) public delegations;

    constructor(IDelegation parent) {
        parentDelegation = parent;
    }

    function setDefaultDelegate(address to) external {
        delegations[address(0)].push(Choice(uint96(block.number), to));
    }

    function delegatedToAt(address who, uint256 atBlock) external view returns (address) {
        Choice[] storage history = delegations[who];
        for (uint256 i = history.length; i > 0; --i) {
            Choice memory choice = history[i - 1];
            if (choice.fromBlock > atBlock) continue;
            if (choice.to != address(0)) return choice.to;
            break;
        }
        return parentDelegation.delegatedToAt(who, atBlock);
    }
}

contract DelegationDifferentialTest is Test {
    struct Topic {
        IDelegation instance;
        uint256 parent;
        bool legacy;
    }

    // Nominees 1..4 double as indices. Zero holds the active head.
    struct Graph {
        uint256[5] next;
        bool[5] named;
    }

    function testClearedLegacyDefaultDoesNotReinsertTheRootAfterAnOverride() public {
        DelegationFactory factory = new DelegationFactory(new Delegation());
        Delegation root = factory.createDelegation(IDelegation(address(0)), address(this), address(1));
        LegacyCheckpoints older = new LegacyCheckpoints(root);
        older.setDefaultDelegate(address(2));
        LegacyCheckpoints newer = new LegacyCheckpoints(IDelegation(address(older)));
        newer.setDefaultDelegate(address(3));
        Delegation leaf = factory.createDelegation(IDelegation(address(newer)), address(this), address(4));

        uint256 beforeReset = vm.getBlockNumber();
        vm.roll(beforeReset + 1);
        older.setDefaultDelegate(address(0));
        assertEq(leaf.delegatedToAt(address(3), beforeReset), address(2));
        assertEq(leaf.delegatedTo(address(3)), address(4));
    }

    function testFuzzMixedDefaultHistory(uint256 seed) public {
        Topic[8] memory tree = _tree(seed);
        // Store the final inputs at each block independently of the contracts' checkpoint searches.
        uint256[8][6] memory snapshots;
        for (uint256 round; round < snapshots.length; ++round) {
            vm.roll(100 + round);
            for (uint256 i; i < tree.length; ++i) {
                seed = uint256(keccak256(abi.encode(seed)));
                // Leave gaps, including before the first write. Ensure a readable checkpoint
                // by the last round so an empty history cannot look like a missing getter.
                if (round + 1 < snapshots.length && seed % 3 == 0) {
                    if (round != 0) snapshots[round][i] = snapshots[round - 1][i];
                    continue;
                }
                Delegation topic = Delegation(address(tree[i].instance));
                if (seed % 2 == 0) topic.setDefaultDelegate(address(uint160((seed >> 8) % 5)));
                snapshots[round][i] = (seed >> 16) % 5;
                topic.setDefaultDelegate(address(uint160(snapshots[round][i])));
            }
        }

        uint256 past = seed % (snapshots.length - 1);
        _check(tree, 6, snapshots[past], 100 + past);
        _check(tree, 7, snapshots[past], 100 + past);
        _check(tree, 6, snapshots[5], 105);
    }

    function _tree(uint256 seed) private returns (Topic[8] memory tree) {
        DelegationFactory factory = new DelegationFactory(new Delegation());
        tree[0].instance = factory.createDelegation(IDelegation(address(0)), address(this), address(0));
        // Both leaves descend from legacy topic 1. Bias towards depth while allowing branches.
        for (uint256 i = 1; i < tree.length; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 parent = i - 1;
            if (i == 7) parent = 1 + seed % 5;
            else if (i > 2 && i < 6 && seed % 3 == 0) parent = 1 + (seed >> 8) % (i - 2);
            IDelegation ancestor = tree[parent].instance;
            bool legacy = i == 1 || (i < 6 && seed & 1 == 1);
            IDelegation instance = legacy
                ? IDelegation(address(new LegacyCheckpoints(ancestor)))
                : factory.createDelegation(ancestor, address(this), address(0));
            tree[i] = Topic(instance, parent, legacy);
        }
    }

    function _check(Topic[8] memory tree, uint256 leaf, uint256[8] memory defaults, uint256 atBlock) private view {
        Graph memory graph;
        _build(graph, tree, leaf, defaults);
        Delegation topic = Delegation(address(tree[leaf].instance));
        for (uint256 i; i < graph.next.length; ++i) {
            address who = address(uint160(i));
            (address next, bool atTail) = topic.delegationStepAt(who, atBlock);
            assertEq(next, address(uint160(graph.next[i])), "successor");
            assertEq(atTail, i == _end(graph, 0), "active tail");
            assertEq(topic.isDefaultAt(who, atBlock), graph.named[i], "membership");
            assertEq(topic.defaultTailAt(who, atBlock), address(uint160(_end(graph, i))), "structural tail");
        }
    }

    // Build explicit links. A run of old topics starts at the nearest override,
    // then visits older overrides while retaining any links forwarded from above.
    function _build(Graph memory graph, Topic[8] memory tree, uint256 i, uint256[8] memory defaults) private pure {
        if (i != 0) {
            uint256 ancestor = tree[i].parent;
            while (tree[ancestor].legacy) ancestor = tree[ancestor].parent;
            _build(graph, tree, ancestor, defaults);

            bool overridden;
            for (uint256 j = tree[i].parent; j != ancestor; j = tree[j].parent) {
                if (defaults[j] == 0) continue;
                if (!overridden) graph.next[0] = 0;
                _append(graph, defaults[j]);
                overridden = true;
            }
        }
        _append(graph, defaults[i]);
    }

    function _append(Graph memory graph, uint256 nominee) private pure {
        if (nominee == 0) return;
        graph.named[nominee] = true;
        uint256 last = _end(graph, 0);
        // Skip an edge if following it would lead back to the current end.
        for (uint256 i = nominee; i != 0; i = graph.next[i]) {
            if (i == last) return;
        }
        graph.next[last] = nominee;
    }

    function _end(Graph memory graph, uint256 i) private pure returns (uint256) {
        while (graph.next[i] != 0) i = graph.next[i];
        return i;
    }
}
