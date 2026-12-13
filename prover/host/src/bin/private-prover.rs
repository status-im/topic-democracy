use alloy_primitives::{B256, U256};
use anyhow::{bail, ensure, Context, Result};
use rand::{rngs::OsRng, RngCore};
use risc0_zkvm::ExecutorEnv;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, Write},
};
use tally_methods::{
    ADMISSION_GUEST_ELF, ADMISSION_GUEST_ID, PRIVATE_BATCH_GUEST_ELF, PRIVATE_BATCH_GUEST_ID,
    PRIVATE_TALLY_GUEST_ELF, PRIVATE_TALLY_GUEST_ID,
};
use topic_tally::{
    private::{admit, keypair, Command, Config, Record},
    Election,
};

fn random_seed() -> Result<[u8; 32]> {
    let mut seed = [0; 32];
    OsRng
        .try_fill_bytes(&mut seed)
        .context("operating-system randomness unavailable")?;
    Ok(seed)
}

#[cfg(unix)]
fn new_key_file(path: &str) -> Result<fs::File> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut options = fs::OpenOptions::new();
    let file = options
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .context("create a new coordinator key file")?;
    if file.metadata()?.permissions().mode() & 0o077 != 0 {
        drop(file);
        fs::remove_file(path)?;
        bail!("choose a key directory that supports owner-only permissions, such as your WSL home");
    }
    Ok(file)
}

#[cfg(windows)]
#[path = "../windows_key_file.rs"]
mod windows_key_file;
#[cfg(windows)]
use windows_key_file::new_key_file;

fn keygen(path: &str) -> Result<()> {
    let (secret, public) = keypair(random_seed()?);
    let mut file = new_key_file(path)?;
    writeln!(file, "{secret:#x}")?;
    file.sync_all()?;
    println!("{public:#x}");
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    if let [op, file] = args.as_slice() {
        if op == "keygen" {
            return keygen(file);
        }
    }
    let (program, args) = args
        .split_first()
        .context("expected admission, tally or keygen")?;
    let (bundled, id, variable) = match program.as_str() {
        "batch" => (
            PRIVATE_BATCH_GUEST_ELF,
            PRIVATE_BATCH_GUEST_ID,
            "TOPIC_PRIVATE_BATCH_ELF",
        ),
        "admission" => (
            ADMISSION_GUEST_ELF,
            ADMISSION_GUEST_ID,
            "TOPIC_ADMISSION_ELF",
        ),
        "tally" => (
            PRIVATE_TALLY_GUEST_ELF,
            PRIVATE_TALLY_GUEST_ID,
            "TOPIC_PRIVATE_TALLY_ELF",
        ),
        _ => bail!("expected admission, batch, tally or keygen"),
    };
    let Some((elf, image)) = topic_prover::select_guest(args, bundled, id, variable)? else {
        return Ok(());
    };
    if program == "admission" {
        let (mode,receipt_file) = match args {
            [mode] if matches!(mode.as_str(),"execute"|"prove") => (mode,None),
            [mode,file] if matches!(mode.as_str(),"compose"|"prove") => (mode,Some(file)),
            _ => bail!("usage: private-prover admission execute | prove [NEW_RECEIPT_FILE] | compose NEW_RECEIPT_FILE"),
        };
        let input: Value =
            serde_json::from_reader(io::stdin().lock()).context("invalid local command JSON")?;
        let cfg = Config::deserialize(&input).context("invalid election configuration")?;
        ensure!(
            image.as_bytes() == cfg.admission_image_id.as_slice(),
            "local admission program does not match election"
        );
        let command: Command = serde_json::from_value(input).context("invalid private command")?;
        let seed = random_seed()?;
        let record = admit(&cfg, &command, seed);
        let vm = ExecutorEnv::builder()
            .write(&(&cfg, &command, seed))?
            .build()?;
        let (journal, seal) = if let Some(path) = receipt_file {
            ensure!(
                record.kind == 0,
                "batch composition supports sponsored envelopes only"
            );
            topic_prover::private_batch::composable_admission(
                vm,
                &elf,
                image,
                mode,
                path,
                &record.journal(&cfg),
            )?
        } else {
            topic_prover::run_private_guest(vm, &elf, image, mode)?
        };
        ensure!(
            journal == record.journal(&cfg),
            "unexpected admission journal"
        );
        println!(
            "{}",
            json!({"version":1, "chainId":cfg.chain_id,"track":cfg.track,"kind":record.kind,
            "caller":record.caller,"envelope":record.envelope,"seal":seal})
        );
    } else if program == "batch" {
        let [mode, manifest, output] = args else {
            bail!("usage: private-prover batch <execute|prove> manifest.json result.json")
        };
        topic_prover::private_batch::prove_batch(
            &elf,
            image,
            mode,
            manifest.as_ref(),
            output.as_ref(),
        )?;
    } else {
        let [mode, rpc, election_file, key_file, output] = args else {
            bail!("usage: private-prover tally <execute|prove> RPC election.json secret.key result.json")
        };
        ensure!(
            mode == "prove" || mode == "execute",
            "expected execute or prove"
        );
        let mut document: Value = serde_json::from_slice(&fs::read(election_file)?)?;
        let cfg = Config::deserialize(&document)?;
        ensure!(
            image.as_bytes() == cfg.tally_image_id.as_slice(),
            "local tally program does not match election"
        );
        let inbox: Vec<Record> = serde_json::from_value(document["inbox"].take())?;
        document["inbox"] = json!([]);
        let election: Election = serde_json::from_value(document)?;
        let secret: B256 = fs::read_to_string(key_file)?
            .trim()
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid coordinator key file"))?;
        let input = topic_prover::preflight::closing_input(&election, rpc).await?;
        let vm = ExecutorEnv::builder()
            .write(&election)?
            .write(&(&cfg, &inbox, secret))?
            .write(&input)?
            .build()?;
        let (journal, seal) = topic_prover::run_private_guest(vm, &elf, image, mode)?;
        ensure!(journal.len() == 17 * 32, "unexpected tally journal length");
        let totals: Vec<_> = journal[12 * 32..]
            .chunks_exact(32)
            .map(|word| U256::from_be_slice(word).to_string())
            .collect();
        let result = json!({"imageId":format!("0x{image}"),"journal":format!("0x{}",hex::encode(journal)), "totals":totals, "seal":seal});
        fs::write(output, serde_json::to_vec_pretty(&result)?)?;
    }
    Ok(())
}
