// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../token/MiniMeToken.sol";
import {IDelegation} from "./delegation/IDelegation.sol";
import {DelegationFactory} from "./delegation/DelegationFactory.sol";
import {IProposal, PACKED_TALLY_RETRY_BLOCKS} from "./proposal/IProposal.sol";
import {ProposalCreator, ProposalFactory} from "./proposal/ProposalFactory.sol";
import {Proposal} from "./proposal/Proposal.sol";
import {WeightRequirements} from "./WeightRequirements.sol";
import {StakeEscrow} from "./StakeEscrow.sol";
import {ProposalBond} from "./ProposalBond.sol";
import {ERC20Token} from "../token/ERC20Token.sol";

interface IPackedRecovery {
    function packedTabulationEnd() external view returns (uint256);
}

interface IPrivateKeyPair {
    function keyPairRegistry() external view returns (address);
    function installKeyPair(address factory, address proposer, IProposal approval, IProposal veto) external returns (bytes32);
}

/**
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 */
abstract contract DemocracyCore {
    error PrivateKeysChanged();

    enum Settlement { Executed, Rejected, Vetoed, PermissionRevoked, CancelledIncomplete }

    uint256 public constant TALLY_RETRY_BLOCKS = PACKED_TALLY_RETRY_BLOCKS;

    event TopicCreated(bytes32 indexed topic, bytes32 indexed parent, bytes32 manifestHash);
    event ProposalCreated(address indexed approval, address indexed veto, bytes32 indexed topic, bytes32 manifestHash);
    event ProposalSettled(address indexed approval, Settlement outcome);
    event BondAssetConfigured(ERC20Token configuredAsset);

    struct Topic {
        bytes32 parent;
        IDelegation approveDelegation;
        IDelegation vetoDelegation;
        ProposalFactory proposalFactory;
        uint256 stakeValue;
        IProposal.QuorumType quorum;
        uint256 startBlockDelay;
        uint256 votingBlockDelay;
        uint256 tabulationBlockDelay;
    }

    struct ProposalData {
        address proponent;
        ERC20Token stakeToken;
        IProposal vetoProposal;
        uint256 lockedStake;
        bytes32 topic;
        address destination;
        bytes data;
    }
    
    mapping (bytes32 => mapping (bytes4 => bool)) allowance;

    MiniMeToken public token;
    DelegationFactory public delegationFactory;
    
    mapping (bytes32 => Topic) topics;
    mapping (address => ProposalData) proposals;

    // Topic policies are immutable. Keep their cumulative requirements for token rotation.
    bool private needsSnapshotSupply;
    bool private needsTokenBonds;
    ERC20Token private configuredBondAsset;

    struct FactoryPolicy {
        ProposalFactory factory;
        IProposal.QuorumType quorum;
        uint256 topicCount;
    }

    // Check each active factory/quorum combination once on source rotation, even when many topics share it.
    FactoryPolicy[] private factoryPolicies;
    mapping(ProposalFactory => mapping(IProposal.QuorumType => uint256)) private policyIndexPlusOne;

    // Each clone creates its own escrow during initialization, outside the shared implementation.
    StakeEscrow public stakeEscrow;

    function _initializeAssets(MiniMeToken source) internal {
        _checkToken(source);
        token = source;
        stakeEscrow = new StakeEscrow();
    }

    function _checkToken(MiniMeToken source) private view {
        require(address(source).code.length > 0, "Invalid token");
        source.balanceOfAt(address(this), block.number);
    }

    modifier selfOnly {
        require(msg.sender == address(this), "Unauthorized");
        _;
    }

    function topicInfo(bytes32 topic) external view returns (Topic memory) {
        return topics[topic];
    }

    function proposalAction(address approval) external view returns (address destination, bytes memory data) {
        ProposalData storage action = proposals[approval];
        return (action.destination, action.data);
    }

    function bondAsset() public view returns (ERC20Token) {
        return address(configuredBondAsset) == address(0) ? ERC20Token(address(token)) : configuredBondAsset;
    }

    function proposalBond(address approval) external view returns (ERC20Token asset, uint256 amount) {
        ProposalData storage proposal = proposals[approval];
        return (proposal.stakeToken, proposal.lockedStake);
    }

    /// @notice First block at which an unfinished packed pair can be cancelled. Legacy and settled pairs return zero.
    function unfinishedCancellationBlock(IProposal approval) public view returns (uint256) {
        IProposal veto = proposals[address(approval)].vetoProposal;
        if (address(veto) == address(0)) return 0;
        uint256 approvalEnd = _packedEnd(approval);
        if (approvalEnd == 0) return 0;
        uint256 vetoEnd = _packedEnd(veto);
        if (vetoEnd == 0) return 0;
        uint256 last = approvalEnd > vetoEnd ? approvalEnd : vetoEnd;
        return last + TALLY_RETRY_BLOCKS + 1;
    }

    function _packedEnd(IProposal track) private view returns (uint256) {
        (bool ok, bytes memory value) = address(track).staticcall(abi.encodeCall(IPackedRecovery.packedTabulationEnd, ()));
        return ok && value.length == 32 ? abi.decode(value, (uint256)) : 0;
    }

    /// @notice Refund the recorded bond to the proposer when either packed tally remains unfinished after its grace period.
    function cancelUnfinishedProposal(IProposal approval) external {
        uint256 earliest = unfinishedCancellationBlock(approval);
        require(earliest != 0 && block.number >= earliest, "Cancellation unavailable");
        ProposalData storage proposal = proposals[address(approval)];
        require(!approval.isFinalized() || !proposal.vetoProposal.isFinalized(), "Both tracks finalized");
        ERC20Token asset = proposal.stakeToken;
        address proponent = proposal.proponent;
        uint256 amount = proposal.lockedStake;
        delete proposals[address(approval)];
        if (amount != 0) stakeEscrow.release(asset, proponent, amount);
        emit ProposalSettled(address(approval), Settlement.CancelledIncomplete);
    }

    /// @notice Select a bond asset for future proposals. Zero follows the voting source.
    function setBondAsset(ERC20Token asset) external selfOnly {
        _configureBondAsset(asset);
    }

    function _configureBondAsset(ERC20Token asset) internal {
        configuredBondAsset = asset;
        if (address(asset) != address(0) || needsTokenBonds) WeightRequirements.requireTokenBond(bondAsset());
        emit BondAssetConfigured(asset);
    }

    function newProposalWithManifest(bytes32 topic, address destination, bytes calldata data, uint256 blockStart, bytes32 manifestHash) external {
        require(manifestHash != bytes32(0), "Missing manifest");
        _newProposal(topic, destination, data, blockStart, manifestHash);
    }

    function newProposalWithBond(bytes32 topic, address destination, bytes calldata data, uint256 blockStart, bytes32 manifestHash, ERC20Token expectedBondAsset) external {
        _checkProposalBond(manifestHash, expectedBondAsset);
        _newProposal(topic, destination, data, blockStart, manifestHash);
    }

    /// @notice Commit to the coordinator's reviewed reservation even if a topic or factory changes before inclusion.
    function newPrivateProposalWithBond(
        bytes32 topic, address destination, bytes calldata data, uint256 blockStart,
        bytes32 manifestHash, ERC20Token expectedBondAsset, bytes32 expectedKeys
    ) external {
        _checkProposalBond(manifestHash, expectedBondAsset);
        if (expectedKeys == bytes32(0)) revert PrivateKeysChanged();
        if (_newProposal(topic, destination, data, blockStart, manifestHash) != expectedKeys) revert PrivateKeysChanged();
    }

    function _checkProposalBond(bytes32 manifestHash, ERC20Token expectedBondAsset) private view {
        require(address(expectedBondAsset) == address(bondAsset()), "Bond asset changed");
        require(manifestHash != bytes32(0), "Missing manifest");
    }

    function _newProposal(bytes32 _topicId, address _destination, bytes calldata _data, uint256 blockStart, bytes32 manifestHash) internal returns (bytes32 installedKeys) {
        require(_destination != address(0), "Missing destination");
        require(_destination != address(stakeEscrow), "Reserved destination");
        Topic memory topic = topics[_topicId];
        require(address(topic.approveDelegation) != address(0), "Invalid topic");
        require(isTopicAllowed(_topicId, _destination, _data)); //require call allowance
        require(blockStart >= block.number + topic.startBlockDelay, "Bad blockStart");
        MiniMeToken proposalToken = token;
        ERC20Token stakeToken = bondAsset();
        if(topic.stakeValue > 0) {
            ProposalBond.collect(stakeToken, address(stakeEscrow), topic.stakeValue);
        }
        uint256 blockEnd = blockStart + topic.votingBlockDelay;
        bytes32 dataHash = keccak256(
            abi.encodePacked(
                _topicId,
                _destination,
                _data
            )
        );
        IProposal approveProposal = topic.proposalFactory.createProposal(proposalToken, topic.approveDelegation, dataHash, topic.tabulationBlockDelay, blockStart, topic.votingBlockDelay, topic.quorum);
        IProposal vetoProposal = topic.proposalFactory.createProposal(proposalToken, topic.vetoDelegation, dataHash, topic.tabulationBlockDelay, blockEnd, topic.startBlockDelay, topic.quorum);
        installedKeys = _installPrivateKeys(topic.proposalFactory, approveProposal, vetoProposal);

        emit ProposalCreated(address(approveProposal), address(vetoProposal), _topicId, manifestHash);
        proposals[address(approveProposal)] = ProposalData(msg.sender, stakeToken, vetoProposal, topic.stakeValue, _topicId, _destination, _data);
    }

    function _installPrivateKeys(ProposalFactory factory, IProposal approval, IProposal veto) private returns (bytes32) {
        (bool ok, bytes memory result) = address(approval).staticcall(abi.encodeCall(IPrivateKeyPair.keyPairRegistry, ()));
        if (ok && result.length == 32) {
            address registry = abi.decode(result, (address));
            address implementation = address(factory.base());
            bytes32 pairDigest = IPrivateKeyPair(registry).installKeyPair(address(factory), msg.sender, approval, veto);
            return keccak256(abi.encode(address(factory), implementation, pairDigest));
        }
        return bytes32(0);
    }

    function executeProposal(
        IProposal proposal
    ) 
        external 
        returns (bool success, bytes memory r) 
    {
        ProposalData memory pdata = proposals[address(proposal)];
        require(pdata.destination != address(0), "Invalid proposal");
        require(proposal.isFinalized(), "Approve not finalized");
        require(pdata.vetoProposal.isFinalized(), "Veto not finalized");
        delete proposals[address(proposal)];
        Settlement outcome;
        if (pdata.vetoProposal.isApproved()) {
            outcome = Settlement.Vetoed;
        } else if (!proposal.isApproved()) {
            outcome = Settlement.Rejected;
        }
        bool approved = outcome == Settlement.Executed;
        if (pdata.lockedStake > 0) {
            stakeEscrow.release(pdata.stakeToken, approved ? pdata.proponent : address(this), pdata.lockedStake);
        }
        if (approved) {
            if (isTopicAllowed(pdata.topic, pdata.destination, pdata.data)) {
                (success, r) = pdata.destination.call(pdata.data);
                checkCallResult(success, r);
                checkTokenResult(pdata, r);
            } else {
                outcome = Settlement.PermissionRevoked;
            }
        }
        emit ProposalSettled(address(proposal), outcome);
    }

    /// @dev Check ERC-20 write results only. Other actions can legitimately return zero.
    function checkTokenResult(ProposalData memory action, bytes memory result) private view {
        bytes4 selector = bytes4(action.data);
        if (
            selector != ERC20Token.transfer.selector && selector != ERC20Token.transferFrom.selector
                && selector != ERC20Token.approve.selector
        ) return;

        // The proposal's bond token must return a bool. Other contracts can share
        // these selectors without declaring a return value.
        if (result.length == 0 && action.destination != address(action.stakeToken) && action.destination.code.length > 0) {
            return;
        }
        require(result.length == 32 && abi.decode(result, (bool)), "Token action failed");
    }

    function executeDelegateCall(
        address destination,
        bytes calldata data
    ) 
        external selfOnly
        returns (bool success, bytes memory r) 
    {
        (success, r) = destination.delegatecall(data);
        checkCallResult(success, r);
    }

    /// @dev A reverted action rolls back consumption of its proposal and any stake refund.
    function checkCallResult(bool success, bytes memory returnData) private pure {
        if (!success) {
            assembly ("memory-safe") {
                revert(add(returnData, 32), mload(returnData))
            }
        }
    }

    function addTopicWithManifest(
        bytes32 topicId,
        ProposalFactory _proposalFactory,
        bytes32 parentTopic,
        uint256 _stakeValue,
        IProposal.QuorumType quorum,
        uint256[3] calldata periods,
        address[] calldata allowedDests,
        bytes4[] calldata allowedSigs,
        bytes32 manifestHash
    )
        external
        selfOnly
    {
        require(manifestHash != bytes32(0), "Missing manifest");
        newTopic(
            topicId,
            _proposalFactory,
            parentTopic,
            _stakeValue,
            quorum,
            periods[0], periods[1], periods[2]
        );
        allowMultiple(topicId, allowedDests, allowedSigs);
        emit TopicCreated(topicId, parentTopic, manifestHash);

    }

    function newTopic(
        bytes32 topicId,
        ProposalFactory _proposalFactory,
        bytes32 _parentTopic,
        uint256 _stakeValue,
        IProposal.QuorumType quorum,
        uint256 startBlockDelay,
        uint256 votingBlockDelay,
        uint256 tabulationBlockDelay
    ) internal {
        require(address(topics[topicId].approveDelegation) == address(0), "Duplicated topicId");
        require(votingBlockDelay > 0, "Bad parameter votingBlockDelay");
        Topic memory parentTopic = topics[_parentTopic];
        require(address(parentTopic.approveDelegation) != address(0), "Invalid parent topic");
        _registerWeightRequirements(_stakeValue, quorum);
        _registerFactory(_proposalFactory, quorum);

        topics[topicId] = Topic(
            _parentTopic,
            delegationFactory.createDelegation(parentTopic.approveDelegation, address(this), address(0)),
            delegationFactory.createDelegation(parentTopic.vetoDelegation, address(this), address(0)),
            _proposalFactory,
            _stakeValue,
            quorum,
            startBlockDelay,
            votingBlockDelay,
            tabulationBlockDelay
        );
    }

    function allowMultiple(
        bytes32 topicId,
        address[] memory allowedDests,
        bytes4[] memory allowedSigs 
    ) internal {
        uint256 len = allowedDests.length;
        require(len == allowedSigs.length);
        for(uint i = 0; i < len; i++) {
            allowance[keccak256(abi.encodePacked(topicId,allowedDests[i]))][allowedSigs[i]] = true;
        }
    }


    function changeTopicAllowance(
        bytes32 _topicId, 
        address[] calldata allowedDests,
        bytes4[] calldata allowedSigs,
        bool[] calldata _allowed
    ) 
        external 
        selfOnly 
    {
        require(_topicId != bytes32(0), "Cannot change root topic");
        uint256 len = allowedDests.length;
        require(len == allowedSigs.length);
        require(len == _allowed.length);
        require(address(topics[_topicId].approveDelegation) != address(0), "Invalid topic");
        for(uint i = 0; i < len; i++) {
            allowance[keccak256(abi.encodePacked(_topicId,allowedDests[i]))][allowedSigs[i]] = _allowed[i];
        }
    }

    function setProposalFactory(bytes32 topicId, ProposalFactory _proposalFactory) external selfOnly {
        _replaceFactory(topicId, _proposalFactory);
        _checkFactory(_proposalFactory, token, topics[topicId].quorum);
    }

    function setToken(MiniMeToken _token) external selfOnly {
        _setToken(_token);
    }

    /// @notice Rotate the voting source and replace incompatible topic factories in one governance action.
    function setTokenAndProposalFactories(
        MiniMeToken nextToken, bytes32[] calldata topicIds, ProposalFactory[] calldata replacements
    ) external selfOnly {
        require(topicIds.length == replacements.length, "Factory count mismatch");
        for (uint256 i; i < topicIds.length; ++i) _replaceFactory(topicIds[i], replacements[i]);
        _setToken(nextToken);
    }

    function _setToken(MiniMeToken _token) private {
        _checkToken(_token);
        if (needsSnapshotSupply) WeightRequirements.requireSupply(_token);
        if (needsTokenBonds && address(configuredBondAsset) == address(0)) {
            WeightRequirements.requireTokenBond(ERC20Token(address(_token)));
        }
        for (uint256 i; i < factoryPolicies.length; ++i) {
            FactoryPolicy storage policy = factoryPolicies[i];
            _checkFactory(policy.factory, _token, policy.quorum);
        }
        token = _token;
    }

    function _checkFactory(ProposalFactory factory, MiniMeToken source, IProposal.QuorumType quorum) private view {
        // A generic factory can share the same implementation but cannot supply the controller.
        require(
            address(factory).code.length > 0
                && factory.supportsInterface{gas: 30_000}(type(ProposalCreator).interfaceId),
            "Invalid proposal factory"
        );
        address implementation = address(factory.base());
        // Unified proposal models initialize their own clones. Delegation models have no voting period.
        Proposal(implementation).voteBlockEnd();
        (bool ok, bytes memory result) = implementation.staticcall(abi.encodeCall(Proposal.validateSource, (source, quorum)));
        if (!ok && result.length != 0) checkCallResult(false, result);
        require(ok && result.length == 32 && bytes32(result) == bytes32(uint256(1)), "Factory lacks source validation");
    }

    function _registerFactory(ProposalFactory factory, IProposal.QuorumType quorum) internal {
        _checkFactory(factory, token, quorum);
        _retainFactory(factory, quorum);
    }

    function _retainFactory(ProposalFactory factory, IProposal.QuorumType quorum) private {
        uint256 index = policyIndexPlusOne[factory][quorum];
        if (index == 0) {
            factoryPolicies.push(FactoryPolicy(factory, quorum, 1));
            policyIndexPlusOne[factory][quorum] = factoryPolicies.length;
        } else {
            ++factoryPolicies[index - 1].topicCount;
        }
    }

    function _replaceFactory(bytes32 topicId, ProposalFactory replacement) private {
        Topic storage topic = topics[topicId];
        require(address(topic.approveDelegation) != address(0), "Invalid topic");
        ProposalFactory previous = topic.proposalFactory;
        if (address(previous) == address(replacement)) return;
        IProposal.QuorumType quorum = topic.quorum;
        uint256 index = policyIndexPlusOne[previous][quorum] - 1;
        if (--factoryPolicies[index].topicCount == 0) {
            FactoryPolicy storage last = factoryPolicies[factoryPolicies.length - 1];
            factoryPolicies[index] = last;
            policyIndexPlusOne[last.factory][last.quorum] = index + 1;
            factoryPolicies.pop();
            delete policyIndexPlusOne[previous][quorum];
        }
        _retainFactory(replacement, quorum);
        topic.proposalFactory = replacement;
    }

    function _registerWeightRequirements(uint256 stake, IProposal.QuorumType quorum) internal {
        if (quorum != IProposal.QuorumType.Simple && !needsSnapshotSupply) {
            WeightRequirements.requireSupply(token);
            needsSnapshotSupply = true;
        }
        if (stake != 0 && !needsTokenBonds) {
            WeightRequirements.requireTokenBond(bondAsset());
            needsTokenBonds = true;
        }
    }

    function isTopicAllowed(
        bytes32 topic, 
        address destination, 
        bytes memory data
    ) 
        public 
        view 
        returns (bool) 
    {
        if (destination == address(stakeEscrow)) return false;
        if(topic == bytes32(0)) {
            return true; //root topic can always everything
        }
        
        bytes32 target = keccak256(abi.encodePacked(topic, destination));
        bytes32 anyTarget = keccak256(abi.encodePacked(topic, address(0)));
        if (allowance[target][bytes4(0)] || allowance[anyTarget][bytes4(0)]) {
            return true;
        }
        if (data.length < 4) {
            return false;
        }
        bytes4 calledSig = bytes4(data);
        return allowance[target][calledSig] || allowance[anyTarget][calledSig];

    }
}

/// @notice Standalone deployment retains the historical constructor and governance ABI.
contract Democracy is DemocracyCore {
    constructor(
        MiniMeToken _token,
        DelegationFactory _delegationFactory,
        ProposalFactory _proposalFactory,
        IDelegation _parentApproveDelegation,
        IDelegation _parentVetoDelegation,
        uint256 _stakeValue,
        IProposal.QuorumType _quorumType,
        uint256 startBlockDelay,
        uint256 votingBlockDelay,
        uint256 tabulationBlockDelay
    ) {
        _initializeAssets(_token);
        delegationFactory = _delegationFactory;
        _registerWeightRequirements(_stakeValue, _quorumType);
        _registerFactory(_proposalFactory, _quorumType);

        topics[bytes32(0)] = Topic(
            bytes32(0),
            _delegationFactory.createDelegation(_parentApproveDelegation, address(this), address(0)),
            _delegationFactory.createDelegation(_parentVetoDelegation, address(this), address(0)),
            _proposalFactory,
            _stakeValue,
            _quorumType,
            startBlockDelay,
            votingBlockDelay,
            tabulationBlockDelay
        );

    }

    function newProposal(
        bytes32 _topicId,
        address _destination,
        bytes calldata _data,
        uint256 blockStart
    )
        external
    {
        _newProposal(_topicId, _destination, _data, blockStart, bytes32(0));
    }

    function addTopic(
        bytes32 topicId,
        ProposalFactory _proposalFactory,
        bytes32 parentTopic,
        uint256 _stakeValue,
        IProposal.QuorumType quorum,
        uint256 startBlockDelay,
        uint256 votingBlockDelay,
        uint256 tabulationBlockDelay,
        address[] calldata allowedDests,
        bytes4[] calldata allowedSigs
    )
        external
        selfOnly
    {
        newTopic(
            topicId,
            _proposalFactory,
            parentTopic,
            _stakeValue,
            quorum,
            startBlockDelay,
            votingBlockDelay,
            tabulationBlockDelay
        );
        allowMultiple(topicId, allowedDests, allowedSigs);
        emit TopicCreated(topicId, parentTopic, bytes32(0));
    }
}
