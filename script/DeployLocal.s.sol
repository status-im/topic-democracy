// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Script} from "forge-std/Script.sol";
import {MiniMeToken, MiniMeTokenFactory} from "../contracts/token/MiniMeToken.sol";
import {TestStatusNetwork} from "../contracts/status/TestStatusNetwork.sol";
import {Delegation} from "../contracts/democracy/delegation/Delegation.sol";
import {DelegationAbstract} from "../contracts/democracy/delegation/DelegationAbstract.sol";
import {DelegationBase} from "../contracts/democracy/delegation/DelegationBase.sol";
import {DelegationInit} from "../contracts/democracy/delegation/DelegationInit.sol";
import {DelegationFactory} from "../contracts/democracy/delegation/DelegationFactory.sol";
import {Proposal} from "../contracts/democracy/proposal/Proposal.sol";
import {ProposalBase} from "../contracts/democracy/proposal/ProposalBase.sol";
import {ProposalInit} from "../contracts/democracy/proposal/ProposalInit.sol";
import {ProposalFactory} from "../contracts/democracy/proposal/ProposalFactory.sol";
import {InstanceAbstract} from "../contracts/deploy/InstanceAbstract.sol";
import {DemocracyFactory, DemocracyCore, DelegationChoice} from "../contracts/democracy/DemocracyFactory.sol";

contract DeployLocal is Script {
    function run() external {
        require(block.chainid == 31337, "Local deployment only");
        vm.startBroadcast();
        MiniMeTokenFactory tokenFactory = new MiniMeTokenFactory();
        MiniMeToken token = new MiniMeToken(address(tokenFactory), address(0), 0, "Test Token", 18, "TST", true);
        TestStatusNetwork status = new TestStatusNetwork(payable(address(0)), token);
        token.changeController(payable(address(status)));
        status.setOpen(true);

        DelegationFactory delegations = new DelegationFactory(
            new DelegationBase(Delegation(address(0))), new DelegationInit(), DelegationAbstract(address(0))
        );
        ProposalFactory proposals =
            new ProposalFactory(new ProposalBase(), new ProposalInit(), InstanceAbstract(address(0)));
        DemocracyFactory democracies = new DemocracyFactory(delegations, proposals);
        DelegationChoice memory fresh = DelegationChoice(Delegation(address(0)), true, address(0));
        democracies.spawn(
            DemocracyCore(address(0)),
            bytes32(0),
            token,
            fresh,
            fresh,
            0,
            Proposal.QuorumType.Simple,
            [uint256(3), 7, 12],
            bytes32(0)
        );
        vm.stopBroadcast();
    }
}
