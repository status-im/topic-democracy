#![no_main]
use alloy_primitives::{Address, Bytes};
use risc0_zkvm::guest::env;
use topic_tally::{
    private::{Config, Record, ENVELOPE_SIZE},
    private_batch::batch_journal,
};

risc0_zkvm::guest::entry!(main);
fn main() {
    let (cfg, envelopes): (Config, Vec<Bytes>) = env::read();
    let journal = batch_journal(&cfg, &envelopes);
    for envelope in envelopes {
        assert_eq!(envelope.len(), ENVELOPE_SIZE);
        let record = Record {
            kind: 0,
            caller: Address::ZERO,
            envelope,
        };
        env::verify(cfg.admission_image_id.0, &record.journal(&cfg)).unwrap();
    }
    env::commit_slice(&journal);
}
