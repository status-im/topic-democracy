// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyCore, MiniMeToken, DelegationFactory, ProposalFactory, IDelegation, IProposal} from "./Democracy.sol";
import {MinimalProxy} from "../deploy/ERC1167.sol";
import {ERC20Token} from "../token/ERC20Token.sol";

struct DelegationChoice {
    IDelegation source;
    bool specialize;
    address defaultDelegate;
}

/// @dev The third field changes the selectors of spawnWithPolicy and initializeWithPolicy.
/// Pass an empty quorumExceptions array to preserve the previous policy.
struct SpawnPolicy {
    ERC20Token bondAsset;
    ProposalFactory proposalFactory;
    address[] quorumExceptions;
}

/// @dev The factory creates and initializes each ERC-1167 clone in the same transaction.
contract SpawnedDemocracy is DemocracyCore {
    address private immutable factory;
    DelegationFactory private immutable delegations;
    ProposalFactory private immutable proposalsFactory;

    constructor(DelegationFactory delegations_, ProposalFactory proposals_) {
        factory = msg.sender;
        delegations = delegations_;
        proposalsFactory = proposals_;
    }

    function initialize(
        MiniMeToken votingToken,
        DelegationChoice calldata approval,
        DelegationChoice calldata veto,
        uint256 stake,
        IProposal.QuorumType quorum,
        uint256[3] calldata periods
    ) external {
        _initialize(votingToken, approval, veto, stake, quorum, periods,
            SpawnPolicy(ERC20Token(address(0)), proposalsFactory, new address[](0)));
    }

    function initializeWithPolicy(
        MiniMeToken votingToken,
        DelegationChoice calldata approval,
        DelegationChoice calldata veto,
        uint256 stake,
        IProposal.QuorumType quorum,
        uint256[3] calldata periods,
        SpawnPolicy calldata policy
    ) external {
        _initialize(votingToken, approval, veto, stake, quorum, periods, policy);
    }

    function _initialize(
        MiniMeToken votingToken,
        DelegationChoice calldata approval,
        DelegationChoice calldata veto,
        uint256 stake,
        IProposal.QuorumType quorum,
        uint256[3] calldata periods,
        SpawnPolicy memory policy
    ) private {
        require(msg.sender == factory && address(token) == address(0), "Unauthorized");
        require(periods[1] != 0, "Missing voting period");
        _initializeAssets(votingToken, policy.quorumExceptions);
        if (address(policy.bondAsset) != address(0)) _configureBondAsset(policy.bondAsset);
        ProposalFactory selectedFactory = address(policy.proposalFactory) == address(0) ? proposalsFactory : policy.proposalFactory;
        _registerWeightRequirements(stake, quorum);
        _registerFactory(selectedFactory, quorum);
        delegationFactory = delegations;
        topics[bytes32(0)] = Topic(
            bytes32(0),
            _resolve(approval),
            _resolve(veto),
            selectedFactory,
            stake,
            quorum,
            periods[0],
            periods[1],
            periods[2]
        );
    }

    function _resolve(DelegationChoice calldata choice) private returns (IDelegation) {
        if (address(choice.source) != address(0)) {
            choice.source.delegatedTo(address(this));
            choice.source.delegatedToAt(address(this), block.number);
        }
        if (choice.specialize) {
            return delegations.createDelegation(choice.source, address(this), choice.defaultDelegate);
        }
        require(address(choice.source) != address(0) && choice.defaultDelegate == address(0), "Invalid reuse");
        return choice.source;
    }
}

contract DemocracyFactory {
    SpawnedDemocracy public immutable implementation;
    address private immutable deployer;
    bool private localBootstrapUsed;

    event DemocracySpawned(
        address indexed democracy, address indexed parent, bytes32 indexed parentTopic, bytes32 manifestHash
    );

    constructor(DelegationFactory delegations, ProposalFactory proposals) {
        deployer = msg.sender;
        implementation = new SpawnedDemocracy(delegations, proposals);
    }

    /// @notice The parent identifies a topic for discovery and confers no authority.
    function spawn(
        DemocracyCore parent,
        bytes32 parentTopic,
        MiniMeToken token,
        DelegationChoice calldata approval,
        DelegationChoice calldata veto,
        uint256 stake,
        IProposal.QuorumType quorum,
        uint256[3] calldata periods,
        bytes32 manifestHash
    ) external returns (SpawnedDemocracy democracy) {
        democracy = _create(parent, parentTopic, manifestHash);
        democracy.initialize(token, approval, veto, stake, quorum, periods);
        emit DemocracySpawned(address(democracy), address(parent), parentTopic, manifestHash);
    }

    /// @notice Set the initial quorum exceptions, bond asset and optional tally factory for the root topic.
    function spawnWithPolicy(
        DemocracyCore parent,
        bytes32 parentTopic,
        MiniMeToken token,
        DelegationChoice calldata approval,
        DelegationChoice calldata veto,
        uint256 stake,
        IProposal.QuorumType quorum,
        uint256[3] calldata periods,
        bytes32 manifestHash,
        SpawnPolicy calldata policy
    ) external returns (SpawnedDemocracy democracy) {
        democracy = _create(parent, parentTopic, manifestHash);
        democracy.initializeWithPolicy(token, approval, veto, stake, quorum, periods, policy);
        emit DemocracySpawned(address(democracy), address(parent), parentTopic, manifestHash);
    }

    function _create(DemocracyCore parent, bytes32 parentTopic, bytes32 manifestHash)
        private returns (SpawnedDemocracy democracy)
    {
        if (manifestHash == bytes32(0)) {
            require(
                block.chainid == 31337 && msg.sender == deployer && address(parent) == address(0)
                    && !localBootstrapUsed,
                "Missing manifest"
            );
            localBootstrapUsed = true;
        }
        if (address(parent) == address(0)) {
            require(parentTopic == bytes32(0), "Missing parent");
        } else {
            require(address(parent.topicInfo(parentTopic).approveDelegation) != address(0), "Invalid parent topic");
        }
        democracy = SpawnedDemocracy(address(new MinimalProxy(address(implementation))));
    }
}
