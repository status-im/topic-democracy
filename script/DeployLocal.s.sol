// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Script} from "forge-std/Script.sol";
import {MiniMeToken, MiniMeTokenFactory} from "../contracts/token/MiniMeToken.sol";
import {TestStatusNetwork} from "../contracts/status/TestStatusNetwork.sol";
import {IDelegation} from "../contracts/democracy/delegation/IDelegation.sol";
import {Delegation} from "../contracts/democracy/delegation/Delegation.sol";
import {DelegationFactory} from "../contracts/democracy/delegation/DelegationFactory.sol";
import {IProposal} from "../contracts/democracy/proposal/IProposal.sol";
import {Proposal} from "../contracts/democracy/proposal/Proposal.sol";
import {ProposalFactory} from "../contracts/democracy/proposal/ProposalFactory.sol";
import {PackedProposalFactory, EnrolledProposalFactory} from "../contracts/democracy/proposal/PackedProposalFactory.sol";
import {NativeETHWeight} from "../contracts/democracy/weight/NativeETHWeight.sol";
import {ERC20StorageWeightFactory} from "../contracts/democracy/weight/ERC20StorageWeightFactory.sol";
import {DemocracyFactory, DemocracyCore, DelegationChoice, SpawnPolicy} from "../contracts/democracy/DemocracyFactory.sol";

contract DeployLocal is Script {
    function run() external {
        require(block.chainid == 31337, "Local deployment only");
        vm.startBroadcast();
        MiniMeTokenFactory tokenFactory = new MiniMeTokenFactory();
        MiniMeToken token = new MiniMeToken(address(tokenFactory), address(0), 0, "Test Token", 18, "TST", true);
        TestStatusNetwork status = new TestStatusNetwork(payable(address(0)), token);
        token.changeController(payable(address(status)));
        status.setOpen(true);

        DelegationFactory delegations = new DelegationFactory(new Delegation());
        ProposalFactory proposals = new ProposalFactory(new Proposal());
        DemocracyFactory democracies = new DemocracyFactory(delegations, proposals);
        DelegationChoice memory fresh = DelegationChoice(IDelegation(address(0)), true, address(0));
        SpawnPolicy memory policy;
        if (vm.envExists("TOPIC_QUORUM_EXCEPTIONS")) {
            policy.quorumExceptions = vm.envAddress("TOPIC_QUORUM_EXCEPTIONS", ",");
        }
        democracies.spawnWithPolicy(
            DemocracyCore(address(0)),
            bytes32(0),
            token,
            fresh,
            fresh,
            0,
            IProposal.QuorumType.Simple,
            [uint256(3), 7, 12],
            bytes32(0),
            policy
        );
        new NativeETHWeight();
        new ERC20StorageWeightFactory();
        new PackedProposalFactory(
            token, vm.envOr("TOPIC_TALLY_VERIFIER", address(0)), vm.envOr("TOPIC_TALLY_IMAGE_ID", bytes32(0))
        );
        new EnrolledProposalFactory();
        vm.stopBroadcast();
    }
}
