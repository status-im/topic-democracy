// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {ProposalFactory} from "./ProposalFactory.sol";
import {PackedProposal} from "./PackedProposal.sol";

/// @notice Complete electorate for a specific governance-reviewed, balance-conserving source.
contract PackedProposalFactory is ProposalFactory {
    constructor(MiniMeToken source, address verifier, bytes32 imageId)
        ProposalFactory(new PackedProposal(source, false, verifier, imageId))
    {}
}

/// @notice Complete electorate over holders admitted on this track; suitable for native ETH and other balance sources.
contract EnrolledProposalFactory is ProposalFactory {
    constructor() ProposalFactory(new PackedProposal(MiniMeToken(payable(address(0))), true, address(0), bytes32(0))) {}
}

/// @notice Receipt-enabled enrollment for a reviewed adapter whose current and proven historical units agree.
contract VerifiedEnrolledProposalFactory is ProposalFactory {
    constructor(MiniMeToken source, address verifier, bytes32 imageId)
        ProposalFactory(new PackedProposal(source, true, verifier, imageId))
    {
        require(verifier != address(0), "Missing receipt verifier");
    }
}
