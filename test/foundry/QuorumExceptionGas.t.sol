// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {GovernanceFixture, IProposal, MiniMeToken, Proposal} from "./GovernanceFixture.sol";
import {DemocracyCore, DemocracyFactory, DelegationChoice, SpawnPolicy} from "../../contracts/democracy/DemocracyFactory.sol";
import {QuorumExceptions} from "../../contracts/democracy/QuorumExceptions.sol";

contract QuorumExceptionGasTest is GovernanceFixture {
    // No factory depth cap. With cold reads and this call budget, spawnWithPolicy succeeds
    // at 205 parent hops and runs out of gas at 206 (Solidity 0.9.0, Cancun).
    uint256 private constant CALL_GAS = 16_000_000;
    uint256 private constant DEPTH = 205;
    Proposal private approval;
    Proposal private cached;
    DemocracyFactory private factory;

    function _owners() private pure returns (address[] memory owners) {
        owners = new address[](32);
        for (uint256 i; i < owners.length; ++i) owners[i] = address(uint160(1000 + i));
    }

    function setUp() public override {
        super.setUp();
        _mint(voter, 100);
        address[] memory owners = _owners();
        for (uint256 i; i < owners.length; ++i) _mint(owners[i], 4);

        // Leave every checkpoint at the root. The 100 approvals need the 128 excluded units deducted.
        for (uint256 i; i < DEPTH; ++i) {
            token = MiniMeToken(payable(token.createCloneToken("Clone", 18, "CLN", 0, true)));
        }
        factory = DemocracyFactory(
            deployCode("DemocracyFactory.sol:DemocracyFactory", abi.encode(delegationFactory, proposalFactory))
        );
        QuorumExceptions policy = new QuorumExceptions(owners);
        approval = _tabulatedTrack(policy);
        cached = _tabulatedTrack(policy);
        for (uint256 i; i < owners.length; i += 8) cached.cacheQuorumExceptions{gas: CALL_GAS}(8);
        vm.roll(cached.tabulationBlockEnd() + 1);
    }

    function _tabulatedTrack(QuorumExceptions policy) private returns (Proposal track) {
        track = proposalFactory.createProposalWithExceptions(
            token, delegation, bytes32(0), 10, vm.getBlockNumber(), 5, IProposal.QuorumType.Absolute, policy
        );
        _vote(track, voter, YES);
        _tabulation(track);
        track.tabulateDirect(voter);
    }

    function testFactoryAcceptsDeepMiniMeWithAllExceptions() public {
        DelegationChoice memory reuse = DelegationChoice(delegation, false, address(0));
        SpawnPolicy memory policy;
        policy.quorumExceptions = _owners();
        factory.spawnWithPolicy{gas: CALL_GAS}(
            DemocracyCore(address(0)), 0, token, reuse, reuse, 0, IProposal.QuorumType.Absolute,
            [uint256(3), 7, 12], keccak256("manifest"), policy
        );
    }

    function testFinalizeGasWith32InheritedBalances() public {
        Proposal track = approval;
        uint256 beforeGas = gasleft();
        track.finalize();
        uint256 used = beforeGas - gasleft();
        emit log_named_uint("Uncached finalize gas", used);
        assertLt(used, 26_000_000);
        assertTrue(track.isApproved());
    }

    function testFinalizeGasAfterCaching32InheritedBalances() public {
        Proposal track = cached;
        uint256 beforeGas = gasleft();
        track.finalize{gas: CALL_GAS}();
        emit log_named_uint("Cached finalize gas", beforeGas - gasleft());
        assertTrue(track.isApproved());
    }
}
