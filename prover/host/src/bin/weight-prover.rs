use anyhow::{bail, ensure, Context, Result};
use risc0_steel::{ethereum::EthEvmEnv, Contract};
use risc0_zkvm::ExecutorEnv;
use std::{env, fs, time::Instant};
use tally_methods::{WEIGHT_GUEST_ELF, WEIGHT_GUEST_ID};
use topic_prover::{run_guest, select_guest};
use topic_tally::{
    chain_spec,
    weight_view::{IViewSource, WeightRequest},
    U256,
};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let Some((elf, image)) =
        select_guest(&args, WEIGHT_GUEST_ELF, WEIGHT_GUEST_ID, "TOPIC_WEIGHT_ELF")?
    else {
        return Ok(());
    };
    let [mode, rpc, chain_id, adapter, close, field, output] = args.as_slice() else {
        bail!("usage: weight-prover image-id | export-elf PATH | <execute|prove> RPC CHAIN_ID ADAPTER BLOCK HOLDER_OR_supply result.json");
    };
    ensure!(mode == "execute" || mode == "prove", "unknown command");
    let supply = field == "supply";
    let request = WeightRequest {
        chain_id: chain_id.parse()?,
        adapter: adapter.parse()?,
        close: close.parse()?,
        holder: if supply {
            Default::default()
        } else {
            field.parse()?
        },
        supply,
    };
    let spec = chain_spec(request.chain_id);
    let preflight = Instant::now();
    let mut state = EthEvmEnv::builder()
        .rpc(rpc.parse()?)
        .chain_spec(&spec)
        .block_number(request.close)
        .build()
        .await?;
    let mut source = Contract::preflight(request.adapter, &mut state);
    let close = U256::from(request.close);
    source
        .call_builder(&IViewSource::assetCall {})
        .call()
        .await
        .context("adapter asset")?;
    if request.supply {
        source
            .call_builder(&IViewSource::totalSupplyAtCall { close })
            .call()
            .await
            .context("historical supply view")?;
    } else {
        source
            .call_builder(&IViewSource::balanceOfAtCall {
                holder: request.holder,
                close,
            })
            .call()
            .await
            .context("historical balance view")?;
    }
    let input = state
        .into_input()
        .await
        .context("historical state proofs")?;
    eprintln!("Historical state preflight: {:?}", preflight.elapsed());
    let vm = ExecutorEnv::builder()
        .write(&request)?
        .write(&input)?
        .build()?;
    let (journal, seal) = run_guest(vm, &elf, image, mode)?;
    ensure!(journal.len() == 8 * 32, "unexpected weight journal");
    let result = serde_json::json!({"imageId":format!("0x{image}"), "journal":format!("0x{}",hex::encode(journal)), "seal":seal});
    fs::write(output, serde_json::to_vec_pretty(&result)?)?;
    Ok(())
}
