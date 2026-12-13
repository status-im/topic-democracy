// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Proposal} from "./Proposal.sol";
import {WeightRequirements} from "../WeightRequirements.sol";
import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {IReceiptVerifier} from "../../common/IReceiptVerifier.sol";

/// @notice A complete tally over either one reviewed conserving asset or a public, track-specific enrolled electorate.
/// @dev Install as the implementation of a dedicated ProposalFactory. Clones pin this implementation and its policy.
contract PackedProposal is Proposal {
    error UnsupportedSource();
    error UnsupportedEntry();
    error BadBatch();
    error TallyNotReady();
    error SnapshotUnavailable();
    error UnknownHolder(address holder);
    error InvalidProofConfiguration();

    event BallotBatch(uint256 indexed batch, bytes32 indexed bodyHash, bytes records);
    event HolderEnrolled(address indexed holder);
    event SnapshotPinned(uint256 indexed height, bytes32 blockHash);
    event TallyProven(bytes32 indexed journalDigest);

    uint256 public constant RECORD_SIZE = 66;
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    uint256 private constant STEPS_PER_HOLDER = 32;
    MiniMeToken public immutable pinnedSource;
    bool public immutable enrollmentRequired;
    IReceiptVerifier public immutable verifier;
    bytes32 public immutable imageId;

    bytes32 public inboxDigest;
    uint256 public inboxCount;
    bytes32[] public batchHash;
    mapping(uint256 => uint256) public processedRecords;
    uint256 public processedBatches;

    bytes32 public snapshotHash;
    mapping(address => bool) public enrolled;
    uint256 public enrolledCount;
    mapping(address => bool) public counted;
    uint256 public countedHolders;
    uint256 public coveredWeight;
    uint256 public unrepresented;
    bool public tallyProven;

    // Brent's cycle detection can resume after any bounded number of hops.
    struct Walk {
        address cursor;
        address checkpoint;
        uint256 span;
        uint256 progress;
    }

    mapping(address => Walk) private walks;

    /// @param source Reviewed weight source. Whole-supply coverage requires raw balances to sum exactly to supply.
    /// An enrolled on-chain recount can accept any historical source by passing zero. Receipts require a pinned source.
    constructor(MiniMeToken source, bool useEnrollment, address receiptVerifier, bytes32 guestImageId) {
        if (address(source) == address(0)
                ? (!useEnrollment || receiptVerifier != address(0))
                : address(source).code.length == 0) {
            revert UnsupportedSource();
        }
        if ((receiptVerifier == address(0)) != (guestImageId == bytes32(0))) revert InvalidProofConfiguration();
        if (receiptVerifier != address(0) && receiptVerifier.code.length == 0) {
            revert InvalidProofConfiguration();
        }
        if (!useEnrollment) WeightRequirements.requireConservingSource(source);
        pinnedSource = source;
        enrollmentRequired = useEnrollment;
        verifier = IReceiptVerifier(receiptVerifier);
        imageId = guestImageId;
    }

    function _validateSource(MiniMeToken source, QuorumType policy) internal view override {
        if (
            address(source).code.length == 0
                || (address(pinnedSource) != address(0) && address(source) != address(pinnedSource))
        ) {
            revert UnsupportedSource();
        }
        // Conservation needs a denominator even when the outcome itself uses simple majority.
        if (!enrollmentRequired || policy != QuorumType.Simple) WeightRequirements.requireSupply(source);
    }

    function batchCount() external view returns (uint256) {
        return batchHash.length;
    }

    /// @notice Opt in to the democracy's refund policy for a pair of unfinished packed tracks.
    function packedTabulationEnd() external view returns (uint256) {
        return tabulationBlockEnd;
    }

    /// @notice Each packed record is choice (1 byte) followed by r, s and v (65 bytes). One record forces inclusion.
    function submitBallots(bytes calldata records) external votingPeriod {
        if (records.length == 0 || records.length % RECORD_SIZE != 0) revert BadBatch();
        uint256 count = records.length / RECORD_SIZE;
        bytes32 digest = keccak256(records);
        inboxDigest = keccak256(abi.encode(inboxDigest, uint8(1), digest, count));
        inboxCount += count;
        emit BallotBatch(batchHash.length, digest, records);
        batchHash.push(digest);
    }

    function voteDirect(Vote choice) public override {
        super.voteDirect(choice);
        inboxDigest = keccak256(abi.encode(inboxDigest, uint8(2), msg.sender, uint8(choice)));
        ++inboxCount;
    }

    /// @notice Anyone may sponsor a holder's admission before the deadline. Delegates need no enrollment to vote.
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

    function pinSnapshot() public returns (bytes32 hash) {
        hash = snapshotHash;
        if (hash != bytes32(0)) return hash;
        hash = blockhash(voteBlockEnd);
        if (hash == bytes32(0)) revert SnapshotUnavailable();
        snapshotHash = hash;
        emit SnapshotPinned(voteBlockEnd, hash);
    }

    modifier tallyOpen() {
        if (block.number <= voteBlockEnd || result != Vote.Null || _tallySealed()) revert TallyNotReady();
        _;
    }

    function _tallySealed() internal view virtual returns (bool) {
        return tallyProven;
    }

    /// @notice Anyone can replay an accepted batch in one transaction, or use processBatchRange across transactions.
    function processBatch(uint256 index, bytes calldata records) external {
        processBatchRange(index, records, records.length / RECORD_SIZE);
    }

    function processBatchRange(uint256 index, bytes calldata records, uint256 maxRecords) public tallyOpen {
        if (index >= batchHash.length || batchHash[index] != keccak256(records) || maxRecords == 0) revert BadBatch();
        uint256 count = records.length / RECORD_SIZE;
        uint256 first = processedRecords[index];
        if (first == count) return;
        uint256 last = first + (maxRecords < count - first ? maxRecords : count - first);
        bytes32 yes = voteHash(Vote.Approve);
        bytes32 no = voteHash(Vote.Reject);
        for (uint256 i = first; i < last; ++i) {
            uint256 offset = i * RECORD_SIZE;
            uint8 choice = uint8(records[offset]);
            if (choice != uint8(Vote.Approve) && choice != uint8(Vote.Reject)) continue;
            bytes32 r = bytes32(records[offset + 1:offset + 33]);
            bytes32 s = bytes32(records[offset + 33:offset + 65]);
            uint8 v = uint8(records[offset + 65]);
            if (v < 2) v += 27;
            if ((v != 27 && v != 28) || uint256(s) > HALF_ORDER) continue;
            address who = ecrecover(choice == uint8(Vote.Approve) ? yes : no, v, r, s);
            if (who == address(0)) continue;
            RecordedBallot storage b = ballots[who];
            if (b.direct || b.choice == Vote.Conflict || b.choice == Vote(choice)) continue;
            b.choice = b.choice == Vote.Null ? Vote(choice) : Vote.Conflict;
            ++delegationCacheEpoch;
        }
        processedRecords[index] = last;
        if (last == count) ++processedBatches;
    }

    /// @notice Count each source once after all signatures are reduced. Repeat to finish paths longer than 32 hops.
    function countHolders(address[] calldata holders) external tallyOpen {
        if (processedBatches != batchHash.length) revert TallyNotReady();
        for (uint256 i; i < holders.length; ++i) {
            address holder = holders[i];
            if (enrollmentRequired && !enrolled[holder]) revert UnknownHolder(holder);
            if (!counted[holder]) _count(holder);
        }
    }

    function _count(address holder) private {
        Walk memory walk = walks[holder];
        if (walk.span == 0) walk = Walk(holder, holder, 1, 0);
        address representative;
        for (uint256 step;; ++step) {
            if (ballots[walk.cursor].choice != Vote.Null) {
                representative = walk.cursor;
                break;
            }
            if (counted[walk.cursor]) {
                representative = tabulated[walk.cursor];
                break;
            }
            if (step == STEPS_PER_HOLDER) {
                walks[holder] = walk;
                return;
            }
            walk.cursor = delegation.delegatedToAt(walk.cursor, voteBlockEnd);
            if (walk.cursor == walk.checkpoint) break;
            if (++walk.progress == walk.span) {
                walk.progress = 0;
                walk.span *= 2;
                walk.checkpoint = walk.cursor;
            }
        }
        uint256 weight = votingWeight(holder);
        Vote choice = ballots[representative].choice;
        if (choice == Vote.Null) {
            unrepresented += weight;
        } else {
            results[uint8(choice)] += weight;
            emit PartialResult(choice, results[uint8(choice)]);
        }
        delete walks[holder];
        counted[holder] = true;
        ++countedHolders;
        tabulated[holder] = representative;
        coveredWeight += weight;
        emit Claimed(choice, representative, holder);
    }

    /// @notice The proof guest reads this source at the authenticated close. With exceptions, the track
    /// exposes the same historical interface as the token and binds the journal to the filtered reads.
    function tallySource() public view returns (address) {
        return address(exceptions) == address(0) ? address(token) : address(this);
    }

    /// @dev The proof guest can read this snapshot, but a democracy needs a source for future blocks.
    function electorateRestriction() external pure returns (bytes32) {
        return WeightRequirements.SINGLE_SNAPSHOT;
    }

    function balanceOfAt(address holder, uint256 height) external view returns (uint256) {
        if (height != voteBlockEnd) revert SnapshotUnavailable();
        return votingWeight(holder);
    }

    function totalSupplyAt(uint256 height) external view returns (uint256) {
        if (height != voteBlockEnd) revert SnapshotUnavailable();
        return quorumSupply();
    }

    /// @dev Totals in approve, reject, conflict, unrepresented, supply order. All journal words use standard ABI.
    function journalDigest(uint256[5] memory totals) public view returns (bytes32) {
        return sha256(
            abi.encode(
                block.chainid,
                address(this),
                dataHash,
                tallySource(),
                delegation,
                voteBlockEnd,
                snapshotHash,
                inboxDigest,
                inboxCount,
                uint256(quorum),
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
        uint256 supply
    ) external tallyOpen {
        if (address(verifier) == address(0)) revert InvalidProofConfiguration();
        pinSnapshot();
        uint256[5] memory totals = [approve, reject, conflict, missing, supply];
        _validateTotals(totals);
        bytes32 journal = journalDigest(totals);
        verifier.verify(seal, imageId, journal);
        tallyProven = true;
        _recordTotals(totals);
        _onProofVerified(journal);
        emit TallyProven(journal);
    }

    /// @dev Packed tallies require the supply for supply-based quorums even for an empty enrollment.
    function _needsQuorumSupply(uint256) internal pure override returns (bool) {
        return true;
    }

    function _validateTotals(uint256[5] memory totals) internal view {
        if (
            totals[0] + totals[1] + totals[2] + totals[3] != totals[4]
                || (!enrollmentRequired && totals[4] != quorumSupply())
        ) revert TallyNotReady();
    }

    function _recordTotals(uint256[5] memory totals) internal {
        results[uint8(Vote.Approve)] = totals[0];
        results[uint8(Vote.Reject)] = totals[1];
        results[uint8(Vote.Conflict)] = totals[2];
        unrepresented = totals[3];
        coveredWeight = totals[4];
    }

    function _onProofVerified(bytes32) internal virtual {}

    struct Recount {
        bool complete;
        bool checkedSupply;
        uint256 supply;
    }

    function _recountStatus() internal view returns (Recount memory status) {
        if (processedBatches != batchHash.length) return status;
        if (enrollmentRequired) {
            status.complete = countedHolders == enrolledCount;
        } else {
            status.supply = quorumSupply();
            status.checkedSupply = true;
            status.complete = coveredWeight == status.supply;
        }
    }

    /// @dev Reuse only the actual closing supply read during this call, never an enrolled or asserted total.
    function _finalizeAfterRecount(Recount memory status) internal finalizable {
        _recordResult(status.checkedSupply ? _resultForSupply(status.supply) : calculateResult());
    }

    /// @notice An incomplete approval or veto stays pending. Replaying and counting remain open for retries.
    function finalize() public virtual override {
        if (tallyProven) return super.finalize();
        Recount memory status = _recountStatus();
        if (!status.complete) revert TallyNotReady();
        _finalizeAfterRecount(status);
    }

    function voteSigned(bytes32) external pure override {
        revert UnsupportedEntry();
    }

    function tabulateDirect(address) external pure override {
        revert UnsupportedEntry();
    }

    function tabulateDelegated(address, bool) external pure override {
        revert UnsupportedEntry();
    }

    function tabulateSigned(Vote, uint256, bytes32[] calldata, bytes calldata) external pure override {
        revert UnsupportedEntry();
    }
}
