use alloy_primitives::{Address, Bytes, B256};
use anyhow::{ensure, Context, Result};
use bincode::Options;
use risc0_zkvm::{sha::Digest, ExecutorEnv, InnerReceipt, Prover, ProverOpts, Receipt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};
use tempfile::NamedTempFile;
use topic_tally::{
    private::{Config, Record, ENVELOPE_SIZE},
    private_batch::{batch_journal, MAX_BATCH},
};

/// Succinct receipts contain the public journal and a zero-knowledge recursion proof.
/// RISC Zero 3.1 cannot use a Groth16 Ethereum seal as a native recursion assumption.
pub fn composable_admission(
    vm: ExecutorEnv<'_>,
    elf: &[u8],
    image: Digest,
    mode: &str,
    output: &str,
    expected: &[u8],
) -> Result<(Vec<u8>, Option<String>)> {
    let path = Path::new(output);
    ensure!(
        fs::symlink_metadata(path).is_err(),
        "succinct receipt destination already exists"
    );
    let local = crate::local_prover();
    let receipt = local
        .prove_with_opts(vm, elf, &ProverOpts::succinct())?
        .receipt;
    receipt.verify(image)?;
    ensure!(
        matches!(receipt.inner, InnerReceipt::Succinct(_)) && receipt.journal.bytes == expected,
        "expected a verified succinct admission"
    );
    let encoded = bincode::options().serialize(&receipt)?;
    let result = if mode == "compose" {
        (receipt.journal.bytes, None)
    } else {
        let compressed = local.compress(&ProverOpts::groth16(), &receipt)?;
        compressed.verify(image)?;
        crate::ethereum_receipt(compressed)?
    };
    let mut temp = NamedTempFile::new_in(parent_dir(path))?;
    temp.write_all(&encoded)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(path)
        .context("publish the completed succinct receipt")?;
    Ok(result)
}

fn parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

/// Receipt names from an uploaded manifest identify ordinary files alongside that manifest.
/// Exclude components and alternate path syntax on every platform, and refuse symlinks at open.
fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    } // FILE_FLAG_OPEN_REPARSE_POINT
    ensure!(
        fs::symlink_metadata(path)?.is_file(),
        "expected a regular input file"
    );
    let f = options.open(path)?;
    let meta = f.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= limit,
        "input is not a regular file within the size limit"
    );
    let mut bytes = Vec::new();
    f.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= limit, "input exceeds size limit");
    Ok(bytes)
}

fn receipt_path(directory: &Path, name: &str) -> Result<std::path::PathBuf> {
    ensure!(
        name.ends_with(".r0")
            && name.len() <= 128
            && !name.starts_with('.')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')),
        "receiptFile must name a .r0 file in the manifest directory"
    );
    Ok(directory.join(name))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    envelope: Bytes,
    receipt_file: String,
}

pub fn prove_batch(
    elf: &[u8],
    image: Digest,
    mode: &str,
    manifest: &Path,
    output: &Path,
) -> Result<()> {
    ensure!(
        matches!(mode, "prove" | "execute"),
        "expected execute or prove"
    );
    let mut doc: Value = serde_json::from_slice(&read_bounded(manifest, 64 * 1024)?)?;
    let cfg = Config::deserialize(&doc)?;
    let pinned: B256 = serde_json::from_value(doc["batchImageId"].take())?;
    ensure!(
        image.as_bytes() == pinned.as_slice(),
        "local batch program does not match track"
    );
    let entries: Vec<Entry> = serde_json::from_value(doc["entries"].take())?;
    ensure!(
        (1..=MAX_BATCH).contains(&entries.len()),
        "expected 1..32 sponsored envelopes"
    );
    let directory = fs::canonicalize(parent_dir(manifest))?;
    let mut builder = ExecutorEnv::builder();
    let mut envelopes = Vec::with_capacity(entries.len());
    // Inputs reference public receipts only. Bound reads before decoding operator-supplied files.
    const RECEIPT_LIMIT: u64 = 4 * 1024 * 1024;
    for entry in entries {
        ensure!(
            entry.envelope.len() == ENVELOPE_SIZE,
            "invalid envelope size"
        );
        let bytes = read_bounded(
            &receipt_path(&directory, &entry.receipt_file)?,
            RECEIPT_LIMIT,
        )?;
        // bincode 1 varint encoding starts Receipt with its InnerReceipt tag. Accept only
        // Succinct (1) before deserializing, so a nested composite payload is never traversed.
        ensure!(bytes.first() == Some(&1), "expected a succinct receipt");
        let receipt: Receipt = bincode::options()
            .with_limit(RECEIPT_LIMIT)
            .deserialize(&bytes)?;
        ensure!(
            matches!(receipt.inner, InnerReceipt::Succinct(_)),
            "expected a succinct receipt"
        );
        receipt.verify(cfg.admission_image_id.0)?;
        let record = Record {
            kind: 0,
            caller: Address::ZERO,
            envelope: entry.envelope,
        };
        ensure!(
            receipt.journal.bytes == record.journal(&cfg),
            "admission does not match this sponsored envelope"
        );
        envelopes.push(record.envelope);
        builder.add_assumption(receipt);
    }
    let vm = builder.write(&(&cfg, &envelopes))?.build()?;
    let (journal, seal) = crate::run_private_guest(vm, elf, image, mode)?;
    ensure!(
        journal == batch_journal(&cfg, &envelopes),
        "unexpected batch journal"
    );
    let public = json!({"version":1,"chainId":cfg.chain_id,"track":cfg.track,"envelopes":envelopes,"seal":seal});
    fs::write(output, serde_json::to_vec_pretty(&public)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manifest_inputs_must_be_bounded_neighboring_regular_files() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "../../a.r0",
            "/tmp/a.r0",
            "nested/a.r0",
            r"C:\a.r0",
            "a.r0:stream",
            "a.key",
            ".r0",
        ] {
            assert!(receipt_path(dir.path(), name).is_err());
        }
        let input = receipt_path(dir.path(), "ballot-0.r0").unwrap();
        fs::write(&input, b"public receipt").unwrap();
        assert!(read_bounded(&input, 4).is_err());
        assert_eq!(read_bounded(&input, 14).unwrap(), b"public receipt");
        #[cfg(unix)]
        {
            let link = dir.path().join("link.r0");
            std::os::unix::fs::symlink(input, &link).unwrap();
            assert!(read_bounded(&link, 100).is_err());
        }
    }
}
