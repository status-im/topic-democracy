use anyhow::{Context, Result};
use risc0_steel::{
    ethereum::{EthEvmEnv, EthEvmInput},
    Contract,
};
use std::time::Instant;
use topic_tally::{chain_spec, Election, ICoverage, IGraph, IWeight, U256};

pub async fn closing_input(election: &Election, rpc: &str) -> Result<EthEvmInput> {
    let preflight = Instant::now();
    let spec = chain_spec(election.chain_id);
    let mut state = EthEvmEnv::builder()
        .rpc(rpc.parse()?)
        .chain_spec(&spec)
        .block_number(election.close)
        .build()
        .await?;
    let close = U256::from(election.close);
    let mut track = Contract::preflight(election.track, &mut state);
    let enrolled = track
        .call_builder(&ICoverage::enrollmentRequiredCall {})
        .call()
        .await?;
    if enrolled {
        track
            .call_builder(&ICoverage::enrolledCountCall {})
            .call()
            .await?;
        for &holder in &election.holders {
            track
                .call_builder(&ICoverage::enrolledCall { holder })
                .call()
                .await?;
        }
    }
    let mut weight = Contract::preflight(election.token, &mut state);
    if !enrolled {
        let supply = IWeight::totalSupplyAtCall { close };
        let mut call = weight.call_builder(&supply);
        call.tx.caller = election.track;
        call.call().await.context("closing supply")?;
    }
    for &holder in &election.holders {
        let args = IWeight::balanceOfAtCall { holder, close };
        let mut call = weight.call_builder(&args);
        call.tx.caller = election.track;
        call.call().await.context("closing balance")?;
    }
    let mut graph = Contract::preflight(election.delegation, &mut state);
    for &holder in &election.nodes {
        let args = IGraph::delegatedToAtCall { holder, close };
        let mut call = graph.call_builder(&args);
        call.tx.caller = election.track;
        call.call().await.context("closing delegation")?;
    }
    let input = state
        .into_input()
        .await
        .context("historical state proofs")?;
    eprintln!("Historical state preflight: {:?}", preflight.elapsed());
    Ok(input)
}
