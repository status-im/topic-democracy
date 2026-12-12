#![no_main]
use risc0_steel::{ethereum::EthEvmInput, Contract, EvmBlockHeader};
use risc0_zkvm::guest::env;
use topic_tally::{
    chain_spec, journal, require_supported_header, Election, ICoverage, IGraph, IWeight, U256,
};
risc0_zkvm::guest::entry!(main);
fn main() {
    let election: Election = env::read();
    let input: EthEvmInput = env::read();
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
    let eligible_weight = if track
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
    env::commit_slice(&journal(
        &election,
        state.header().seal(),
        weights,
        eligible_weight,
        &edges,
    ));
}
