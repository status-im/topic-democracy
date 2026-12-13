use alloy_primitives::{Address, B256};
use risc0_steel::{ethereum::EthEvmInput, Contract, EvmBlockHeader};
use std::collections::BTreeMap;
use topic_tally::{
    chain_spec, require_supported_header, Election, ICoverage, IGraph, IWeight, U256,
};

/// Authenticate the electorate and delegation reads under the same closing state in either tally program.
pub fn closing_state(
    election: &Election,
    input: EthEvmInput,
) -> (B256, Vec<U256>, U256, BTreeMap<Address, Address>) {
    let EthEvmInput::Block(block) = input else {
        panic!("expected execution block input");
    };
    let state = block.into_env(&chain_spec(election.chain_id));
    require_supported_header(election.chain_id, state.header());
    assert_eq!(state.header().number(), election.close);
    let close = U256::from(election.close);
    let weight = Contract::new(election.token, &state);
    let graph = Contract::new(election.delegation, &state);
    let weights: Vec<_> = election
        .holders
        .iter()
        .map(|&holder| {
            let args = IWeight::balanceOfAtCall { holder, close };
            let mut call = weight.call_builder(&args);
            call.tx.caller = election.track;
            call.call()
        })
        .collect();
    let track = Contract::new(election.track, &state);
    let supply = if track
        .call_builder(&ICoverage::enrollmentRequiredCall {})
        .call()
    {
        assert_eq!(
            track.call_builder(&ICoverage::enrolledCountCall {}).call(),
            U256::from(weights.len())
        );
        for &holder in &election.holders {
            assert!(track
                .call_builder(&ICoverage::enrolledCall { holder })
                .call());
        }
        weights
            .iter()
            .try_fold(U256::ZERO, |n, weight| n.checked_add(*weight))
            .unwrap()
    } else {
        let args = IWeight::totalSupplyAtCall { close };
        let mut call = weight.call_builder(&args);
        call.tx.caller = election.track;
        call.call()
    };
    let edges = election
        .nodes
        .iter()
        .map(|&holder| {
            let args = IGraph::delegatedToAtCall { holder, close };
            let mut call = graph.call_builder(&args);
            call.tx.caller = election.track;
            (holder, call.call())
        })
        .collect();
    (state.header().seal(), weights, supply, edges)
}
