// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, MiniMeToken, IProposal, ProposalFactory} from "./GovernanceFixture.sol";
import {PackedProposal} from "../../contracts/democracy/proposal/PackedProposal.sol";
import {IReceiptVerifier} from "../../contracts/common/IReceiptVerifier.sol";
import {WeightRequirements} from "../../contracts/democracy/WeightRequirements.sol";

/// @dev Only admits a preselected journal for the cross-track binding test. Deployment scripts use no test verifier.
contract JournalFixture is IReceiptVerifier {
    bytes32 public expected;
    bytes32 public constant IMAGE = keccak256("binding test");

    function allow(bytes32 journal) external {
        expected = journal;
    }

    function verify(bytes calldata seal, bytes32 image, bytes32 journal) external view {
        require(keccak256(seal) == keccak256("receipt") && image == IMAGE && journal == expected, "Invalid receipt");
    }
}

contract PackedProposalTest is GovernanceFixture {
    ProposalFactory private whole;
    ProposalFactory private electorate;

    function setUp() public override {
        super.setUp();
        whole = _whole(address(0), bytes32(0));
        electorate = ProposalFactory(deployCode("PackedProposalFactory.sol:EnrolledProposalFactory"));
    }

    function _whole(address verifier, bytes32 image) private returns (ProposalFactory) {
        return ProposalFactory(
            deployCode("PackedProposalFactory.sol:PackedProposalFactory", abi.encode(token, verifier, image))
        );
    }

    function testWeth9SourceRequiresEnrollmentIncludingEarlierAdapters() public {
        address wrapped = deployCode("WrappedLedgerFixture.sol:WrappedLedgerFixture");
        address adapter = deployCode("WETH9Weight.sol:WETH9Weight", abi.encode(wrapped, wrapped.codehash));
        MiniMeToken source = MiniMeToken(payable(adapter));
        vm.expectRevert(WeightRequirements.EnrollmentRequired.selector);
        new PackedProposal(source, false, address(0), bytes32(0));

        vm.mockCallRevert(adapter, abi.encodeWithSignature("electorateRestriction()"), "");
        vm.expectRevert(WeightRequirements.EnrollmentRequired.selector);
        new PackedProposal(source, false, address(0), bytes32(0));
        PackedProposal enrolled = new PackedProposal(source, true, address(0), bytes32(0));
        assertTrue(enrolled.validateSource(source, IProposal.QuorumType.Absolute));
    }

    function testEmptyEnrollmentStillRequiresSupplyForAbsoluteQuorum() public {
        PackedProposal p = PackedProposal(
            address(electorate.createProposal(token, delegation, bytes32(0), 4, block.number, 5, IProposal.QuorumType.Absolute))
        );
        uint256 close = p.voteBlockEnd();
        vm.mockCallRevert(
            address(token), abi.encodeCall(token.totalSupplyAt, (close)), abi.encodeWithSignature("MissingWeight()")
        );
        vm.roll(close + 257);
        vm.expectRevert(bytes4(keccak256("MissingWeight()")));
        p.finalize();
    }

    function testWholeSimpleTrackRequiresASnapshotSupplyAtCreation() public {
        MiniMeToken nativeWeight = MiniMeToken(payable(deployCode("NativeETHWeight.sol:NativeETHWeight")));
        ProposalFactory factory = ProposalFactory(
            deployCode(
                "PackedProposalFactory.sol:PackedProposalFactory", abi.encode(nativeWeight, address(0), bytes32(0))
            )
        );
        vm.expectRevert(WeightRequirements.MissingSnapshotSupply.selector);
        factory.createProposal(nativeWeight, delegation, bytes32(0), 4, block.number, 5, SIMPLE);
    }

    function _start(ProposalFactory source) private returns (PackedProposal) {
        return PackedProposal(
            address(source.createProposal(token, delegation, keccak256("action"), 4, block.number, 5, SIMPLE))
        );
    }

    function _record(PackedProposal p, uint256 key, IProposal.Vote choice) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, p.getVoteHash(choice));
        return abi.encodePacked(uint8(choice), r, s, v);
    }

    function _one(address who) private pure returns (address[] memory holders) {
        holders = new address[](1);
        holders[0] = who;
    }

    function testPackedBlankRecountConservesWeightAndKeepsTheStrictThreshold() public {
        address signer = vm.addr(1);
        _mint(signer, 2);
        _mint(voter, 5);
        _mint(delegate, 3);
        _mint(defaultVoter, 6);
        _mint(vm.addr(2), 4);
        _delegate(voter, signer);
        _delegate(signer, defaultVoter);
        PackedProposal p = PackedProposal(
            address(whole.createProposal(token, delegation, bytes32(0), 4, block.number, 5, IProposal.QuorumType.Qualified))
        );
        bytes memory batch = bytes.concat(
            _record(p, 1, BLANK), _record(p, 1, BLANK), _record(p, 2, NO), _record(p, 2, BLANK),
            _record(p, 3, YES), abi.encodePacked(uint8(255), new bytes(65))
        );
        _delegate(delegate, vm.addr(3));
        _vote(p, vm.addr(3), BLANK); // A direct blank overrides the signed approval.
        _vote(p, defaultVoter, YES);
        p.submitBallots(batch);
        _tabulation(p);
        p.processBatchRange(0, batch, 3);
        p.processBatch(0, batch);
        p.countHolders(_one(signer));
        p.countHolders(_one(voter));
        p.countHolders(_one(delegate));
        p.countHolders(_one(defaultVoter));
        p.countHolders(_one(vm.addr(2)));
        assertEq(p.tabulated(voter), signer);
        assertEq(p.results(uint8(BLANK)), 10);
        assertEq(p.results(uint8(CONFLICT)), 4);
        assertEq(p.results(uint8(YES)), 6);
        assertEq(p.coveredWeight(), 20);
        _finalize(p);
        assertFalse(p.isApproved(), "exactly 60% of non-blank supply");
    }

    function testPackedRecountOverEntireElectorate() public {
        address first = vm.addr(1);
        address next = vm.addr(2);
        _delegate(voter, first);
        _delegate(first, next);
        _delegate(defaultVoter, next);
        _delegate(delegate, delegate);
        _mint(voter, 60);
        _mint(defaultVoter, 10);
        _mint(delegate, 5);
        PackedProposal p = _start(whole);

        bytes memory batch = bytes.concat(_record(p, 1, YES), _record(p, 2, YES), _record(p, 2, YES), new bytes(66));
        p.submitBallots(batch);
        bytes32 digest = keccak256(abi.encode(bytes32(0), uint8(1), keccak256(batch), uint256(4)));
        _vote(p, first, YES);
        digest = keccak256(abi.encode(digest, uint8(2), first, uint8(YES)));
        _vote(p, first, NO);
        digest = keccak256(abi.encode(digest, uint8(2), first, uint8(NO)));
        bytes memory opposite = _record(p, 2, NO);
        p.submitBallots(opposite);
        assertEq(p.packedTabulationEnd(), p.voteBlockEnd() + 4);
        digest = keccak256(abi.encode(digest, uint8(1), keccak256(opposite), uint256(1)));
        assertEq(p.inboxDigest(), digest);
        assertEq(p.inboxCount(), 7);
        assertEq(p.batchHash(1), keccak256(opposite));
        vm.expectRevert(PackedProposal.BadBatch.selector);
        p.submitBallots(hex"02");
        vm.expectRevert(PackedProposal.UnsupportedEntry.selector);
        p.voteSigned(keccak256("unavailable ballots"));

        // Even well after the proposed finalization block, incomplete data cannot finalize as an empty veto.
        vm.roll(p.tabulationBlockEnd() + 2);
        vm.expectRevert("Voting ended");
        p.submitBallots(opposite);
        p.processBatch(1, opposite);
        p.processBatchRange(0, batch, 2);
        vm.expectRevert(PackedProposal.BadBatch.selector);
        p.processBatch(0, opposite);
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        p.countHolders(_one(voter));
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        p.finalize();
        p.processBatch(0, batch);
        p.processBatch(0, batch);
        assertEq(p.processedBatches(), 2);
        assertEq(uint8(p.voteMap(next)), uint8(CONFLICT));
        assertEq(uint8(p.voteMap(first)), uint8(NO));
        _mint(voter, 50);
        _delegate(voter, next);
        p.countHolders(_one(voter));
        p.countHolders(_one(voter));
        p.countHolders(_one(defaultVoter));
        assertEq(p.results(uint8(NO)), 60);
        assertEq(p.results(uint8(CONFLICT)), 10);
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        p.finalize();
        p.countHolders(_one(delegate));
        assertEq(p.unrepresented(), 5);
        assertEq(p.coveredWeight(), 75);
        p.finalize();
        assertFalse(p.isApproved());
    }

    function testEnrollAndVoteBlankInOneBlock() public {
        _mint(voter, 3);
        _delegate(voter, delegate);
        PackedProposal p = PackedProposal(
            address(electorate.createProposal(token, delegation, bytes32(0), 4, block.number, 0, IProposal.QuorumType.Simple))
        );
        _vote(p, delegate, YES);
        vm.prank(voter);
        p.enrollAndVote(BLANK);
        assertEq(p.enrolledCount(), 1);
        assertEq(p.inboxCount(), 2);
        _tabulation(p);
        vm.expectRevert("Voting ended");
        p.enrollAndVote(BLANK);
        assertEq(p.enrolledCount(), 1);
        p.countHolders(_one(voter));
        assertEq(p.results(uint8(BLANK)), 3);
        assertEq(p.results(uint8(YES)), 0);
    }

    function testEnrolledSetUsesDistinctHoldersAndAllowsAnUnenrolledDelegate() public {
        _mint(voter, 3);
        _mint(defaultVoter, 97);
        _delegate(voter, delegate);
        PackedProposal p = _start(electorate);
        p.enroll(_one(voter));
        p.enroll(_one(voter));
        p.enroll(_one(address(777)));
        assertEq(p.enrolledCount(), 2);
        _vote(p, delegate, YES);
        _tabulation(p);
        vm.expectRevert("Voting ended");
        p.enroll(_one(defaultVoter));
        vm.expectRevert(abi.encodeWithSelector(PackedProposal.UnknownHolder.selector, defaultVoter));
        p.countHolders(_one(defaultVoter));
        p.countHolders(_one(voter));
        vm.roll(p.tabulationBlockEnd() + 1);
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        p.finalize();
        p.countHolders(_one(address(777)));
        p.finalize();
        assertTrue(p.isApproved());
        assertEq(p.coveredWeight(), 3);
        assertEq(p.results(uint8(YES)), 3);
    }

    function testLongDelegationCanResumeAndVoterFreeCycleTerminates() public {
        for (uint160 i = 1000; i < 1100; ++i) _delegate(address(i), address(i + 1));
        _delegate(address(1100), address(1050));
        _mint(address(1000), 15);
        _mint(address(1010), 5);
        PackedProposal p = _start(whole);
        _vote(p, address(1005), YES);
        _tabulation(p);
        p.countHolders(_one(address(1000)));
        p.countHolders(_one(address(1010)));
        assertFalse(p.counted(address(1010)));
        for (uint256 i; i < 10 && !p.counted(address(1010)); ++i) p.countHolders(_one(address(1010)));
        assertEq(p.coveredWeight(), 20);
        assertEq(p.unrepresented(), 5);
        assertEq(p.results(uint8(YES)), 15);
        _finalize(p);
        assertTrue(p.isApproved());
    }

    function testCanonicalScalarAndRecoveryId() public {
        _mint(vm.addr(1), 1);
        PackedProposal p = _start(whole);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(1, p.getVoteHash(YES));
        bytes memory parity = abi.encodePacked(uint8(YES), r, s, uint8(v - 27));
        (v, r, s) = vm.sign(1, p.getVoteHash(NO));
        uint256 order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
        bytes memory highS =
            abi.encodePacked(uint8(NO), r, bytes32(order - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        bytes memory batch = bytes.concat(parity, highS, abi.encodePacked(uint8(NO), r, s, uint8(29)));
        p.submitBallots(batch);
        _tabulation(p);
        p.processBatch(0, batch);
        p.countHolders(_one(vm.addr(1)));
        _finalize(p);
        assertTrue(p.isApproved());
    }

    function testOptionalProofBindsInboxTrackSnapshotAndSupply() public {
        JournalFixture receiver = new JournalFixture();
        ProposalFactory enabled = _whole(address(receiver), receiver.IMAGE());
        PackedProposal p = _start(enabled);
        PackedProposal veto = _start(enabled);
        _mint(voter, 7);
        _vote(p, voter, YES);
        _vote(veto, voter, NO);
        _tabulation(p);
        vm.setBlockhash(p.voteBlockEnd(), keccak256("canonical close"));
        p.pinSnapshot();
        veto.pinSnapshot();
        uint256[6] memory totals = [uint256(7), 0, 0, 0, 0, 7];
        assertNotEq(p.journalDigest(totals), veto.journalDigest(totals));
        receiver.allow(p.journalDigest(totals));
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        p.submitTallyProof("receipt", 7, 0, 0, 0, 1, 8);
        vm.expectRevert("Invalid receipt");
        veto.submitTallyProof("receipt", 7, 0, 0, 0, 0, 7);
        vm.expectRevert("Invalid receipt");
        p.submitTallyProof("receipt", 0, 7, 0, 0, 0, 7);
        p.submitTallyProof("receipt", 7, 0, 0, 0, 0, 7);
        assertTrue(p.tallyProven());
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        p.countHolders(_one(voter));
        _finalize(p);
        assertTrue(p.isApproved());
        vm.expectRevert(PackedProposal.TallyNotReady.selector);
        veto.finalize();
    }

    function testQualifiedThresholdOverFullUint256Range() public {
        uint256 supply = type(uint256).max;
        uint256 threshold = (supply / 5) * 3;
        vm.mockCall(address(token), abi.encodeWithSelector(token.totalSupplyAt.selector), abi.encode(supply));
        PackedProposal p = PackedProposal(
            address(
                whole.createProposal(token, delegation, bytes32(0), 4, block.number, 5, IProposal.QuorumType.Qualified)
            )
        );
        _vote(p, voter, YES);
        _tabulation(p);
        vm.mockCall(address(token), abi.encodeCall(token.balanceOfAt, (voter, p.voteBlockEnd())), abi.encode(threshold));
        vm.mockCall(
            address(token),
            abi.encodeCall(token.balanceOfAt, (delegate, p.voteBlockEnd())),
            abi.encode(supply - threshold)
        );
        p.countHolders(_one(voter));
        p.countHolders(_one(delegate));
        _finalize(p);
        assertFalse(p.isApproved());
    }

    function testEnrolledReceiptPinsSourceAndKeepsDenominatorSeparateFromWeight() public {
        JournalFixture receiver = new JournalFixture();
        address model =
            deployCode("PackedProposal.sol:PackedProposal", abi.encode(token, true, receiver, receiver.IMAGE()));
        ProposalFactory verified = ProposalFactory(deployCode("ProposalFactory.sol:ProposalFactory", abi.encode(model)));
        vm.expectRevert(PackedProposal.UnsupportedSource.selector);
        verified.createProposal(
            MiniMeToken(payable(address(delegation))), delegation, bytes32(0), 4, block.number, 5, SIMPLE
        );
        _mint(voter, 3);
        _mint(delegate, 97);
        PackedProposal p = PackedProposal(
            address(
                verified.createProposal(
                    token, delegation, bytes32(0), 4, block.number, 5, IProposal.QuorumType.Absolute
                )
            )
        );
        p.enroll(_one(voter));
        _vote(p, voter, YES);
        _tabulation(p);
        vm.setBlockhash(p.voteBlockEnd(), keccak256("enrolled close"));
        p.pinSnapshot();
        receiver.allow(p.journalDigest([uint256(3), 0, 0, 0, 0, 3]));
        vm.expectRevert("Invalid receipt");
        p.submitTallyProof("receipt", 100, 0, 0, 0, 0, 100);
        p.submitTallyProof("receipt", 3, 0, 0, 0, 0, 3);
        _finalize(p);
        assertEq(p.coveredWeight(), 3);
        assertFalse(p.isApproved());
    }
}
