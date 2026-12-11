// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {ProposalFactory} from "./ProposalFactory.sol";
import {PrivateProposal} from "./PrivateProposal.sol";

/// @notice New clones pin the private program pair, coordinator and voting source in their selected implementation.
contract PrivateProposalFactory is ProposalFactory {
    constructor(
        MiniMeToken source,
        bool useEnrollment,
        address verifier,
        bytes32 admissionImageId,
        bytes32 imageId,
        address coordinator
    ) ProposalFactory(new PrivateProposal(source, useEnrollment, verifier, admissionImageId, imageId, coordinator)) {}
}
