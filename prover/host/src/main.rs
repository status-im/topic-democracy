use anyhow::{bail, ensure, Context, Result};
use risc0_steel::{ethereum::EthEvmEnv, Contract};
use risc0_zkvm::ExecutorEnv;
use std::{env, fs, time::Instant};
use tally_methods::{TALLY_GUEST_ELF, TALLY_GUEST_ID};
use topic_tally::{chain_spec, Election, ICoverage, IGraph, IWeight, U256};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let Some((elf, image)) =
        topic_prover::select_guest(&args, TALLY_GUEST_ELF, TALLY_GUEST_ID, "TOPIC_TALLY_ELF")?
    else {
        return Ok(());
    };
    let [mode, rpc, election_path, output] = args.as_slice() else {
        bail!("usage: topic-prover image-id | export-elf PATH | <execute|prove> RPC_URL election.json result.json")
    };
    ensure!(mode == "execute" || mode == "prove", "unknown command");
    let election: Election = serde_json::from_slice(&fs::read(election_path)?)?;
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
    let vm = ExecutorEnv::builder()
        .write(&election)?
        .write(&input)?
        .build()?;
    let (journal, seal) = topic_prover::run_guest(vm, &elf, image, mode)?;
    ensure!(journal.len() == 15 * 32, "unexpected guest journal");
    let totals: Vec<_> = journal[10 * 32..]
        .chunks_exact(32)
        .map(|x| alloy_primitives::U256::from_be_slice(x).to_string())
        .collect();
    let result = serde_json::json!({"imageId":format!("0x{image}"), "journal":format!("0x{}",hex::encode(&journal)),
        "seal":seal, "totals":totals});
    fs::write(output, serde_json::to_vec_pretty(&result)?)?;
    Ok(())
}
