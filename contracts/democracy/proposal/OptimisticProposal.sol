// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {PackedProposal} from "./PackedProposal.sol";
import {Proposal} from "./Proposal.sol";
import {PACKED_TALLY_RETRY_BLOCKS} from "./IProposal.sol";
import {ProposalBond} from "../ProposalBond.sol";
import {WeightRequirements} from "../WeightRequirements.sol";
import {ERC20Token} from "../../token/ERC20Token.sol";
import {MiniMeToken} from "../../token/MiniMeToken.sol";

/// @notice Public packed ballots with a bonded, challengeable assertion over the complete tally.
contract OptimisticProposal is PackedProposal {
    enum Phase {
        Open,
        Asserted,
        Challenged,
        EvidenceRequired,
        Accepted,
        Proven,
        Recounted
    }

    error InvalidPolicy();
    error InvalidAssertion();
    error InvalidBond();
    error NothingToWithdraw();

    event TallyAsserted(
        bytes32 indexed id,
        address indexed asserter,
        bytes32 journal,
        uint256[6] totals,
        string evidence,
        uint256 reviewEnd,
        address reviewer
    );
    event TallyChallenged(bytes32 indexed id, address indexed challenger, uint256 responseEnd, address reviewer);
    event AssertionExpired(bytes32 indexed id);
    event TallyDecided(bytes32 indexed id, Phase basis, bytes32 journal);
    event BondWithdrawn(address indexed beneficiary, address indexed recipient, uint256 amount);

    address public immutable collateral;
    uint256 public immutable assertionBond;
    uint256 public immutable challengeBond;
    uint256 public immutable reviewBlocks;
    uint256 public immutable responseBlocks;
    address public immutable treasury;
    bytes32 public immutable policyId;

    Phase public phase;
    bytes32 public claimId;
    address public asserter;
    address public challenger;
    address public assertionReviewer;
    address public challengeReviewer;
    uint256 public reviewEnd;
    uint256 public responseEnd;
    uint256[6] public assertedTotals;
    string public evidence;
    mapping(address => uint256) public credits;
    uint256 private nativeReserved;
    bool private transferring;

    constructor(
        MiniMeToken source,
        bool useEnrollment,
        address receiptVerifier,
        bytes32 guestImageId,
        address bondAsset,
        uint256 assertionAmount,
        uint256 challengeAmount,
        uint256 reviewPeriod,
        uint256 responsePeriod,
        address bondTreasury
    ) PackedProposal(source, useEnrollment, receiptVerifier, guestImageId) {
        if (
            receiptVerifier == address(0) || bondTreasury == address(0) || assertionAmount == 0 || challengeAmount == 0
                || assertionAmount > type(uint256).max - challengeAmount
                || reviewPeriod == 0 || responsePeriod == 0 || reviewPeriod > PACKED_TALLY_RETRY_BLOCKS
                || responsePeriod > PACKED_TALLY_RETRY_BLOCKS
                || reviewPeriod + responsePeriod > PACKED_TALLY_RETRY_BLOCKS
        ) revert InvalidPolicy();
        if (bondAsset != address(0)) WeightRequirements.requireTokenBond(ERC20Token(bondAsset));
        collateral = bondAsset;
        assertionBond = assertionAmount;
        challengeBond = challengeAmount;
        reviewBlocks = reviewPeriod;
        responseBlocks = responsePeriod;
        treasury = bondTreasury;
        policyId = keccak256(
            abi.encode(
                "Topic Democracy optimistic tally v2",
                source,
                useEnrollment,
                receiptVerifier,
                guestImageId,
                bondAsset,
                assertionAmount,
                challengeAmount,
                reviewPeriod,
                responsePeriod,
                bondTreasury
            )
        );
    }

    /// @dev The pair is cancellable at the later of its two track recovery blocks. Each track stops accepting
    /// optimistic outcomes at its own cutoff, so cancellation can never race a new or still-reviewable assertion.
    function recoveryBlock() public view returns (uint256) {
        return tabulationBlockEnd + PACKED_TALLY_RETRY_BLOCKS + 1;
    }

    modifier bondTransfer() {
        if (transferring) revert InvalidBond();
        transferring = true;
        _;
        transferring = false;
    }

    function assertTally(uint256[6] calldata totals, string calldata location, address reviewer)
        external
        payable
        tallyOpen
        bondTransfer
    {
        if (
            phase != Phase.Open || bytes(location).length == 0 || bytes(location).length > 256 || reviewer == address(0)
        ) revert InvalidAssertion();
        reviewEnd = block.number + reviewBlocks;
        if (reviewEnd + responseBlocks >= recoveryBlock()) revert InvalidAssertion();
        pinSnapshot();
        _validateTotals(totals);
        if (enrollmentRequired && quorum != QuorumType.Simple && totals[3] != 0) {
            // Reviewers need the closing supply to assess the claimed quorum reduction.
            // This read propagates the weight source's revert if the snapshot is unavailable.
            token.totalSupplyAt(voteBlockEnd);
        }
        bytes32 journal = journalDigest(totals);
        claimId = keccak256(abi.encode(policyId, journal));
        asserter = msg.sender;
        assertionReviewer = reviewer;
        assertedTotals = totals;
        evidence = location;
        phase = Phase.Asserted;
        emit TallyAsserted(claimId, msg.sender, journal, totals, location, reviewEnd, reviewer);
        _collect(assertionBond);
    }

    function challengeTally(bytes32 id, address reviewer) external payable bondTransfer {
        if (phase != Phase.Asserted || claimId != id || block.number > reviewEnd || reviewer == address(0)) {
            revert InvalidAssertion();
        }
        challenger = msg.sender;
        challengeReviewer = reviewer;
        responseEnd = block.number + responseBlocks;
        phase = Phase.Challenged;
        emit TallyChallenged(id, msg.sender, responseEnd, reviewer);
        _collect(challengeBond);
    }

    function _collect(uint256 amount) private {
        if (collateral == address(0)) {
            if (msg.value != amount) revert InvalidBond();
            nativeReserved += amount;
        } else {
            if (msg.value != 0) revert InvalidBond();
            ProposalBond.collect(ERC20Token(collateral), address(this), amount);
        }
    }

    function withdrawBond(address payable recipient) external bondTransfer {
        uint256 amount = credits[msg.sender];
        if (amount == 0 || recipient == address(0) || recipient == address(this)) revert NothingToWithdraw();
        delete credits[msg.sender];
        if (collateral == address(0)) {
            nativeReserved -= amount;
            (bool ok,) = recipient.call{value: amount}("");
            if (!ok) revert InvalidBond();
        } else {
            ProposalBond.release(ERC20Token(collateral), recipient, amount);
        }
        emit BondWithdrawn(msg.sender, recipient, amount);
    }

    function _recoverableEther() internal view override returns (uint256) {
        return address(this).balance - nativeReserved;
    }

    function _tallySealed() internal view override returns (bool) {
        return tallyProven || phase == Phase.Recounted || phase == Phase.Accepted;
    }

    function _expired() private view returns (bool) {
        return (phase == Phase.Challenged && block.number > responseEnd)
            || (phase == Phase.Asserted && block.number >= recoveryBlock());
    }

    /// @notice Permissionless, including after the parent democracy has cancelled an unfinished pair.
    function expireAssertion() public {
        if (!_expired()) revert InvalidAssertion();
        if (phase == Phase.Challenged) credits[challenger] += challengeBond;
        credits[asserter] += assertionBond;
        phase = Phase.EvidenceRequired;
        emit AssertionExpired(claimId);
    }

    function _onProofVerified(bytes32 journal) internal override {
        _decide(Phase.Proven, journal);
    }

    function resolveRecount() external tallyOpen {
        if (!_recountComplete()) revert TallyNotReady();
        _decideRecount();
    }

    function _decideRecount() private {
        _decide(
            Phase.Recounted,
            journalDigest(
                [
                    results[uint8(Vote.Approve)],
                    results[uint8(Vote.Reject)],
                    results[uint8(Vote.Conflict)],
                    results[uint8(Vote.Blank)],
                    unrepresented,
                    coveredWeight
                ]
            )
        );
    }

    function _decide(Phase basis, bytes32 journal) private {
        if (_expired()) expireAssertion();
        if (phase == Phase.Asserted || phase == Phase.Challenged) {
            bool matches = keccak256(abi.encode(policyId, journal)) == claimId;
            if (phase == Phase.Asserted) {
                credits[matches ? asserter : treasury] += assertionBond;
            } else if (matches) {
                _award(asserter, assertionReviewer, assertionBond, challengeBond);
            } else {
                _award(challenger, challengeReviewer, challengeBond, assertionBond);
            }
        }
        phase = basis;
        emit TallyDecided(claimId, basis, journal);
    }

    /// @dev The treasury takes at least half the slash even if one actor funded both sides.
    /// The reviewer is nominated before adjudication. Relaying or copying a proof cannot redirect its fee.
    function _award(address winner, address reviewer, uint256 deposit, uint256 forfeited) private {
        uint256 rewards = forfeited / 2;
        uint256 fee = forfeited / 4;
        credits[treasury] += forfeited - rewards;
        credits[reviewer] += fee;
        credits[winner] += deposit + (rewards - fee);
    }

    function finalize() public override {
        if (!_tallySealed()) {
            if (_recountComplete()) {
                _decideRecount();
            } else {
                if (phase != Phase.Asserted || block.number <= reviewEnd || block.number >= recoveryBlock()) {
                    revert TallyNotReady();
                }
                _recordTotals(assertedTotals);
                _decide(Phase.Accepted, journalDigest(assertedTotals));
            }
        }
        // Coverage was checked above for recounts or by the pinned verifier. An uncontested claim
        // deliberately uses its own assurance rule. All three paths share the normal governance deadline.
        Proposal.finalize();
    }
}
