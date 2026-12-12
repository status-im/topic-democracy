// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IProposal, Proposal, IDelegation} from "./GovernanceFixture.sol";
import {Delegation} from "../../contracts/democracy/delegation/Delegation.sol";

contract ProposalBallotsTest is GovernanceFixture {
    function _digest(address proposal, uint256 chainId, IProposal.Vote choice) private pure returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Topic Democracy"),
                keccak256("1"),
                chainId,
                proposal
            )
        );
        bytes32 ballot = keccak256(abi.encode(keccak256("Ballot(uint8 choice)"), choice));
        return keccak256(abi.encodePacked(hex"1901", domain, ballot));
    }

    function _signature(uint256 key, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _leaf(bytes32 digest, address signer, bytes memory sig) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(bytes1(0), digest, signer, sig));
    }

    function _commit(Proposal p, uint256 key, IProposal.Vote choice) private returns (bytes memory sig) {
        bytes32 digest = _digest(address(p), block.chainid, choice);
        assertEq(p.getVoteHash(choice), digest);
        assertEq(p.getVotePrefixedHash(choice), digest);
        sig = _signature(key, digest);
        p.voteSigned(_leaf(digest, vm.addr(key), sig));
    }

    function _reveal(Proposal p, IProposal.Vote choice, uint256 index, bytes memory sig) private {
        p.tabulateSigned(choice, index, new bytes32[](0), sig);
    }

    function testNullAndConflictAreStillNotBallotChoices() public {
        Proposal p = _openProposal();
        vm.expectRevert("Bad _vote parameter");
        p.voteDirect(IProposal.Vote.Null);
        vm.expectRevert("Bad _vote parameter");
        p.voteDirect(CONFLICT);
        vm.expectRevert("Bad _vote parameter");
        p.getVoteHash(IProposal.Vote.Null);
        vm.expectRevert("Bad _vote parameter");
        p.getVoteHash(CONFLICT);
    }

    function testSignedBlankReclaimsOwnWeightAndStopsIncomingDelegation() public {
        address signer = vm.addr(1);
        _mint(signer, 7);
        _mint(voter, 3);
        _mint(delegate, 5);
        _delegate(voter, signer);
        _delegate(signer, delegate);
        Proposal p = _newProposal(IProposal.QuorumType.Absolute, vm.getBlockNumber(), 5);
        _vote(p, delegate, YES);
        bytes memory blank = _commit(p, 1, BLANK);
        bytes memory reject = _commit(p, 1, NO);
        _tabulation(p);
        p.tabulateDirect(delegate);
        p.tabulateDelegated(signer, false);
        p.precomputeDelegation(voter, true);
        p.tabulateDelegated(voter, true);
        assertEq(p.results(uint8(YES)), 15);

        _reveal(p, BLANK, 0, blank);
        assertEq(p.tabulated(signer), signer);
        assertEq(p.results(uint8(BLANK)), 7);
        vm.expectRevert("Source already voted");
        p.tabulateDelegated(signer, true);
        assertEq(p.cachedDelegateOf(voter), signer);
        p.tabulateDelegated(voter, true);
        assertEq(p.results(uint8(BLANK)), 10);
        assertEq(p.results(uint8(YES)), 5);
        assertEq(uint8(p.calculateResult()), uint8(YES));

        // A different signature turns all ten units into conflict and restores the original denominator.
        _reveal(p, NO, 1, reject);
        assertEq(p.results(uint8(BLANK)), 0);
        assertEq(p.results(uint8(CONFLICT)), 10);
        _finalize(p);
        assertFalse(p.isApproved());
    }

    function testMissingBatchIsDistinctFromInvalidProof() public {
        Proposal p = _openProposal();
        bytes memory sig = _signature(1, p.getVoteHash(YES));
        bytes32[] memory proof = new bytes32[](0);
        vm.expectRevert("Unknown ballot batch");
        p.checkSignedVote(YES, 0, proof, sig);
        _commit(p, 1, YES);
        assertEq(p.checkSignedVote(YES, 0, proof, sig), vm.addr(1));
        _tabulation(p);
        vm.expectRevert("Unknown ballot batch");
        p.tabulateSigned(YES, 1, proof, sig);
        vm.expectRevert("Invalid proof");
        p.tabulateSigned(NO, 0, proof, sig);
    }

    function testMerkleProofBindsSignerChoiceChainAndProposal() public {
        address alice = vm.addr(1);
        address bob = vm.addr(2);
        _mint(alice, 6);
        _mint(bob, 4);
        Proposal p = _openProposal();
        Proposal other = _openProposal();
        bytes32 digest = _digest(address(p), block.chainid, YES);
        bytes memory a = _signature(1, digest);
        bytes memory b = _signature(2, digest);
        bytes32 left = _leaf(digest, alice, a);
        bytes32 right = _leaf(digest, bob, b);
        bytes32 root =
            left < right ? keccak256(abi.encodePacked(left, right)) : keccak256(abi.encodePacked(right, left));
        p.voteSigned(root);
        other.voteSigned(root);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = right;
        assertEq(p.checkSignedVote(YES, 0, proof, a), alice);
        vm.expectRevert("Invalid proof");
        p.checkSignedVote(NO, 0, proof, a);
        vm.expectRevert("Invalid proof");
        other.checkSignedVote(YES, 0, proof, a);
        bytes memory wrongChain = _signature(1, _digest(address(p), block.chainid + 1, YES));
        p.voteSigned(_leaf(digest, alice, wrongChain));
        vm.expectRevert("Invalid proof");
        p.checkSignedVote(YES, 1, new bytes32[](0), wrongChain);
        p.voteSigned(_leaf(digest, bob, a));
        vm.expectRevert("Invalid proof");
        p.checkSignedVote(YES, 2, new bytes32[](0), a);

        _tabulation(p);
        p.tabulateSigned(YES, 0, proof, a);
        proof[0] = left;
        p.tabulateSigned(YES, 0, proof, b);
        assertEq(p.results(uint8(YES)), 10);
        _finalize(p);
        assertTrue(p.isApproved());
    }

    function testBallotSignatureChecksCanonicalScalarAndRecoveryId() public {
        Proposal p = _openProposal();
        address signer = vm.addr(1);
        bytes32 digest = _digest(address(p), block.chainid, YES);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(1, digest);
        bytes memory canonical = abi.encodePacked(r, s, v);
        bytes memory parity = abi.encodePacked(r, s, uint8(v - 27));
        p.voteSigned(_leaf(digest, signer, canonical));
        p.voteSigned(_leaf(digest, signer, parity));
        bytes32[] memory proof = new bytes32[](0);
        assertEq(p.checkSignedVote(YES, 0, proof, canonical), signer);
        assertEq(p.checkSignedVote(YES, 1, proof, parity), signer);

        bytes32 firstHighS = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a1;
        vm.expectRevert("Bad signature s");
        p.checkSignedVote(YES, 0, proof, abi.encodePacked(r, firstHighS, v));
        vm.expectRevert("Bad signature version");
        p.checkSignedVote(YES, 0, proof, abi.encodePacked(r, s, uint8(29)));
        vm.expectRevert("Bad signature length");
        p.checkSignedVote(YES, 0, proof, abi.encodePacked(r, s));
        vm.expectRevert("Invalid signature");
        p.checkSignedVote(YES, 0, proof, abi.encodePacked(bytes32(0), bytes32(0), v));
        _tabulation(p);
        _reveal(p, YES, 0, canonical);
        vm.expectRevert("Already voted");
        _reveal(p, YES, 1, parity);
    }

    function testSimpleSignedTieRejects() public {
        _signedQuorum(SIMPLE, 5, 5, false);
    }

    function testSimpleSignedMajorityApproves() public {
        _signedQuorum(SIMPLE, 6, 4, true);
    }

    function testQualifiedSignedTieRejects() public {
        _signedQuorum(IProposal.QuorumType.Qualified, 5, 5, false);
    }

    function testQualifiedQuorumRequiresMoreThanSixtyPercent() public {
        _signedQuorum(IProposal.QuorumType.Qualified, 6, 4, false);
    }

    function _signedQuorum(IProposal.QuorumType quorum, uint256 approvals, uint256 rejects, bool expected) private {
        _mint(vm.addr(1), approvals);
        _mint(vm.addr(2), rejects);
        Proposal p = _newProposal(quorum, vm.getBlockNumber(), 5);
        bytes memory yes = _commit(p, 1, YES);
        bytes memory no = _commit(p, 2, NO);
        _tabulation(p);
        _reveal(p, YES, 0, yes);
        _reveal(p, NO, 1, no);
        _finalize(p);
        assertEq(p.isApproved(), expected);
    }

    function testConflictAfterApprove() public {
        _checkConflict(YES, NO);
    }

    function testConflictAfterReject() public {
        _checkConflict(NO, YES);
    }

    function _checkConflict(IProposal.Vote first, IProposal.Vote second) private {
        address signer = vm.addr(1);
        address nearer = vm.addr(2);
        _mint(signer, 7);
        _mint(nearer, 5);
        _mint(voter, 3);
        _delegate(nearer, signer);
        _delegate(voter, signer);
        Proposal p = _openProposal();
        bytes memory a = _commit(p, 1, first);
        bytes memory b = _commit(p, 1, second);
        bytes memory c = _commit(p, 2, YES);
        _tabulation(p);
        _reveal(p, first, 0, a);
        p.tabulateDelegated(voter, false);
        p.tabulateDelegated(nearer, false);
        assertEq(p.results(uint8(first)), 15);
        _reveal(p, second, 1, b);
        assertEq(uint8(p.voteMap(signer)), uint8(CONFLICT));
        assertEq(p.results(uint8(first)), 0);
        assertEq(p.results(uint8(second)), 0);
        assertEq(p.results(uint8(CONFLICT)), 15);

        _reveal(p, YES, 2, c);
        assertEq(p.results(uint8(CONFLICT)), 10);
        assertEq(p.results(uint8(YES)), 5);
        _finalize(p);
        assertTrue(p.isApproved());
    }

    function testDirectVoteTakesPrecedenceOverSignaturesAndDelegates() public {
        address signer = vm.addr(1);
        _mint(signer, 4);
        _delegate(signer, delegate);
        Proposal p = _openProposal();
        bytes memory sig = _commit(p, 1, YES);
        _vote(p, signer, NO);
        _vote(p, delegate, YES);
        _tabulation(p);
        vm.expectRevert("Already voted directly");
        _reveal(p, YES, 0, sig);
        vm.expectRevert("Source already voted");
        p.tabulateDelegated(signer, true);
        vm.expectRevert("Source already voted");
        p.tabulateDelegated(signer, false);
        assertEq(p.tabulated(signer), address(0));
        p.tabulateDirect(signer);
        assertEq(p.tabulated(signer), signer);
        assertEq(p.results(uint8(NO)), 4);
    }

    function testDefaultDelegateAndLaterSignerTransferWeightBetweenChoices() public {
        address signer = vm.addr(1);
        _mint(defaultVoter, 3);
        _mint(signer, 7);
        Proposal p = _openProposal();
        _vote(p, defaultVoter, NO);
        bytes memory sig = _commit(p, 1, YES);
        _tabulation(p);
        p.tabulateDirect(defaultVoter);
        p.tabulateDelegated(signer, false);
        assertEq(p.tabulated(signer), defaultVoter);
        assertEq(p.results(uint8(NO)), 10);
        vm.expectEmit(address(p));
        emit IProposal.Voted(YES, signer);
        vm.expectEmit(address(p));
        emit IProposal.Claimed(YES, signer, signer);
        vm.expectEmit(address(p));
        emit IProposal.PartialResult(NO, 3);
        vm.expectEmit(address(p));
        emit IProposal.PartialResult(YES, 7);
        _reveal(p, YES, 0, sig);
        assertEq(p.results(uint8(YES)), 7);
        assertEq(p.results(uint8(NO)), 3);
        vm.expectRevert("Source already voted");
        p.tabulateDelegated(signer, false);
    }

    function testClearingChildDefaultUsesParentAtVotingEndAndPreservesIndividualChoices() public {
        Delegation parent = Delegation(address(delegation));
        address holder = makeAddr("holder with explicit delegate");
        address chosen = makeAddr("chosen delegate");
        _delegate(holder, chosen);
        delegation = delegationFactory.createDelegation(parent, address(this), delegate);
        _mint(voter, 5);
        _mint(holder, 2);

        Proposal p = _openProposal();
        _vote(p, defaultVoter, YES);
        _vote(p, delegate, NO);
        _vote(p, chosen, NO);
        uint256 end = p.voteBlockEnd();
        vm.roll(end);
        Delegation(address(delegation)).setDefaultDelegate(address(0));
        _tabulation(p);
        parent.setDefaultDelegate(delegate);

        assertEq(delegation.delegatedToAt(address(0), end - 1), delegate);
        assertEq(delegation.delegatedToAt(address(0), end), defaultVoter);
        assertEq(delegation.delegatedTo(address(0)), delegate);
        p.precomputeDelegation(voter, true);
        p.tabulateDelegated(voter, true);
        p.tabulateDelegated(holder, false);
        assertEq(p.tabulated(voter), defaultVoter);
        assertEq(p.tabulated(holder), chosen);
        assertEq(p.results(uint8(YES)), 5);
        assertEq(p.results(uint8(NO)), 2);
    }

    function testDelegatedBalancesCanBeCorrectedAfterTheLastSignedReveal() public {
        address nearer = vm.addr(1);
        _mint(voter, 8);
        _mint(defaultVoter, 2);
        _delegate(voter, nearer);
        Proposal p = _newProposal(SIMPLE, vm.getBlockNumber(), 3);
        _vote(p, defaultVoter, NO);
        uint256 revealEnd = p.voteBlockEnd() + 3;
        assertEq(p.signedRevealBlockEnd(), revealEnd);
        assertEq(p.tabulationBlockEnd(), revealEnd);
        bytes memory yes = _commit(p, 1, YES);
        assertEq(p.tabulationBlockDelay(), 3);
        assertEq(p.tabulationBlockEnd(), revealEnd + 3);
        vm.roll(p.voteBlockEnd());
        bytes memory other = _commit(p, 2, NO);
        assertEq(p.signedRevealBlockEnd(), revealEnd);
        assertEq(p.tabulationBlockEnd(), revealEnd + 3);

        _tabulation(p);
        p.tabulateDirect(defaultVoter);
        p.tabulateDelegated(voter, false);
        assertEq(p.tabulated(voter), defaultVoter);
        vm.roll(revealEnd);
        _reveal(p, YES, 0, yes);
        // A relayer must refresh each earlier claim when a nearer delegate appears.
        assertEq(p.delegateOf(voter), nearer);
        assertEq(p.tabulated(voter), defaultVoter);
        uint256 beforeRefresh = vm.snapshotState();
        _finalize(p);
        assertEq(p.results(uint8(YES)), 0);
        assertEq(p.results(uint8(NO)), 10);
        assertFalse(p.isApproved());
        assertTrue(vm.revertToStateAndDelete(beforeRefresh));

        vm.roll(revealEnd + 1);
        vm.expectRevert("Signed reveals ended");
        _reveal(p, NO, 1, other);
        p.precomputeDelegation(voter, true);
        vm.roll(p.tabulationBlockEnd());
        p.tabulateDelegated(voter, true);
        assertEq(p.tabulated(voter), nearer);
        assertEq(p.results(uint8(YES)), 8);
        assertEq(p.results(uint8(NO)), 2);
        vm.expectRevert("Tabulation not ended");
        p.finalize();

        vm.roll(p.tabulationBlockEnd() + 1);
        vm.expectRevert("Tabulation ended");
        p.tabulateDelegated(voter, false);
        p.finalize();
        assertTrue(p.isApproved());
    }

    function testEmptyDefaultSelfAndTailWithoutVotersTerminate() public {
        delegation = delegationFactory.createDelegation(IDelegation(address(0)));
        _delegate(voter, delegate);
        _delegate(delegate, defaultVoter);
        _delegate(defaultVoter, delegate);
        address self = makeAddr("self");
        _delegate(self, self);
        Proposal p = _openProposal();
        _tabulation(p);
        address[4] memory sources = [voter, delegate, self, address(0)];
        for (uint256 i; i < sources.length; ++i) {
            vm.expectRevert("No delegate voted");
            p.delegateOf(sources[i]);
            vm.expectRevert("No delegate voted");
            p.cachedDelegateOf(sources[i]);
            vm.expectRevert("No delegate voted");
            p.tabulateDelegated(sources[i], false);
            vm.expectRevert("No delegate voted");
            p.precomputeDelegation(sources[i], true);
        }
    }

    function testCircularClaimsAndCacheRefreshWhenANearerVoterIsRevealed() public {
        address farther = vm.addr(1);
        address nearer = vm.addr(2);
        _mint(voter, 3);
        _mint(delegate, 4);
        _mint(nearer, 5);
        _mint(farther, 6);
        _delegate(voter, delegate);
        _delegate(delegate, nearer);
        _delegate(nearer, farther);
        _delegate(farther, voter);
        Proposal p = _openProposal();
        bytes memory a = _commit(p, 1, YES);
        bytes memory b = _commit(p, 2, YES);
        _tabulation(p);
        _reveal(p, YES, 0, a);
        p.tabulateDelegated(nearer, false);
        p.tabulateDelegated(delegate, false);
        p.precomputeDelegation(delegate, true);
        p.precomputeDelegation(voter, false);
        assertEq(p.cachedDelegateOf(voter), farther);
        p.tabulateDelegated(voter, true);
        assertEq(p.results(uint8(YES)), 18);
        uint256 lastChanged = p.lastTabulationBlock();
        vm.roll(lastChanged + 1);
        _reveal(p, YES, 1, b);
        assertEq(p.cachedDelegateOf(voter), nearer);
        assertEq(p.delegateOf(voter), nearer);
        p.tabulateDelegated(voter, true);
        p.tabulateDelegated(delegate, false);
        assertEq(p.tabulated(voter), nearer);
        assertEq(p.tabulated(delegate), nearer);
        assertEq(p.tabulated(nearer), nearer);
        assertEq(p.results(uint8(YES)), 18);
        assertEq(p.lastTabulationBlock(), lastChanged);
    }

    function testPrecomputeShortensLookupWithoutChangingTheDelegate() public {
        _delegate(voter, delegate);
        _delegate(delegate, defaultVoter);
        _mint(voter, 5);
        Proposal p = _openProposal();
        _vote(p, defaultVoter, YES);
        _tabulation(p);
        p.cachedDelegateOf(voter); // Warm the entire chain before comparing lookups and first claims.
        assertEq(p.cachedDelegateOf(voter), defaultVoter);
        uint256 lookupGas = vm.lastFrameGas().gasTotalUsed;
        uint256 snapshot = vm.snapshotState();
        p.tabulateDelegated(voter, true);
        uint256 tabulationGas = vm.lastFrameGas().gasTotalUsed;
        assertEq(p.tabulated(voter), defaultVoter);
        assertEq(p.results(uint8(YES)), 5);

        assertTrue(vm.revertToStateAndDelete(snapshot));
        p.precomputeDelegation(voter, true);
        assertEq(p.cachedDelegateOf(voter), defaultVoter);
        assertLt(vm.lastFrameGas().gasTotalUsed, lookupGas);
        p.tabulateDelegated(voter, true);
        assertLt(vm.lastFrameGas().gasTotalUsed, tabulationGas);
        assertEq(p.tabulated(voter), defaultVoter);
        assertEq(p.results(uint8(YES)), 5);
        _finalize(p);
        assertTrue(p.isApproved());
    }
}
