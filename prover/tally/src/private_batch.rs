use crate::private::{Config, ENVELOPE_SIZE};
use alloy_primitives::{Bytes, B256, U256};
use alloy_sol_types::SolValue;
use sha2::{Digest, Sha256};
pub const MAX_BATCH: usize = 32;

pub fn batch_journal(cfg: &Config, envelopes: &[Bytes]) -> Vec<u8> {
    assert!(
        (1..=MAX_BATCH).contains(&envelopes.len()),
        "batch size outside 1..32"
    );
    let mut hashes = Sha256::new();
    for envelope in envelopes {
        assert_eq!(envelope.len(), ENVELOPE_SIZE);
        hashes.update(Sha256::digest(envelope));
    }
    (
        cfg.digest(),
        cfg.encryption_key,
        U256::from(2),
        U256::from(envelopes.len()),
        B256::from_slice(&hashes.finalize()),
    )
        .abi_encode()
}
