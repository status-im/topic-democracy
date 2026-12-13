pub mod preflight;
pub mod private_batch;
use anyhow::{bail, Context, Result};
use risc0_zkvm::{
    compute_image_id, default_executor, default_prover, sha::Digest, Executor, ExecutorEnv,
    ExternalProver, InnerReceipt, Prover, ProverOpts,
};
use std::{borrow::Cow, env, fs, path::PathBuf, time::Instant};

/// Export the bundled build, or select the published program for image-id, execution and proof verification.
pub fn select_guest(
    args: &[String],
    bundled: &'static [u8],
    bundled_id: [u32; 8],
    path_variable: &str,
) -> Result<Option<(Cow<'static, [u8]>, Digest)>> {
    if let [command, output] = args {
        if command == "export-elf" {
            fs::write(output, bundled).with_context(|| format!("export guest ELF to {output}"))?;
            println!("0x{}", Digest::from(bundled_id));
            return Ok(None);
        }
    }
    let (elf, image) = match env::var_os(path_variable) {
        Some(path) => {
            let path = PathBuf::from(path);
            let bytes = fs::read(&path)
                .with_context(|| format!("read {path_variable} at {}", path.display()))?;
            let image = compute_image_id(&bytes)
                .with_context(|| format!("compute RISC Zero image ID for {}", path.display()))?;
            (Cow::Owned(bytes), image)
        }
        None => (Cow::Borrowed(bundled), Digest::from(bundled_id)),
    };
    if args == ["image-id"] {
        println!("0x{image}");
        return Ok(None);
    }
    Ok(Some((elf, image)))
}

/// A dry run returns a journal alone. A published seal always comes from a locally verified Groth16 receipt.
pub fn run_guest(
    vm: ExecutorEnv<'_>,
    elf: &[u8],
    image: Digest,
    mode: &str,
) -> Result<(Vec<u8>, Option<String>)> {
    run(vm, elf, image, mode, None)
}

/// Private witnesses are sent exclusively to a local r0vm subprocess. Cloud prover selection
/// through BONSAI_API_KEY or RISC0_PROVER must never redirect a ballot or a decryption key.
pub fn run_private_guest(
    vm: ExecutorEnv<'_>,
    elf: &[u8],
    image: Digest,
    mode: &str,
) -> Result<(Vec<u8>, Option<String>)> {
    let local = local_prover();
    run(vm, elf, image, mode, Some(&local))
}

fn local_prover() -> ExternalProver {
    let path = env::var_os("RISC0_SERVER_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("r0vm"));
    ExternalProver::new("private local prover", path)
}

fn run(
    vm: ExecutorEnv<'_>,
    elf: &[u8],
    image: Digest,
    mode: &str,
    local: Option<&ExternalProver>,
) -> Result<(Vec<u8>, Option<String>)> {
    let start = Instant::now();
    if mode == "execute" {
        let session = match local {
            Some(prover) => prover.execute(vm, elf)?,
            None => default_executor().execute(vm, elf)?,
        };
        eprintln!(
            "Guest execution: {:?}, {} user cycles, {} segments",
            start.elapsed(),
            session.cycles(),
            session.segments.len()
        );
        return Ok((session.journal.bytes, None));
    }
    if mode != "prove" {
        bail!("expected execute or prove");
    }
    let opts = ProverOpts::groth16();
    let info = match local {
        Some(prover) => prover.prove_with_opts(vm, elf, &opts)?,
        None => default_prover().prove_with_opts(vm, elf, &opts)?,
    };
    let receipt = info.receipt;
    receipt.verify(image)?;
    eprintln!(
        "Groth16 proving and local verification: {:?}, {} user cycles, {} segments",
        start.elapsed(),
        info.stats.user_cycles,
        info.stats.segments
    );
    ethereum_receipt(receipt)
}

fn ethereum_receipt(receipt: risc0_zkvm::Receipt) -> Result<(Vec<u8>, Option<String>)> {
    let InnerReceipt::Groth16(proof) = receipt.inner else {
        bail!("expected a real Groth16 receipt")
    };
    let seal = [&proof.verifier_parameters.as_bytes()[..4], &proof.seal].concat();
    Ok((
        receipt.journal.bytes,
        Some(format!("0x{}", hex::encode(seal))),
    ))
}
