// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Proposal} from "./Proposal.sol";
import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {IReceiptVerifier} from "../../common/IReceiptVerifier.sol";
import {WeightRequirements} from "../WeightRequirements.sol";

/// @notice Encrypted approval or veto track. Only a verified private tally can set its totals.
/// @dev Anyone holding the track secret can read every ballot and generate the tally proof.
///      Without a proof, a governance pair can only settle by cancellation after the retry period.
contract PrivateProposal is Proposal {
    error InvalidConfiguration();
    error InvalidKey();
    error KeyPairUnavailable();
    error UnsupportedSource();
    error UnsupportedEntry();
    error InvalidEnvelope();
    error SnapshotUnavailable();
    error TallyNotReady();

    event EncryptionKeySet(bytes32 indexed encryptionKey);
    event KeyPairProvisioned(bytes32 indexed scope, bytes32 approvalKey, bytes32 vetoKey);
    event HolderEnrolled(address indexed holder);
    event EncryptedBallot(uint256 indexed index, address indexed caller, bytes32 indexed envelopeHash, bytes envelope);
    event SponsoredBallotAlreadyIncluded(uint256 indexed index, bytes32 indexed envelopeHash);
    event SnapshotPinned(uint256 indexed height, bytes32 blockHash);
    event TallyProven(bytes32 indexed journalDigest);

    MiniMeToken public immutable pinnedSource;
    bool public immutable enrollmentRequired;
    IReceiptVerifier public immutable verifier;
    bytes32 public immutable admissionImageId;
    bytes32 public immutable imageId;
    address public immutable coordinator;
    /// @notice The implementation holds the coordinator's one-use authorizations for its clones.
    address public immutable keyPairRegistry;

    struct KeyPairRequest {
        address democracy;
        address proposer;
        address factory;
        bytes32 action;
        uint256 start;
        uint256 approvalEnd;
        uint256 vetoEnd;
        uint256 tabulationDelay;
        address approveDelegation;
        address vetoDelegation;
        QuorumType quorum;
    }

    struct KeyPair {
        bytes32 approvalKey;
        bytes32 vetoKey;
    }

    mapping(bytes32 scope => KeyPair) public provisionedKeyPairs;

    uint256 public constant ENVELOPE_SIZE = 166;
    uint256 public constant MAX_BATCH_SIZE = 32;
    bytes32 public encryptionKey;
    bytes32 public inboxDigest;
    uint256 public inboxCount;
    mapping(uint256 index => bytes32) public envelopeHashAt;
    mapping(address holder => bool) public enrolled;
    uint256 public enrolledCount;
    bytes32 public snapshotHash;
    bool public tallyProven;
    uint256 public eligibleWeight;
    uint256 public unrepresented;
    /// @notice First sponsored inclusion, encoded as index + 1. Zero means absent.
    mapping(bytes32 envelopeHash => uint256) public sponsoredPosition;

    constructor(
        MiniMeToken source,
        bool useEnrollment,
        address receiptVerifier,
        bytes32 admissionImage,
        bytes32 tallyImage,
        address keyCoordinator
    ) {
        if (
            address(source).code.length == 0 || receiptVerifier.code.length == 0 || keyCoordinator == address(0)
                || admissionImage == bytes32(0) || tallyImage == bytes32(0) || admissionImage == tallyImage
        ) {
            revert InvalidConfiguration();
        }
        if (!useEnrollment) WeightRequirements.requireConservingSource(source);
        pinnedSource = source;
        enrollmentRequired = useEnrollment;
        verifier = IReceiptVerifier(receiptVerifier);
        admissionImageId = admissionImage;
        imageId = tallyImage;
        coordinator = keyCoordinator;
        keyPairRegistry = address(this);
    }

    function _validateSource(MiniMeToken source, QuorumType policy) internal view override {
        if (address(source) != address(pinnedSource)) revert UnsupportedSource();
        if (!enrollmentRequired || policy != QuorumType.Simple) WeightRequirements.requireSupply(source);
    }

    function keyPairScope(KeyPairRequest memory request) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, keyPairRegistry, request));
    }

    /// @notice Reserve distinct public keys on the selected implementation before the proposer creates its pair.
    function provisionKeyPair(bytes32 scope, bytes32 approvalKey, bytes32 vetoKey) external {
        if (
            address(this) != keyPairRegistry || msg.sender != coordinator || approvalKey == bytes32(0)
                || vetoKey == bytes32(0) || approvalKey == vetoKey
                || provisionedKeyPairs[scope].approvalKey != bytes32(0)
        ) revert InvalidKey();
        provisionedKeyPairs[scope] = KeyPair(approvalKey, vetoKey);
        emit KeyPairProvisioned(scope, approvalKey, vetoKey);
    }

    /// @notice The creating democracy consumes the authorization for these initialized approval and veto clones.
    function installKeyPair(address factory, address proposer, PrivateProposal approval, PrivateProposal veto)
        external returns (bytes32)
    {
        if (
            address(this) != keyPairRegistry || approval.keyPairRegistry() != address(this)
                || veto.keyPairRegistry() != address(this) || approval.controller() != msg.sender
                || veto.controller() != msg.sender
        ) revert InvalidKey();
        KeyPairRequest memory request;
        request.democracy = msg.sender;
        request.proposer = proposer;
        request.factory = factory;
        request.action = approval.dataHash();
        request.start = approval.blockStart();
        request.approvalEnd = approval.voteBlockEnd();
        request.vetoEnd = veto.voteBlockEnd();
        request.tabulationDelay = approval.tabulationBlockDelay();
        request.approveDelegation = address(approval.delegation());
        request.vetoDelegation = address(veto.delegation());
        request.quorum = approval.quorum();
        if (
            veto.blockStart() != request.approvalEnd || veto.dataHash() != request.action
                || veto.tabulationBlockDelay() != request.tabulationDelay || veto.quorum() != request.quorum
        ) revert InvalidKey();
        bytes32 scope = keyPairScope(request);
        KeyPair memory keys = provisionedKeyPairs[scope];
        if (keys.approvalKey == bytes32(0)) revert KeyPairUnavailable();
        delete provisionedKeyPairs[scope];
        approval.setEncryptionKey(keys.approvalKey);
        veto.setEncryptionKey(keys.vetoKey);
        return keccak256(abi.encode(scope, keys.approvalKey, keys.vetoKey));
    }

    /// @notice A standalone track accepts its coordinator's key. The registry installs governance keys during creation.
    function setEncryptionKey(bytes32 key) external {
        if (
            (msg.sender != coordinator && msg.sender != keyPairRegistry) || address(token) == address(0)
                || encryptionKey != bytes32(0) || key == bytes32(0) || block.number > voteBlockEnd
        ) revert InvalidKey();
        encryptionKey = key;
        emit EncryptionKeySet(key);
    }

    function configDigest() public view returns (bytes32) {
        return sha256(
            abi.encode(uint256(1), block.chainid, address(this), dataHash, encryptionKey, admissionImageId, imageId)
        );
    }

    function admissionJournalDigest(uint256 kind, address caller, bytes32 envelopeHash) public view returns (bytes32) {
        return sha256(abi.encode(configDigest(), encryptionKey, kind, caller, envelopeHash));
    }

    /// @notice Anyone can publish a batch of sponsored, independently proven encrypted commands.
    function submitEncrypted(bytes[] calldata envelopes, bytes[] calldata seals) external votingPeriod {
        if (envelopes.length == 0 || envelopes.length > MAX_BATCH_SIZE || envelopes.length != seals.length) {
            revert InvalidEnvelope();
        }
        for (uint256 i; i < envelopes.length; ++i) _admit(address(0), envelopes[i], seals[i]);
    }

    /// @notice The caller authenticates a direct encrypted override, including when the voter is a smart wallet.
    function voteEncrypted(bytes calldata envelope, bytes calldata seal) external votingPeriod {
        _admit(msg.sender, envelope, seal);
    }

    /// @dev Admission checks command authorization. Delegates need no balance or enrollment.
    ///      MAX_BATCH_SIZE limits one sponsored call. There is no per-account or per-track cap.
    ///      Every direct submission and each distinct sponsored ciphertext add work to the tally.
    function _admit(address caller, bytes calldata envelope, bytes calldata seal) private {
        if (encryptionKey == bytes32(0)) revert InvalidKey();
        if (envelope.length != ENVELOPE_SIZE) revert InvalidEnvelope();
        bytes32 envelopeHash = sha256(envelope);
        uint256 kind = caller == address(0) ? 0 : 1;
        verifier.verify(seal, admissionImageId, admissionJournalDigest(kind, caller, envelopeHash));
        _record(caller, kind, envelope, envelopeHash);
    }

    function _record(address caller, uint256 kind, bytes calldata envelope, bytes32 envelopeHash) internal {
        if (caller == address(0)) {
            uint256 position = sponsoredPosition[envelopeHash];
            if (position != 0) {
                emit SponsoredBallotAlreadyIncluded(position - 1, envelopeHash);
                return;
            }
            sponsoredPosition[envelopeHash] = inboxCount + 1;
        }
        uint256 index = inboxCount++;
        inboxDigest = keccak256(abi.encode(inboxDigest, kind, caller, envelopeHash));
        envelopeHashAt[index] = envelopeHash;
        emit EncryptedBallot(index, caller, envelopeHash, envelope);
    }

    /// @notice Anyone may enroll holders. Receiving delegations and casting an encrypted ballot require no enrollment.
    function enroll(address[] calldata holders) external votingPeriod {
        if (!enrollmentRequired) revert UnsupportedEntry();
        for (uint256 i; i < holders.length; ++i) {
            address holder = holders[i];
            if (enrolled[holder]) continue;
            enrolled[holder] = true;
            ++enrolledCount;
            emit HolderEnrolled(holder);
        }
    }

    /// @notice Anyone can cache the closing hash in blocks voteBlockEnd + 1 through voteBlockEnd + 256 inclusive.
    /// @dev Once cached, the hash remains usable after the blockhash window expires.
    function pinSnapshot() public returns (bytes32 hash) {
        hash = snapshotHash;
        if (hash != bytes32(0)) return hash;
        hash = blockhash(voteBlockEnd);
        if (hash == bytes32(0)) revert SnapshotUnavailable();
        snapshotHash = hash;
        emit SnapshotPinned(voteBlockEnd, hash);
    }

    /// @dev Totals are approve, reject, conflict, unrepresented and eligible weight.
    function journalDigest(uint256[5] memory totals) public view returns (bytes32) {
        return sha256(
            abi.encode(
                block.chainid,
                address(this),
                dataHash,
                token,
                delegation,
                voteBlockEnd,
                snapshotHash,
                inboxDigest,
                inboxCount,
                uint256(quorum),
                configDigest(),
                encryptionKey,
                totals
            )
        );
    }

    function submitTallyProof(
        bytes calldata seal,
        uint256 approve,
        uint256 reject,
        uint256 conflict,
        uint256 missing,
        uint256 eligible
    ) external {
        if (block.number <= voteBlockEnd || tallyProven || encryptionKey == bytes32(0)) {
            revert TallyNotReady();
        }
        if (
            approve + reject + conflict + missing != eligible
                || (!enrollmentRequired && eligible != token.totalSupplyAt(voteBlockEnd))
        ) revert TallyNotReady();
        pinSnapshot();
        bytes32 digest = journalDigest([approve, reject, conflict, missing, eligible]);
        verifier.verify(seal, imageId, digest);
        tallyProven = true;
        results[uint8(Vote.Approve)] = approve;
        results[uint8(Vote.Reject)] = reject;
        results[uint8(Vote.Conflict)] = conflict;
        unrepresented = missing;
        eligibleWeight = eligible;
        emit TallyProven(digest);
    }

    function finalize() public override {
        if (!tallyProven) revert TallyNotReady();
        super.finalize();
    }

    /// @notice Opt in to the democracy's bounded cancellation and governance bond refund policy.
    function packedTabulationEnd() external view returns (uint256) {
        return tabulationBlockEnd;
    }

    function voteDirect(Vote) public pure override {
        revert UnsupportedEntry();
    }

    function voteSigned(bytes32) external pure override {
        revert UnsupportedEntry();
    }

    function tabulateDirect(address) external pure override {
        revert UnsupportedEntry();
    }

    function tabulateSigned(Vote, uint256, bytes32[] calldata, bytes calldata) external pure override {
        revert UnsupportedEntry();
    }

    function tabulateDelegated(address, bool) external pure override {
        revert UnsupportedEntry();
    }

    function precomputeDelegation(address, bool) external pure override {
        revert UnsupportedEntry();
    }
}
