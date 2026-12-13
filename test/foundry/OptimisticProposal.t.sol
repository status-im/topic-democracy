// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture, Democracy, Proposal, IDelegation} from "./Democracy.t.sol";
import {ProposalFactory, IProposal, MiniMeToken} from "./GovernanceFixture.sol";
import {JournalFixture} from "./PackedProposal.t.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";
import {OptimisticProposal} from "../../contracts/democracy/proposal/OptimisticProposal.sol";
import {TestToken} from "../../contracts/token/TestToken.sol";

abstract contract OptimisticFixture is DemocracyFixture {
    uint256 internal constant CLAIM = 101;
    uint256 internal constant CHALLENGE = 25;
    uint256 internal constant REVIEW = 5;
    uint256 internal constant RESPONSE = 7;
    address internal claimant;
    address internal observer;
    address internal claimantReviewer;
    address internal observerReviewer;
    address internal treasury;
    JournalFixture internal verifier;

    function setUp() public virtual override {
        super.setUp();
        claimant = makeAddr("claimant");
        observer = makeAddr("observer");
        claimantReviewer = makeAddr("claimant reviewer");
        observerReviewer = makeAddr("observer reviewer");
        treasury = makeAddr("dispute treasury");
        vm.deal(claimant, 1 ether);
        vm.deal(observer, 1 ether);
        verifier = new JournalFixture();
    }

    function _factory(address collateral, bool enrolled) internal returns (ProposalFactory) {
        return _factoryFor(token, collateral, enrolled);
    }

    function _factoryFor(MiniMeToken source, address collateral, bool enrolled) internal returns (ProposalFactory) {
        return ProposalFactory(
            deployCode(
                "OptimisticProposalFactory.sol:OptimisticProposalFactory",
                abi.encode(
                    source,
                    enrolled,
                    verifier,
                    verifier.IMAGE(),
                    collateral,
                    CLAIM,
                    CHALLENGE,
                    REVIEW,
                    RESPONSE,
                    treasury
                )
            )
        );
    }

    function _track(ProposalFactory factory, IDelegation graph, IProposal.QuorumType policy)
        internal
        returns (OptimisticProposal)
    {
        return OptimisticProposal(
            payable(address(
                    factory.createProposal(token, graph, keccak256("motion"), 9, vm.getBlockNumber(), 4, policy)
                ))
        );
    }

    function _close(OptimisticProposal p) internal {
        _tabulation(p);
        vm.setBlockhash(p.voteBlockEnd(), keccak256(abi.encode("close", p.voteBlockEnd())));
        p.pinSnapshot();
    }

    function _claim(OptimisticProposal p, uint256[6] memory totals) internal {
        uint256 value = address(p.collateral()) == address(0) ? CLAIM : 0;
        vm.prank(claimant);
        p.assertTally{value: value}(totals, "ipfs://election-transcript", claimantReviewer);
    }

    function _challenge(OptimisticProposal p) internal {
        bytes32 id = p.claimId();
        uint256 value = address(p.collateral()) == address(0) ? CHALLENGE : 0;
        vm.prank(observer);
        p.challengeTally{value: value}(id, observerReviewer);
    }

    function _prove(OptimisticProposal p, uint256[6] memory totals) internal {
        verifier.allow(p.journalDigest(totals));
        // The account submitting the receipt is independent of both parties and their reviewers.
        p.submitTallyProof("receipt", totals[0], totals[1], totals[2], totals[3], totals[4], totals[5]);
    }

    function _one(address holder) internal pure returns (address[] memory holders) {
        holders = new address[](1);
        holders[0] = holder;
    }

    function _assertPhase(OptimisticProposal p, OptimisticProposal.Phase phase) internal view {
        assertEq(uint8(p.phase()), uint8(phase));
    }

    function _assertTotals(OptimisticProposal p, uint256[6] memory totals) internal view {
        assertEq(p.results(uint8(YES)), totals[0]);
        assertEq(p.results(uint8(NO)), totals[1]);
        assertEq(p.results(uint8(CONFLICT)), totals[2]);
        assertEq(p.results(uint8(BLANK)), totals[3]);
        assertEq(p.unrepresented(), totals[4]);
        assertEq(p.coveredWeight(), totals[5]);
    }
}

contract OptimisticProposalTest is OptimisticFixture {
    function testExcessEnrolledBlanksRejectAcrossAssertionProofAndRecount() public {
        OptimisticProposal p = _track(_factory(address(0), true), delegation, IProposal.QuorumType.Qualified);
        p.enroll(_one(voter));
        _vote(p, voter, BLANK);
        _close(p);
        vm.mockCall(address(token), abi.encodeCall(token.totalSupplyAt, (p.voteBlockEnd())), abi.encode(uint256(99)));
        uint256[6] memory truth = [uint256(0), 0, 0, 100, 0, 100];
        uint256 closed = vm.snapshotState();
        p.countHolders(_one(voter));
        _finalize(p);
        _assertTotals(p, truth);
        assertFalse(p.isApproved());

        assertTrue(vm.revertToStateAndDelete(closed));
        _claim(p, truth);
        uint256 asserted = vm.snapshotState();
        _finalize(p);
        _assertPhase(p, OptimisticProposal.Phase.Accepted);
        assertFalse(p.isApproved());

        assertTrue(vm.revertToStateAndDelete(asserted));
        _challenge(p);
        _prove(p, truth);
        _finalize(p);
        _assertPhase(p, OptimisticProposal.Phase.Proven);
        _assertTotals(p, truth);
        assertFalse(p.isApproved());
    }

    function testEnrolledBlankRequiresTheSupplySnapshotForQuorum() public {
        OptimisticProposal p = _track(_factory(address(0), true), delegation, IProposal.QuorumType.Absolute);
        p.enroll(_one(voter));
        _vote(p, voter, BLANK);
        _close(p);
        vm.mockCallRevert(
            address(token),
            abi.encodeCall(token.totalSupplyAt, (p.voteBlockEnd())),
            abi.encodeWithSignature("MissingWeight()")
        );
        vm.prank(claimant);
        vm.expectRevert(bytes4(keccak256("MissingWeight()")));
        p.assertTally{value: CLAIM}([uint256(0), 0, 0, 100, 0, 100], "ipfs://blank", claimantReviewer);
        _assertPhase(p, OptimisticProposal.Phase.Open);
        vm.clearMockedCalls();
        _claim(p, [uint256(0), 0, 0, 100, 0, 100]);
        _finalize(p);
        assertFalse(p.isApproved(), "all blank");
    }

    function testBlankTotalsAgreeAcrossAssertionProofAndChallengedRecount() public {
        _mint(delegate, 120);
        OptimisticProposal p = _track(_factory(address(0), false), delegation, IProposal.QuorumType.Qualified);
        _vote(p, voter, YES);
        _vote(p, delegate, BLANK);
        _close(p);
        uint256[6] memory truth = [uint256(100), 0, 0, 120, 0, 220];
        uint256[6] memory wrong = [uint256(100), 0, 0, 0, 120, 220];
        assertNotEq(p.journalDigest(truth), p.journalDigest(wrong));

        uint256 closed = vm.snapshotState();
        _claim(p, truth);
        assertEq(p.assertedTotals(3), 120);
        _finalize(p);
        _assertPhase(p, OptimisticProposal.Phase.Accepted);
        _assertTotals(p, truth);
        assertTrue(p.isApproved());

        assertTrue(vm.revertToStateAndDelete(closed));
        _claim(p, wrong);
        _challenge(p);
        uint256 challenged = vm.snapshotState();
        _prove(p, truth);
        _finalize(p);
        _assertPhase(p, OptimisticProposal.Phase.Proven);
        _assertTotals(p, truth);
        assertTrue(p.isApproved());
        assertEq(p.credits(observerReviewer), CLAIM / 4);

        assertTrue(vm.revertToStateAndDelete(challenged));
        p.countHolders(_one(voter));
        p.countHolders(_one(delegate));
        p.resolveRecount();
        _finalize(p);
        _assertPhase(p, OptimisticProposal.Phase.Recounted);
        _assertTotals(p, truth);
        assertTrue(p.isApproved());
        assertEq(p.credits(observerReviewer), CLAIM / 4);
    }

    function testUnchallengedFalseBalancedClaimWaitsForReviewAndTabulation() public {
        OptimisticProposal p = _track(_factory(address(0), false), delegation, SIMPLE);
        _vote(p, voter, YES); // All 100 units actually approved.
        uint256[6] memory wrong = [uint256(0), 100, 0, 0, 0, 100];
        _close(p);
        _claim(p, wrong);
        _assertPhase(p, OptimisticProposal.Phase.Asserted);
        assertFalse(p.isFinalized());
        assertFalse(p.tallyProven());
        assertEq(p.results(uint8(NO)), 0, "pending totals leaked into the result");
        assertEq(p.assertedTotals(1), 100);
        assertEq(p.reviewEnd(), vm.getBlockNumber() + REVIEW);
        vm.roll(p.reviewEnd());
        vm.expectRevert();
        p.finalize();
        vm.roll(p.tabulationBlockEnd());
        vm.expectRevert();
        p.finalize();
        vm.roll(p.tabulationBlockEnd() + 1);
        p.finalize();
        _assertPhase(p, OptimisticProposal.Phase.Accepted);
        _assertTotals(p, wrong);
        assertFalse(p.isApproved());
        assertFalse(p.tallyProven(), "timeout and proof must remain distinguishable");
        assertEq(p.credits(claimant), CLAIM);
        vm.expectRevert();
        p.submitTallyProof("receipt", 100, 0, 0, 0, 0, 100);
        vm.expectRevert();
        p.finalize();
        // Only excess ETH can be swept while the asserter's refund is pending.
        vm.deal(address(p), CLAIM + 3);
        p.withdrawEther(payable(treasury));
        assertEq(treasury.balance, 3);
        uint256 initial = claimant.balance;
        vm.prank(claimant);
        p.withdrawBond(payable(claimant));
        assertEq(claimant.balance, initial + CLAIM);
        assertEq(address(p).balance, 0);
        vm.prank(claimant);
        vm.expectRevert();
        p.withdrawBond(payable(claimant));
    }

    function testLastReviewBlockChallengeAndLastResponseBlockProofSupersedeFalseClaim() public {
        ProposalFactory factory = _factory(address(0), false);
        OptimisticProposal p = _track(factory, delegation, SIMPLE);
        OptimisticProposal sibling = _track(factory, delegation, SIMPLE);
        uint256[6] memory trueTotals = [uint256(100), 0, 0, 0, 0, 100];
        uint256[6] memory wrong = [uint256(0), 100, 0, 0, 0, 100];
        _vote(p, voter, YES);
        _vote(sibling, voter, YES);
        _close(p);
        sibling.pinSnapshot();
        _claim(p, wrong);
        _claim(sibling, wrong);
        bytes32 siblingId = sibling.claimId();
        assertNotEq(p.claimId(), siblingId);
        vm.prank(observer);
        vm.expectRevert();
        p.challengeTally{value: CHALLENGE}(siblingId, observerReviewer);
        vm.roll(p.reviewEnd());
        _challenge(p);
        _assertPhase(p, OptimisticProposal.Phase.Challenged);
        uint256 last = p.responseEnd();
        assertEq(last, vm.getBlockNumber() + RESPONSE);
        bytes32 id = p.claimId();
        vm.prank(observer);
        vm.expectRevert();
        p.challengeTally{value: CHALLENGE}(id, observerReviewer);
        assertEq(p.responseEnd(), last);
        vm.roll(last);
        vm.expectRevert();
        p.expireAssertion();
        vm.expectRevert();
        p.finalize();
        verifier.allow(sibling.journalDigest(trueTotals));
        vm.expectRevert("Invalid receipt");
        p.submitTallyProof("receipt", 100, 0, 0, 0, 0, 100);
        _prove(p, trueTotals);
        _assertPhase(p, OptimisticProposal.Phase.Proven);
        p.finalize();
        assertTrue(p.isApproved());
        _assertTotals(p, trueTotals);
        assertEq(p.credits(claimant), 0);
        assertEq(p.credits(observer), CHALLENGE + CLAIM / 2 - CLAIM / 4);
        assertEq(p.credits(observerReviewer), CLAIM / 4);
        assertEq(p.credits(treasury), CLAIM - CLAIM / 2);
        assertEq(p.credits(address(this)), 0);
        _assertPhase(sibling, OptimisticProposal.Phase.Asserted);
    }

    function testTokenCollateralPullsExactBondsAndMatchingProofRewardsDesignatedReviewer() public {
        TestToken collateral = new TestToken();
        OptimisticProposal p = _track(_factory(address(collateral), false), delegation, SIMPLE);
        uint256[6] memory truth = [uint256(100), 0, 0, 0, 0, 100];
        _vote(p, voter, YES);
        _close(p);
        vm.startPrank(claimant);
        collateral.mint(CLAIM);
        vm.expectRevert();
        p.assertTally(truth, "ipfs://evidence", claimantReviewer);
        collateral.approve(address(p), CLAIM);
        vm.expectRevert();
        p.assertTally{value: 1}(truth, "ipfs://evidence", claimantReviewer);
        vm.stopPrank();
        _claim(p, truth);
        vm.startPrank(observer);
        collateral.mint(CHALLENGE);
        collateral.approve(address(p), CHALLENGE);
        vm.stopPrank();
        _challenge(p);
        assertEq(collateral.balanceOf(address(p)), CLAIM + CHALLENGE);
        _prove(p, truth);
        assertEq(p.credits(claimant), CLAIM + CHALLENGE / 2 - CHALLENGE / 4);
        assertEq(p.credits(claimantReviewer), CHALLENGE / 4);
        assertEq(p.credits(treasury), CHALLENGE - CHALLENGE / 2);
        assertEq(p.credits(observer), 0);
        assertEq(p.credits(address(this)), 0);
        vm.prank(claimantReviewer);
        p.withdrawBond(payable(delegate));
        assertEq(collateral.balanceOf(delegate), CHALLENGE / 4);
        vm.prank(treasury);
        p.withdrawBond(payable(treasury));
        vm.prank(claimant);
        p.withdrawBond(payable(claimant));
        assertEq(collateral.balanceOf(address(p)), 0);
        assertEq(token.balanceOf(voter), 100, "collateral independent of the voting asset");
        _finalize(p);
        assertTrue(p.isApproved());
    }

    function testUnsolicitedCorrectingProofCreditsTreasuryBeforeReviewEnds() public {
        OptimisticProposal p = _track(_factory(address(0), false), delegation, SIMPLE);
        _vote(p, voter, NO);
        _close(p);
        _claim(p, [uint256(100), 0, 0, 0, 0, 100]);
        _prove(p, [uint256(0), 100, 0, 0, 0, 100]);
        _assertPhase(p, OptimisticProposal.Phase.Proven);
        assertEq(p.credits(treasury), CLAIM);
        assertEq(p.credits(address(this)), 0);
        assertEq(p.credits(claimant), 0);
        _finalize(p);
        assertFalse(p.isApproved());
    }

    function testLateProofExpiresEscrowAndFallbackCannotRestartReview() public {
        OptimisticProposal p = _track(_factory(address(0), false), delegation, SIMPLE);
        _close(p);
        uint256[6] memory wrong = [uint256(100), 0, 0, 0, 0, 100];
        _claim(p, wrong);
        _challenge(p);
        vm.roll(p.responseEnd() + 1);
        _prove(p, [uint256(0), 0, 0, 0, 100, 100]);
        _assertPhase(p, OptimisticProposal.Phase.Proven);
        assertEq(p.credits(observer), CHALLENGE);
        assertEq(p.credits(claimant), CLAIM);
        assertEq(p.credits(observerReviewer), 0);
        vm.prank(claimant);
        vm.expectRevert();
        p.assertTally{value: CLAIM}(wrong, "ipfs://again", claimantReviewer);
        _finalize(p);
        assertFalse(p.isApproved());
    }

    function testPinningWholeSupplyAndRecoveryCutoff() public {
        ProposalFactory factory = _factory(address(0), false);
        OptimisticProposal p = _track(factory, delegation, SIMPLE);
        OptimisticProposal tooLate = _track(factory, delegation, SIMPLE);
        OptimisticProposal unpinned = _track(factory, delegation, SIMPLE);
        uint256[6] memory wrong = [uint256(100), 0, 0, 0, 0, 100];
        vm.roll(p.voteBlockEnd());
        vm.prank(claimant);
        vm.expectRevert();
        p.assertTally{value: CLAIM}(wrong, "ipfs://early", claimantReviewer);
        _close(p);
        tooLate.pinSnapshot();
        vm.startPrank(claimant);
        vm.expectRevert();
        p.assertTally{value: CLAIM}([uint256(99), 0, 0, 0, 0, 100], "ipfs://wrong-sum", claimantReviewer);
        vm.expectRevert();
        p.assertTally{value: CLAIM}([uint256(99), 0, 0, 0, 0, 99], "ipfs://incomplete", claimantReviewer);
        vm.expectRevert();
        p.assertTally{value: CLAIM - 1}(wrong, "ipfs://insufficient-bond", claimantReviewer);
        vm.stopPrank();
        uint256 deadline = p.recoveryBlock();
        assertEq(deadline, p.tabulationBlockEnd() + 7201);
        vm.roll(deadline - REVIEW - RESPONSE - 1);
        vm.prank(claimant);
        vm.expectRevert(PackedProposal.SnapshotUnavailable.selector);
        unpinned.assertTally{value: CLAIM}(wrong, "ipfs://missed-pin", claimantReviewer);
        _claim(p, wrong);
        vm.roll(deadline - REVIEW - RESPONSE);
        vm.prank(claimant);
        vm.expectRevert();
        tooLate.assertTally{value: CLAIM}(wrong, "ipfs://late", claimantReviewer);
        vm.roll(p.reviewEnd() + 1);
        bytes32 id = p.claimId();
        vm.prank(observer);
        vm.expectRevert();
        p.challengeTally{value: CHALLENGE}(id, observerReviewer);
    }

    function testUnsettledClaimCannotBeAcceptedAtRecoveryBlock() public {
        OptimisticProposal p = _track(_factory(address(0), false), delegation, SIMPLE);
        _close(p);
        uint256[6] memory wrong = [uint256(100), 0, 0, 0, 0, 100];
        _claim(p, wrong);
        vm.roll(p.recoveryBlock());
        vm.expectRevert();
        p.finalize();
        p.expireAssertion();
        _assertPhase(p, OptimisticProposal.Phase.EvidenceRequired);
        vm.prank(claimant);
        vm.expectRevert();
        p.assertTally{value: CLAIM}(wrong, "ipfs://new-claim", claimantReviewer);
        assertEq(p.credits(claimant), CLAIM);
        assertEq(p.results(uint8(YES)), 0);
        p.countHolders(_one(voter));
        p.finalize();
        assertFalse(p.isApproved());
        assertEq(p.credits(claimant), CLAIM);
    }
}

contract OptimisticPolicyTest is OptimisticFixture {
    function deployPolicy(address collateral, uint256 ask, uint256 challenge, uint256 review, uint256 response)
        external
        returns (ProposalFactory)
    {
        return ProposalFactory(
            deployCode(
                "OptimisticProposalFactory.sol:OptimisticProposalFactory",
                abi.encode(
                    token, false, verifier, verifier.IMAGE(), collateral, ask, challenge, review, response, treasury
                )
            )
        );
    }

    function testPositiveBondsAndUsableWindowsAreRequired() public {
        vm.expectRevert();
        this.deployPolicy(address(0), 0, CHALLENGE, REVIEW, RESPONSE);
        vm.expectRevert();
        this.deployPolicy(address(0), CLAIM, 0, REVIEW, RESPONSE);
        vm.expectRevert();
        this.deployPolicy(address(0), type(uint256).max, 1, REVIEW, RESPONSE);
        this.deployPolicy(address(0), type(uint256).max - 1, 1, REVIEW, RESPONSE);
        vm.expectRevert();
        this.deployPolicy(address(0), CLAIM, CHALLENGE, 0, RESPONSE);
        vm.expectRevert();
        this.deployPolicy(address(0), CLAIM, CHALLENGE, REVIEW, 0);
        vm.expectRevert();
        this.deployPolicy(address(0), CLAIM, CHALLENGE, 3600, 3601);
        this.deployPolicy(address(0), CLAIM, CHALLENGE, 3600, 3600);
    }

    function testFactoryRejectsDeployedNonTokenCollateral() public {
        vm.expectRevert();
        this.deployPolicy(address(verifier), CLAIM, CHALLENGE, REVIEW, RESPONSE);
        this.deployPolicy(address(new TestToken()), CLAIM, CHALLENGE, REVIEW, RESPONSE);
    }

    function testRotationWhileClaimIsPendingKeepsOriginalEscrowAndPolicy() public {
        ProposalFactory factory = _factory(address(0), false);
        OptimisticProposal original = _track(factory, delegation, SIMPLE);
        _vote(original, voter, YES);
        _close(original);
        _claim(original, [uint256(0), 100, 0, 0, 0, 100]);
        bytes32 originalClaim = original.claimId();
        bytes32 originalPolicy = original.policyId();
        uint256 originalReviewEnd = original.reviewEnd();
        address originalImplementation = address(original.base());

        TestToken collateral = new TestToken();
        ProposalFactory replacement =
            this.deployPolicy(address(collateral), CLAIM * 2, CHALLENGE * 2, REVIEW * 2, RESPONSE * 2);
        factory.setImplementation(replacement.base());
        OptimisticProposal next = _track(factory, delegation, SIMPLE);
        _assertPhase(next, OptimisticProposal.Phase.Open);
        assertEq(address(next.base()), address(replacement.base()));
        assertEq(next.collateral(), address(collateral));
        assertEq(next.assertionBond(), CLAIM * 2);
        assertEq(next.challengeBond(), CHALLENGE * 2);
        assertEq(next.reviewBlocks(), REVIEW * 2);
        assertEq(next.responseBlocks(), RESPONSE * 2);
        assertNotEq(next.policyId(), originalPolicy);

        _assertPhase(original, OptimisticProposal.Phase.Asserted);
        assertEq(address(original.base()), originalImplementation);
        assertEq(original.policyId(), originalPolicy);
        assertEq(original.claimId(), originalClaim);
        assertEq(original.reviewEnd(), originalReviewEnd);
        assertEq(original.collateral(), address(0));
        assertEq(address(original).balance, CLAIM);
        _challenge(original);
        assertEq(original.responseEnd(), vm.getBlockNumber() + RESPONSE);
        original.countHolders(_one(voter));
        original.resolveRecount();
        uint256 reward = CHALLENGE + CLAIM / 2 - CLAIM / 4;
        uint256 initial = observer.balance;
        vm.prank(observer);
        original.withdrawBond(payable(observer));
        assertEq(observer.balance, initial + reward);
        assertEq(next.credits(observer), 0);

        _close(next);
        vm.startPrank(claimant);
        collateral.mint(CLAIM * 2);
        collateral.approve(address(next), CLAIM * 2);
        next.assertTally([uint256(0), 0, 0, 0, 100, 100], "ipfs://second-track", claimantReviewer);
        vm.stopPrank();
        assertEq(next.reviewEnd(), vm.getBlockNumber() + REVIEW * 2);
        assertEq(collateral.balanceOf(address(next)), CLAIM * 2);
        vm.roll(next.reviewEnd() + 1);
        next.finalize();
        vm.prank(claimant);
        next.withdrawBond(payable(claimant));
        assertEq(collateral.balanceOf(claimant), CLAIM * 2);
        assertEq(collateral.balanceOf(address(original)), 0);
        original.finalize();
        assertTrue(original.isApproved());
    }

    function testImplementationAndWrongWeightSourcesCannotReceiveAssertions() public {
        ProposalFactory factory = _factory(address(0), false);
        OptimisticProposal model = OptimisticProposal(payable(address(factory.base())));
        vm.prank(claimant);
        vm.expectRevert();
        model.assertTally{value: CLAIM}([uint256(100), 0, 0, 0, 0, 100], "ipfs://model", claimantReviewer);
        assertEq(address(model).balance, 0);
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        factory.createProposal(
            MiniMeToken(payable(address(democracy))), delegation, bytes32(0), 5, block.number, 5, SIMPLE
        );
    }
}

contract OptimisticRecountTest is OptimisticFixture {
    function _record(OptimisticProposal p, uint256 key, IProposal.Vote choice) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, p.getVoteHash(choice));
        return abi.encodePacked(uint8(choice), r, s, v);
    }

    function testChallengeRecountIncludesEveryEnrolledHolderAndUsesFinalEffectiveVotes() public {
        address[] memory holders = new address[](4);
        holders[0] = voter; // 100 units from DemocracyFixture.
        holders[1] = makeAddr("child override");
        holders[2] = makeAddr("represented by opposing signatures");
        holders[3] = makeAddr("voter-free cycle");
        _mint(holders[1], 11);
        _mint(holders[2], 9);
        _mint(holders[3], 7);
        _mint(defaultVoter, 200); // A holder outside this enrolled track.
        IDelegation child = delegationFactory.createDelegation(delegation);
        address direct = vm.addr(111);
        address conflicting = vm.addr(222);
        _delegate(voter, direct);
        _delegate(holders[1], direct);
        vm.prank(holders[1]);
        child.delegate(delegate);
        _delegate(holders[2], conflicting);
        _delegate(holders[3], defaultVoter);
        _delegate(defaultVoter, holders[3]);
        OptimisticProposal p = _track(_factory(address(0), true), child, SIMPLE);
        p.enroll(holders);
        bytes memory batch = bytes.concat(
            _record(p, 111, YES), _record(p, 111, NO), _record(p, 222, NO), _record(p, 222, YES), _record(p, 222, YES)
        );
        p.submitBallots(batch);
        _vote(p, direct, YES);
        _vote(p, direct, NO);
        _vote(p, delegate, YES);
        _close(p);
        _delegate(voter, delegate); // The existing closing block pins both the ballot map and graph.
        _claim(p, [uint256(127), 0, 0, 0, 0, 127]);
        _challenge(p);
        p.processBatchRange(0, batch, 2);
        vm.expectRevert();
        p.resolveRecount();
        p.processBatch(0, batch);
        p.countHolders(_one(voter));
        p.countHolders(_one(voter));
        vm.expectRevert();
        p.resolveRecount();
        vm.expectRevert(abi.encodeWithSelector(PackedProposal.UnknownHolder.selector, defaultVoter));
        p.countHolders(_one(defaultVoter));
        p.countHolders(holders);
        p.resolveRecount();
        _assertPhase(p, OptimisticProposal.Phase.Recounted);
        _assertTotals(p, [uint256(11), 100, 9, 0, 7, 127]);
        assertEq(p.countedHolders(), holders.length);
        assertEq(p.credits(observerReviewer), CLAIM / 4);
        assertFalse(p.tallyProven());
        _finalize(p);
        assertFalse(p.isApproved());
        vm.expectRevert();
        p.resolveRecount();
    }

    function testLastBlockEnrolledBlankCorrectionSettlesBeforeQuorumSupplyIsAvailable() public {
        _mint(delegate, 120);
        OptimisticProposal p = _track(_factory(address(0), true), delegation, IProposal.QuorumType.Qualified);
        p.enroll(_one(voter));
        p.enroll(_one(delegate));
        _vote(p, voter, YES);
        _vote(p, delegate, BLANK);
        _close(p);
        vm.mockCallRevert(
            address(token),
            abi.encodeCall(token.totalSupplyAt, (p.voteBlockEnd())),
            abi.encodeWithSignature("MissingWeight()")
        );
        _claim(p, [uint256(100), 0, 0, 0, 120, 220]);
        vm.roll(p.reviewEnd());
        _challenge(p);
        vm.roll(p.responseEnd());
        uint256[6] memory truth = [uint256(100), 0, 0, 120, 0, 220];
        uint256 challenged = vm.snapshotState();
        p.countHolders(_one(voter));
        p.countHolders(_one(delegate));
        p.resolveRecount();
        _assertPhase(p, OptimisticProposal.Phase.Recounted);
        _assertTotals(p, truth);
        assertEq(p.credits(observerReviewer), CLAIM / 4);

        assertTrue(vm.revertToStateAndDelete(challenged));
        vm.expectRevert("Invalid receipt");
        p.submitTallyProof("receipt", 100, 0, 0, 120, 0, 220);
        _prove(p, truth);
        _assertPhase(p, OptimisticProposal.Phase.Proven);
        _assertTotals(p, truth);
        assertEq(p.credits(claimant), 0);
        assertEq(p.credits(observer), CHALLENGE + CLAIM / 2 - CLAIM / 4);
        assertEq(p.credits(observerReviewer), CLAIM / 4);

        vm.roll(p.responseEnd() + 1);
        vm.expectRevert(bytes4(keccak256("MissingWeight()")));
        p.finalize();
        assertFalse(p.isFinalized());
        vm.clearMockedCalls();
        p.finalize();
        assertTrue(p.isApproved());
    }

    function testEnrolledAbsoluteQuorumKeepsSeparateTokenSupplyDenominator() public {
        _mint(defaultVoter, 900);
        OptimisticProposal p = _track(_factory(address(0), true), delegation, IProposal.QuorumType.Absolute);
        p.enroll(_one(voter));
        _vote(p, voter, YES);
        _close(p);
        _claim(p, [uint256(100), 0, 0, 0, 0, 100]);
        _finalize(p);
        assertEq(p.coveredWeight(), 100);
        assertFalse(p.isApproved(), "100 eligible units do not form an absolute majority of the full 1000");
    }

    function testCompletedRecountTakesPrecedenceAtUncontestedDeadline() public {
        OptimisticProposal p = _track(_factory(address(0), false), delegation, SIMPLE);
        _vote(p, voter, NO);
        _close(p);
        _claim(p, [uint256(100), 0, 0, 0, 0, 100]);
        p.countHolders(_one(voter));
        _finalize(p);
        _assertPhase(p, OptimisticProposal.Phase.Recounted);
        assertFalse(p.isApproved());
        assertEq(p.credits(treasury), CLAIM);
    }

    function testCompleteTallyWithoutAnyAssertionCanFinalizeNormally() public {
        OptimisticProposal p = _track(_factory(address(0), false), delegation, SIMPLE);
        _vote(p, voter, YES);
        _close(p);
        p.countHolders(_one(voter));
        _finalize(p);
        assertTrue(p.isApproved());
        _assertPhase(p, OptimisticProposal.Phase.Recounted);
        assertEq(p.credits(treasury), 0);
    }
}

contract OptimisticDemocracyTest is OptimisticFixture {
    function _pair() private returns (OptimisticProposal approval, OptimisticProposal veto) {
        proposalFactory = _factory(address(0), false);
        vm.prank(address(democracy));
        democracy.setProposalFactory(bytes32(0), proposalFactory);
        (Proposal a, Proposal v) = _propose(bytes32(0), address(token), abi.encodeCall(token.approve, (delegate, 42)));
        approval = OptimisticProposal(payable(address(a)));
        veto = OptimisticProposal(payable(address(v)));
    }

    function testUnfinishedVetoCannotExecuteAndCancellationLeavesDisputeBondsRecoverable() public {
        (OptimisticProposal approval, OptimisticProposal veto) = _pair();
        _close(approval);
        _claim(approval, [uint256(100), 0, 0, 0, 0, 100]);
        _close(veto);
        _claim(veto, [uint256(0), 100, 0, 0, 0, 100]);
        _challenge(veto);
        vm.roll(approval.tabulationBlockEnd() + 1);
        approval.finalize();
        assertTrue(approval.isApproved());
        vm.expectRevert("Veto not finalized");
        democracy.executeProposal(approval);
        uint256 cancellationBlock = democracy.unfinishedCancellationBlock(approval);
        assertEq(cancellationBlock, veto.recoveryBlock());
        vm.roll(cancellationBlock);
        democracy.cancelUnfinishedProposal(approval);
        assertEq(token.balanceOf(voter), 100, "the governance bond is separate from the funded dispute");
        veto.expireAssertion();
        _assertPhase(veto, OptimisticProposal.Phase.EvidenceRequired);
        assertEq(veto.credits(observer), CHALLENGE);
        assertEq(veto.credits(claimant), CLAIM);
        vm.prank(observer);
        veto.withdrawBond(payable(observer));
        vm.prank(claimant);
        veto.withdrawBond(payable(claimant));
        assertEq(address(veto).balance, 0);
        vm.expectRevert();
        veto.finalize();
        vm.expectRevert("Invalid proposal");
        democracy.executeProposal(approval);
        assertEq(token.allowance(address(democracy), delegate), 0);
    }

    function testCanonicalApprovalAndUncontestedVetoExecuteTogether() public {
        (OptimisticProposal approval, OptimisticProposal veto) = _pair();
        vm.roll(approval.blockStart());
        _vote(approval, voter, YES);
        _close(approval);
        approval.countHolders(_one(voter));
        approval.countHolders(_one(address(democracy.stakeEscrow())));
        _close(veto);
        _claim(veto, [uint256(0), 0, 0, 0, 100, 100]);
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.finalize();
        veto.finalize();
        _assertPhase(approval, OptimisticProposal.Phase.Recounted);
        _assertPhase(veto, OptimisticProposal.Phase.Accepted);
        (bool ok,) = democracy.executeProposal(approval);
        assertTrue(ok);
        assertEq(token.allowance(address(democracy), delegate), 42);
        assertEq(token.balanceOf(voter), 100);
    }

    function testNativeEthElectorateWithZeroGovernanceBondAndIndependentErc20DisputeBond() public {
        TestToken collateral = new TestToken();
        MiniMeToken ethWeight = MiniMeToken(payable(deployCode("NativeETHWeight.sol:NativeETHWeight")));
        proposalFactory = _factoryFor(ethWeight, address(collateral), true);
        democracy = Democracy(
            deployCode(
                "Democracy.sol:Democracy",
                abi.encode(
                    ethWeight,
                    delegationFactory,
                    proposalFactory,
                    IDelegation(address(0)),
                    IDelegation(address(0)),
                    uint256(0),
                    SIMPLE,
                    START_DELAY,
                    VOTING_DELAY,
                    TABULATION_DELAY
                )
            )
        );
        (Proposal a, Proposal v) = _propose(bytes32(0), address(token), abi.encodeCall(token.approve, (delegate, 42)));
        OptimisticProposal approval = OptimisticProposal(payable(address(a)));
        OptimisticProposal veto = OptimisticProposal(payable(address(v)));
        (, uint256 governanceBond) = democracy.proposalBond(address(approval));
        assertEq(governanceBond, 0);
        vm.deal(voter, 2 ether);
        vm.roll(approval.blockStart());
        approval.enroll(_one(voter));
        _vote(approval, voter, YES);
        _close(approval);
        vm.startPrank(claimant);
        collateral.mint(CLAIM);
        collateral.approve(address(approval), CLAIM);
        vm.stopPrank();
        _claim(approval, [uint256(2 ether), 0, 0, 0, 0, 2 ether]);
        vm.roll(veto.tabulationBlockEnd() + 1);
        approval.finalize();
        veto.finalize();
        assertEq(approval.credits(claimant), CLAIM);
        assertEq(approval.coveredWeight(), 2 ether);
        assertEq(voter.balance, 2 ether);
        (bool executed,) = democracy.executeProposal(approval);
        assertTrue(executed);
        assertEq(token.allowance(address(democracy), delegate), 42);
    }
}
