// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../../token/MiniMeToken.sol";
import {ProposalFactory} from "./ProposalFactory.sol";
import {OptimisticProposal} from "./OptimisticProposal.sol";

/// @notice Deploys packed approval and veto tracks with a pinned verifier and fixed dispute policy.
contract OptimisticProposalFactory is ProposalFactory {
    constructor(
        MiniMeToken source,
        bool useEnrollment,
        address receiptVerifier,
        bytes32 guestImageId,
        address collateral,
        uint256 assertionBond,
        uint256 challengeBond,
        uint256 reviewBlocks,
        uint256 responseBlocks,
        address treasury
    )
        ProposalFactory(new OptimisticProposal(
                source,
                useEnrollment,
                receiptVerifier,
                guestImageId,
                collateral,
                assertionBond,
                challengeBond,
                reviewBlocks,
                responseBlocks,
                treasury
            ))
    {}
}
