// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {DemocracyFixture} from "./Democracy.t.sol";
import {ProposalFactory} from "../../contracts/democracy/proposal/ProposalFactory.sol";
import {IReceiptVerifier} from "../../contracts/common/IReceiptVerifier.sol";
import {BatchPrivateProposal} from "../../contracts/democracy/proposal/BatchPrivateProposalFactory.sol";

// Exercises the same fixed-length wire format as the Ethereum verifier in HTTP and browser tests.
contract PrivateGroth16ShapeFixture is IReceiptVerifier {
    function verify(bytes calldata seal, bytes32 image, bytes32 journal) external pure {
        require(
            seal.length == 260 && bytes32(seal[:32]) == image && bytes32(seal[32:64]) == journal, "Invalid fixture seal"
        );
    }
}

contract PrivateBatchTest is DemocracyFixture {
    function testAggregatedAdmissionsBindExactOrderAndShareThePrivateInbox() public {
        bytes32 batchImage = bytes32(uint256(3));
        proposalFactory = ProposalFactory(
            deployCode(
                "BatchPrivateProposalFactory.sol:BatchPrivateProposalFactory",
                abi.encode(
                    token,
                    false,
                    new PrivateGroth16ShapeFixture(),
                    bytes32(uint256(1)),
                    bytes32(uint256(2)),
                    address(this),
                    batchImage
                )
            )
        );
        BatchPrivateProposal track = BatchPrivateProposal(address(_newProposal(SIMPLE, block.number, 5)));
        track.setEncryptionKey(bytes32(uint256(4)));
        bytes[] memory bodies = new bytes[](2);
        bodies[0] = new bytes(166);
        bodies[1] = new bytes(166);
        bodies[1][0] = 0x11;
        bytes32 a = sha256(bodies[0]);
        bytes32 b = sha256(bodies[1]);
        bytes32 journal = sha256(
            abi.encode(
                track.configDigest(), track.encryptionKey(), uint256(2), uint256(2), sha256(abi.encodePacked(a, b))
            )
        );
        bytes memory seal = abi.encodePacked(batchImage, journal, new bytes(196));
        (bodies[0], bodies[1]) = (bodies[1], bodies[0]);
        vm.expectRevert("Invalid fixture seal");
        track.submitEncryptedBatch(bodies, seal);
        assertEq(track.inboxCount(), 0);
        (bodies[0], bodies[1]) = (bodies[1], bodies[0]);
        track.submitEncryptedBatch(bodies, seal);
        assertEq(track.inboxCount(), 2);
        assertEq(track.envelopeHashAt(1), b);
        bytes32 first = keccak256(abi.encode(bytes32(0), uint256(0), address(0), a));
        assertEq(track.inboxDigest(), keccak256(abi.encode(first, uint256(0), address(0), b)));
    }
}
