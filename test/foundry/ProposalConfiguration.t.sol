// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, Proposal} from "./GovernanceFixture.sol";

contract ProposalConfigurationTest is GovernanceFixture {
    function testPreservesConfiguredZeroAndOneBlockDelays() public {
        Proposal zero = _newProposal(SIMPLE, 100, 0);
        Proposal one = _newProposal(SIMPLE, 100, 1);

        assertEq(zero.tabulationBlockDelay(), 0);
        assertEq(one.tabulationBlockDelay(), 1);
        assertEq(zero.tabulationBlockEnd(), zero.voteBlockEnd() + 1);
        assertEq(one.tabulationBlockEnd(), one.voteBlockEnd() + 1);
    }

    function testScheduleRetainsFullWidthAtUint256Boundary() public {
        uint256 start = uint256(1) << 160;
        uint256 votingDelay = uint256(1) << 200;
        uint256 tabulationDelay = type(uint256).max - start - votingDelay;
        Proposal proposal =
            proposalFactory.createProposal(token, delegation, bytes32(0), tabulationDelay, start, votingDelay, SIMPLE);

        assertEq(proposal.blockStart(), start);
        assertEq(proposal.voteBlockEnd(), start + votingDelay);
        assertEq(proposal.tabulationBlockEnd(), type(uint256).max);
        assertEq(proposal.tabulationBlockDelay(), tabulationDelay);
    }
}
