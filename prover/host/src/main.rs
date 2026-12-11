use anyhow::{bail, ensure, Result};
use risc0_zkvm::ExecutorEnv;
use std::{env, fs};
use tally_methods::{TALLY_GUEST_ELF, TALLY_GUEST_ID};
use topic_tally::Election;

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
    let input = topic_prover::preflight::closing_input(&election, rpc).await?;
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
