// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture, DemocracyCore, Proposal} from "./Democracy.t.sol";
import {IProposal, ProposalFactory, MiniMeToken} from "./GovernanceFixture.sol";
import {PrivateProposal} from "../../contracts/democracy/proposal/PrivateProposal.sol";
import {IReceiptVerifier} from "../../contracts/common/IReceiptVerifier.sol";
import {ERC20Token} from "../../contracts/token/ERC20Token.sol";
import {WeightRequirements} from "../../contracts/democracy/WeightRequirements.sol";

/// @dev Tests the contract-to-verifier binding. The end-to-end prover tests exercise the real verifier.
contract PrivateReceiptFixture is IReceiptVerifier {
    error WrongReceipt();

    function verify(bytes calldata seal, bytes32 image, bytes32 journal) external pure {
        if (keccak256(seal) != keccak256(abi.encode(image, journal))) revert WrongReceipt();
    }
}

contract PrivateProposalTest is DemocracyFixture {
    PrivateReceiptFixture internal verifier;
    bytes32 internal constant ADMISSION = keccak256("private admission test image");
    bytes32 internal constant TALLY = keccak256("private tally test image");
    bytes32 internal constant KEY = keccak256("private public key fixture");
    address internal coordinator;

    function setUp() public override {
        super.setUp();
        coordinator = makeAddr("private coordinator");
        verifier = new PrivateReceiptFixture();
        proposalFactory = _factory(token, false);
    }

    function _factory(MiniMeToken source, bool enrolled) internal returns (ProposalFactory) {
        return ProposalFactory(
            deployCode(
                "PrivateProposalFactory.sol:PrivateProposalFactory",
                abi.encode(source, enrolled, address(verifier), ADMISSION, TALLY, coordinator)
            )
        );
    }

    function _track() internal returns (PrivateProposal) {
        return PrivateProposal(address(_newProposal(SIMPLE, vm.getBlockNumber(), 4)));
    }

    function _key(PrivateProposal track, bytes32 key) internal {
        vm.prank(coordinator);
        track.setEncryptionKey(key);
    }

    function _envelope(PrivateProposal track, bytes1 label) private view returns (bytes memory envelope) {
        envelope = new bytes(track.ENVELOPE_SIZE());
        envelope[0] = label;
    }

    function _config(PrivateProposal track) private view returns (bytes32) {
        return sha256(
            abi.encode(
                uint256(1), block.chainid, address(track), track.dataHash(), track.encryptionKey(), ADMISSION, TALLY
            )
        );
    }

    function _admission(PrivateProposal track, address caller, bytes memory envelope)
        private
        view
        returns (bytes memory)
    {
        uint256 kind = caller == address(0) ? 0 : 1;
        bytes32 journal = sha256(abi.encode(_config(track), track.encryptionKey(), kind, caller, sha256(envelope)));
        return abi.encode(ADMISSION, journal);
    }

    function _submit(PrivateProposal track, bytes memory envelope, bytes memory seal) private {
        bytes[] memory bodies = new bytes[](1);
        bytes[] memory seals = new bytes[](1);
        bodies[0] = envelope;
        seals[0] = seal;
        track.submitEncrypted(bodies, seals);
    }

    function _close(PrivateProposal track) private {
        vm.roll(track.voteBlockEnd() + 1);
        vm.setBlockhash(track.voteBlockEnd(), keccak256(abi.encode(track.voteBlockEnd())));
        track.pinSnapshot();
    }

    function _tallyReceipt(PrivateProposal track, uint256[5] memory totals) private view returns (bytes memory) {
        bytes32 journal = sha256(
            abi.encode(
                block.chainid,
                address(track),
                track.dataHash(),
                track.token(),
                track.delegation(),
                track.voteBlockEnd(),
                track.snapshotHash(),
                track.inboxDigest(),
                track.inboxCount(),
                uint256(track.quorum()),
                _config(track),
                track.encryptionKey(),
                totals
            )
        );
        return abi.encode(TALLY, journal);
    }

    function _prove(PrivateProposal track, uint256[5] memory t) private {
        track.submitTallyProof(_tallyReceipt(track, t), t[0], t[1], t[2], t[3], t[4]);
    }

    function testPinnedConfigurationAndSinglePerTrackKey() public {
        PrivateProposal p = PrivateProposal(address(_newProposal(SIMPLE, vm.getBlockNumber() + 10, 4)));
        assertEq(p.admissionImageId(), ADMISSION);
        assertEq(p.imageId(), TALLY);
        assertEq(address(p.verifier()), address(verifier));
        assertEq(p.coordinator(), coordinator);
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        p.setEncryptionKey(KEY);
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        _key(p, bytes32(0));
        _key(p, KEY); // Configure a scheduled track before its first eligible block.
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        _key(p, keccak256("replacement"));
        assertEq(p.configDigest(), _config(p));
        PrivateProposal sibling = _track();
        _key(sibling, KEY);
        assertNotEq(sibling.configDigest(), p.configDigest());
        PrivateProposal late = _track();
        _close(late);
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        _key(late, KEY);
        PrivateProposal implementation = PrivateProposal(address(proposalFactory.base()));
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        _key(implementation, KEY);
    }

    function testRejectWrongWeightSourceAndMissingSupply() public {
        MiniMeToken nativeAsset = MiniMeToken(payable(deployCode("NativeETHWeight.sol:NativeETHWeight")));
        vm.expectRevert(PrivateProposal.UnsupportedSource.selector);
        proposalFactory.createProposal(nativeAsset, delegation, bytes32(0), 2, block.number, 3, SIMPLE);
        ProposalFactory wrong = _factory(nativeAsset, false);
        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        wrong.createProposal(nativeAsset, delegation, bytes32(0), 2, block.number, 3, SIMPLE);
        wrong = _factory(nativeAsset, true);
        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        wrong.createProposal(nativeAsset, delegation, bytes32(0), 2, block.number, 3, IProposal.QuorumType.Absolute);
        assertNotEq(
            address(wrong.createProposal(nativeAsset, delegation, bytes32(0), 2, block.number, 3, SIMPLE)), address(0)
        );
    }

    function testSponsoredAndDirectOrderedInboxThroughClosingBlock() public {
        PrivateProposal p = _track();
        _key(p, KEY);
        bytes[] memory bodies = new bytes[](2);
        bytes[] memory seals = new bytes[](2);
        bodies[0] = _envelope(p, 0xa1);
        bodies[1] = _envelope(p, 0xc4);
        seals[0] = _admission(p, address(0), bodies[0]);
        seals[1] = _admission(p, address(0), bodies[1]);
        vm.expectEmit(true, true, true, true, address(p));
        emit PrivateProposal.EncryptedBallot(0, address(0), sha256(bodies[0]), bodies[0]);
        vm.expectEmit(true, true, true, true, address(p));
        emit PrivateProposal.EncryptedBallot(1, address(0), sha256(bodies[1]), bodies[1]);
        p.submitEncrypted(bodies, seals);
        bytes32 digest = keccak256(abi.encode(bytes32(0), uint256(0), address(0), sha256(bodies[0])));
        digest = keccak256(abi.encode(digest, uint256(0), address(0), sha256(bodies[1])));
        assertEq(p.inboxDigest(), digest);
        assertEq(p.inboxCount(), 2);
        assertEq(p.envelopeHashAt(1), sha256(bodies[1]));
        vm.expectEmit(true, true, false, true, address(p));
        emit PrivateProposal.SponsoredBallotAlreadyIncluded(1, sha256(bodies[1]));
        _submit(p, bodies[1], seals[1]);
        assertEq(p.inboxCount(), 2);
        assertEq(p.inboxDigest(), digest);
        vm.roll(p.voteBlockEnd());
        bytes memory direct = _admission(p, voter, bodies[1]);
        vm.expectEmit(true, true, true, true, address(p));
        emit PrivateProposal.EncryptedBallot(2, voter, sha256(bodies[1]), bodies[1]);
        vm.prank(voter);
        p.voteEncrypted(bodies[1], direct);
        assertEq(p.inboxDigest(), keccak256(abi.encode(digest, uint256(1), voter, sha256(bodies[1]))));
        assertEq(p.inboxCount(), 3);
        assertTrue(p.voteMap(voter) == IProposal.Vote.Null);
        vm.roll(p.voteBlockEnd() + 1);
        vm.expectRevert("Voting ended");
        p.submitEncrypted(bodies, seals);
        vm.expectRevert("Voting ended");
        p.voteEncrypted(bodies[1], direct);
    }

    function testUnenrolledCallerWithNoBalanceCanRepeatDirectBallots() public {
        proposalFactory = _factory(token, true);
        PrivateProposal p = _track();
        _key(p, KEY);
        address caller = makeAddr("unfunded delegate");
        assertEq(token.balanceOf(caller), 0);
        assertFalse(p.enrolled(caller));
        bytes memory body = _envelope(p, 0x42);
        bytes memory seal = _admission(p, caller, body);
        vm.startPrank(caller);
        p.voteEncrypted(body, seal);
        p.voteEncrypted(body, seal);
        vm.stopPrank();
        assertEq(p.inboxCount(), 2);
        assertEq(p.envelopeHashAt(0), sha256(body));
        assertEq(p.envelopeHashAt(1), sha256(body));
    }

    function testAdmissionBindsKeyChainTrackKindCallerPayloadAndImage() public {
        PrivateProposal p = _track();
        PrivateProposal sibling = _track();
        bytes memory body = _envelope(p, 0xce);
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        _submit(p, body, "");
        _key(p, KEY);
        _key(sibling, keccak256("sibling key"));
        bytes memory seal = _admission(p, address(0), body);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        _submit(sibling, body, seal);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        _submit(p, body, seal);
        vm.chainId(block.chainid - 1);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        p.voteEncrypted(body, seal);
        bytes memory direct = _admission(p, voter, body);
        vm.prank(delegate);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        p.voteEncrypted(body, direct);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        _submit(p, body, direct);
        bytes memory wrongImage = abi.encode(TALLY, p.admissionJournalDigest(0, address(0), sha256(body)));
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        _submit(p, body, wrongImage);
        body[0] = 0xdf;
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        _submit(p, body, seal);
        assertEq(p.inboxCount(), 0);
    }

    function testBadBatchAndInvalidLaterReceiptRevertAtomically() public {
        PrivateProposal p = _track();
        _key(p, KEY);
        bytes[] memory bodies = new bytes[](2);
        bytes[] memory seals = new bytes[](2);
        vm.expectRevert(PrivateProposal.InvalidEnvelope.selector);
        p.submitEncrypted(new bytes[](0), new bytes[](0));
        vm.expectRevert(PrivateProposal.InvalidEnvelope.selector);
        p.submitEncrypted(bodies, new bytes[](1));
        vm.expectRevert(PrivateProposal.InvalidEnvelope.selector);
        p.submitEncrypted(new bytes[](33), new bytes[](33));
        vm.expectRevert(PrivateProposal.InvalidEnvelope.selector);
        p.submitEncrypted(bodies, seals);
        bodies[0] = _envelope(p, 0x54);
        bodies[1] = _envelope(p, 0xe1);
        seals[0] = _admission(p, address(0), bodies[0]);
        seals[1] = seals[0];
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        p.submitEncrypted(bodies, seals);
        assertEq(p.inboxDigest(), bytes32(0));
        assertEq(p.inboxCount(), 0);
        assertEq(p.envelopeHashAt(0), bytes32(0));
    }

    function testPrivateTracksDisableEveryPublicVoteAndRecountEntry() public {
        PrivateProposal p = _track();
        vm.expectRevert(PrivateProposal.UnsupportedEntry.selector);
        p.voteDirect(YES);
        vm.expectRevert(PrivateProposal.UnsupportedEntry.selector);
        p.voteSigned(bytes32(0));
        vm.expectRevert(PrivateProposal.UnsupportedEntry.selector);
        p.tabulateSigned(YES, 0, new bytes32[](0), "");
        vm.expectRevert(PrivateProposal.UnsupportedEntry.selector);
        p.tabulateDirect(voter);
        vm.expectRevert(PrivateProposal.UnsupportedEntry.selector);
        p.tabulateDelegated(voter, false);
        vm.expectRevert(PrivateProposal.UnsupportedEntry.selector);
        p.precomputeDelegation(voter, false);
        (bool accepted,) = address(p).call(abi.encodeWithSignature("submitBallots(bytes)", new bytes(66)));
        assertFalse(accepted);
        (accepted,) = address(p).call(abi.encodeWithSignature("countHolders(address[])", new address[](0)));
        assertFalse(accepted);
        (accepted,) = address(p).call(abi.encodeWithSignature("processBatch(uint256,bytes)", uint256(0), new bytes(66)));
        assertFalse(accepted);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        p.finalize();
    }

    function testOnlyOneBoundReceiptCanPublishTotals() public {
        PrivateProposal p = _track();
        _key(p, KEY);
        bytes memory body = _envelope(p, 0xa4);
        _submit(p, body, _admission(p, address(0), body));
        uint256[5] memory totals = [uint256(60), 21, 12, 7, 100];
        bytes memory stale = _tallyReceipt(p, totals);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        p.submitTallyProof(stale, 60, 21, 12, 7, 100);
        _close(p);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        p.submitTallyProof(stale, 60, 21, 12, 7, 100);
        bytes memory seal = _tallyReceipt(p, totals);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        p.submitTallyProof(seal, 21, 60, 12, 7, 100);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        p.submitTallyProof(seal, 60, 0, 0, 0, 100);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        p.submitTallyProof(seal, 60, 0, 0, 0, 60);
        vm.prank(delegate);
        p.submitTallyProof(seal, 60, 21, 12, 7, 100);
        assertTrue(p.tallyProven());
        assertEq(p.results(uint8(YES)), 60);
        assertEq(p.results(uint8(NO)), 21);
        assertEq(p.results(uint8(CONFLICT)), 12);
        assertEq(p.unrepresented(), 7);
        assertEq(p.eligibleWeight(), 100);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        p.submitTallyProof(seal, 60, 21, 12, 7, 100);
        vm.expectRevert("Tabulation not ended");
        p.finalize();
        _finalize(p);
        assertTrue(p.isApproved());
    }

    function testLastBlockPinKeepsTallyAvailableAfterBlockhashExpires() public {
        PrivateProposal p = _track();
        _key(p, KEY);
        uint256 end = p.voteBlockEnd();
        vm.roll(end);
        vm.expectRevert(PrivateProposal.SnapshotUnavailable.selector);
        p.pinSnapshot();
        vm.roll(end + 256);
        bytes32 closingHash = keccak256(abi.encode(end));
        vm.setBlockhash(end, closingHash);
        vm.prank(delegate);
        assertEq(p.pinSnapshot(), closingHash);
        vm.roll(end + 257);
        assertEq(blockhash(end), bytes32(0));
        _prove(p, [uint256(0), 0, 0, 100, 100]);
        assertTrue(p.tallyProven());
    }

    function testIncompleteKeyAndUnpinnedCloseFailClosed() public {
        PrivateProposal p = _track();
        PrivateProposal late = _track();
        _key(late, KEY);
        _close(p);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        p.submitTallyProof("", 0, 0, 0, 100, 100);
        vm.roll(late.voteBlockEnd() + 257);
        vm.expectRevert(PrivateProposal.SnapshotUnavailable.selector);
        late.submitTallyProof("", 0, 0, 0, 100, 100);
        vm.expectRevert(PrivateProposal.TallyNotReady.selector);
        late.finalize();
    }

    function testEnrollmentAndSupplyRelativeQuorumAreIndependent() public {
        proposalFactory = _factory(token, true);
        PrivateProposal p =
            PrivateProposal(address(_newProposal(IProposal.QuorumType.Absolute, vm.getBlockNumber(), 4)));
        _key(p, KEY);
        address[] memory holders = new address[](2);
        holders[0] = delegate;
        holders[1] = delegate;
        p.enroll(holders);
        assertEq(p.enrolledCount(), 1);
        assertTrue(p.enrolled(delegate));
        vm.prank(voter);
        token.transfer(delegate, 40);
        _close(p);
        _prove(p, [uint256(40), 0, 0, 0, 40]);
        _finalize(p);
        assertFalse(p.isApproved()); // 40 approves out of 100 total supply.
    }

    function _preparePair()
        private
        returns (PrivateProposal registry, PrivateProposal.KeyPairRequest memory request, bytes memory action)
    {
        vm.prank(address(democracy));
        democracy.setProposalFactory(bytes32(0), proposalFactory);
        registry = PrivateProposal(address(proposalFactory.base()));
        action = abi.encodeCall(token.approve, (delegate, 42));
        DemocracyCore.Topic memory topic = democracy.topicInfo(bytes32(0));
        uint256 start = vm.getBlockNumber() + START_DELAY;
        request = PrivateProposal.KeyPairRequest({
            democracy: address(democracy),
            proposer: voter,
            factory: address(proposalFactory),
            action: keccak256(abi.encodePacked(bytes32(0), address(token), action)),
            start: start,
            approvalEnd: start + VOTING_DELAY,
            vetoEnd: start + VOTING_DELAY + START_DELAY,
            tabulationDelay: TABULATION_DELAY,
            approveDelegation: address(topic.approveDelegation),
            vetoDelegation: address(topic.vetoDelegation),
            quorum: SIMPLE
        });
    }

    function _reserve(PrivateProposal registry, bytes32 scope) private {
        vm.prank(coordinator);
        registry.provisionKeyPair(scope, KEY, keccak256("veto key"));
    }

    function _privatePair() private returns (PrivateProposal approval, PrivateProposal veto) {
        (PrivateProposal registry, PrivateProposal.KeyPairRequest memory request, bytes memory action) = _preparePair();
        _reserve(registry, registry.keyPairScope(request));
        (Proposal a, Proposal v) = _propose(bytes32(0), address(token), action);
        assertEq(PrivateProposal(address(a)).encryptionKey(), KEY);
        assertEq(PrivateProposal(address(v)).encryptionKey(), keccak256("veto key"));
        return (PrivateProposal(address(a)), PrivateProposal(address(v)));
    }

    function testGovernanceKeyPairIsScopedConsumedAndAtomicWithBond() public {
        (PrivateProposal registry, PrivateProposal.KeyPairRequest memory request, bytes memory action) = _preparePair();
        bytes32 scope = registry.keyPairScope(request);
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        registry.provisionKeyPair(scope, KEY, keccak256("veto key"));
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        vm.prank(coordinator);
        registry.provisionKeyPair(scope, KEY, KEY);
        _reserve(registry, scope);
        vm.expectRevert(PrivateProposal.KeyPairUnavailable.selector);
        vm.prank(voter);
        democracy.newProposal(bytes32(0), address(token), action, request.start + 1);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        (bytes32 readyApproval, bytes32 readyVeto) = registry.provisionedKeyPairs(scope);
        assertEq(readyApproval, KEY);
        assertEq(readyVeto, keccak256("veto key"));
        (Proposal approval, Proposal veto) = _propose(bytes32(0), address(token), action);
        assertEq(PrivateProposal(address(approval)).encryptionKey(), readyApproval);
        assertEq(PrivateProposal(address(veto)).encryptionKey(), readyVeto);
        (bytes32 usedApproval, bytes32 usedVeto) = registry.provisionedKeyPairs(scope);
        assertEq(usedApproval, bytes32(0));
        assertEq(usedVeto, bytes32(0));
        vm.expectRevert(PrivateProposal.InvalidKey.selector);
        _key(PrivateProposal(address(approval)), readyVeto);
        vm.expectRevert(PrivateProposal.KeyPairUnavailable.selector);
        vm.prank(voter);
        democracy.newProposal(bytes32(0), address(token), action, request.start);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
    }

    function testKeyPairCannotMoveBetweenProposersOrSelectedImplementations() public {
        (PrivateProposal registry, PrivateProposal.KeyPairRequest memory request, bytes memory action) = _preparePair();
        request.proposer = delegate;
        _reserve(registry, registry.keyPairScope(request));
        vm.expectRevert(PrivateProposal.KeyPairUnavailable.selector);
        vm.prank(voter);
        democracy.newProposal(bytes32(0), address(token), action, request.start);

        request.proposer = voter;
        bytes32 original = registry.keyPairScope(request);
        _reserve(registry, original);
        ProposalFactory rotated = _factory(token, false);
        proposalFactory.setImplementation(rotated.base());
        assertNotEq(PrivateProposal(address(rotated.base())).keyPairScope(request), original);
        vm.expectRevert(PrivateProposal.KeyPairUnavailable.selector);
        vm.prank(voter);
        democracy.newProposal(bytes32(0), address(token), action, request.start);
        (bytes32 reserved,) = registry.provisionedKeyPairs(original);
        assertEq(reserved, KEY);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
    }

    function testPrivateCreationGuardsReviewedKeysAndRejectsPublicRotation() public {
        (PrivateProposal registry, PrivateProposal.KeyPairRequest memory request, bytes memory action) = _preparePair();
        bytes32 scope = registry.keyPairScope(request);
        _reserve(registry, scope);
        bytes32 pairDigest = keccak256(abi.encode(scope, KEY, keccak256("veto key")));
        bytes32 expected = keccak256(abi.encode(address(proposalFactory), address(registry), pairDigest));
        bytes32 manifestHash = keccak256("reviewed proposal");
        ERC20Token bond = democracy.bondAsset();

        vm.expectRevert(DemocracyCore.PrivateKeysChanged.selector);
        vm.prank(voter);
        democracy.newPrivateProposalWithBond(bytes32(0), address(token), action, request.start, manifestHash, bond, bytes32(uint256(1)));

        proposalFactory.setImplementation(new Proposal());
        vm.expectRevert(DemocracyCore.PrivateKeysChanged.selector);
        vm.prank(voter);
        democracy.newPrivateProposalWithBond(bytes32(0), address(token), action, request.start, manifestHash, bond, expected);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), 0);
        (bytes32 reserved,) = registry.provisionedKeyPairs(scope);
        assertEq(reserved, KEY);

        proposalFactory.setImplementation(registry);
        vm.prank(voter);
        democracy.newPrivateProposalWithBond(bytes32(0), address(token), action, request.start, manifestHash, bond, expected);
        (reserved,) = registry.provisionedKeyPairs(scope);
        assertEq(reserved, bytes32(0));
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
    }

    function testLostVetoKeyAllowsCancellationAndRefundOnlyAfterPairRecovery() public {
        (PrivateProposal a, PrivateProposal v) = _privatePair();
        _close(a);
        _prove(a, [uint256(100), 0, 0, 0, 100]);
        _finalize(a);
        assertEq(token.balanceOf(address(democracy.stakeEscrow())), STAKE);
        uint256 recovery = democracy.unfinishedCancellationBlock(a);
        assertEq(recovery, v.tabulationBlockEnd() + 7201);
        vm.roll(recovery - 1);
        vm.expectRevert("Cancellation unavailable");
        democracy.cancelUnfinishedProposal(a);
        vm.roll(recovery);
        vm.expectRevert("Veto not finalized");
        democracy.executeProposal(a);
        vm.expectEmit(true, false, false, true, address(democracy));
        emit DemocracyCore.ProposalSettled(address(a), DemocracyCore.Settlement.CancelledIncomplete);
        democracy.cancelUnfinishedProposal(a);
        assertEq(token.balanceOf(voter), 100);
        assertEq(token.allowance(address(democracy), delegate), 0);
        assertEq(democracy.unfinishedCancellationBlock(a), 0);
    }

    function testProvenApprovalAndVetoUseIndependentClosuresAndKeys() public {
        (PrivateProposal a, PrivateProposal v) = _privatePair();
        _close(a);
        _prove(a, [uint256(60), 10, 0, 30, 100]);
        _close(v);
        bytes memory wrong = _tallyReceipt(a, [uint256(10), 60, 0, 30, 100]);
        vm.expectRevert(PrivateReceiptFixture.WrongReceipt.selector);
        v.submitTallyProof(wrong, 10, 60, 0, 30, 100);
        _prove(v, [uint256(10), 60, 0, 30, 100]);
        vm.roll(v.tabulationBlockEnd() + 1);
        a.finalize();
        v.finalize();
        (bool success,) = democracy.executeProposal(a);
        assertTrue(success);
        assertEq(token.allowance(address(democracy), delegate), 42);
    }
}
