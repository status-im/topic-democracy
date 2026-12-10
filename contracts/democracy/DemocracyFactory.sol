// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyCore, MiniMeToken, DelegationFactory, ProposalFactory, Delegation, Proposal} from "./Democracy.sol";

struct DelegationChoice {
    Delegation source;
    bool specialize;
    address defaultDelegate;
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
        Proposal.QuorumType quorum,
        uint256[3] calldata periods
    ) external {
        require(msg.sender == factory && address(token) == address(0), "Unauthorized");
        require(periods[1] != 0, "Missing voting period");
        // Read the two snapshot interfaces the proposal uses for vote weights and quorum.
        votingToken.balanceOfAt(address(this), block.number);
        votingToken.totalSupplyAt(block.number);
        token = votingToken;
        delegationFactory = delegations;
        topics[bytes32(0)] = Topic(
            bytes32(0),
            _resolve(approval),
            _resolve(veto),
            proposalsFactory,
            stake,
            quorum,
            periods[0],
            periods[1],
            periods[2]
        );
    }

    function _resolve(DelegationChoice calldata choice) private returns (Delegation) {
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
        Proposal.QuorumType quorum,
        uint256[3] calldata periods,
        bytes32 manifestHash
    ) external returns (SpawnedDemocracy democracy) {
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
        // Standard ERC-1167 creation prefix and forwarding runtime, with a fixed implementation.
        bytes memory code = abi.encodePacked(
            hex"3d602d80600a3d3981f3",
            hex"363d3d373d3d3d363d73",
            address(implementation),
            hex"5af43d82803e903d91602b57fd5bf3"
        );
        assembly ("memory-safe") { democracy := create(0, add(code, 32), mload(code)) }
        require(address(democracy) != address(0), "Creation failed");
        democracy.initialize(token, approval, veto, stake, quorum, periods);
        emit DemocracySpawned(address(democracy), address(parent), parentTopic, manifestHash);
    }
}
