#![no_main]
use alloy_primitives::B256;
use risc0_steel::ethereum::EthEvmInput;
use risc0_zkvm::guest::env;
use topic_tally::{
    private::{tally_journal, Config, Record},
    Election,
};
risc0_zkvm::guest::entry!(main);
fn main() {
    let election: Election = env::read();
    let (cfg, inbox, secret): (Config, Vec<Record>, B256) = env::read();
    let input: EthEvmInput = env::read();
    let (close_hash, weights, eligible, edges) = tally_guest::closing_state(&election, input);
    env::commit_slice(&tally_journal(
        &election, &cfg, &inbox, secret, close_hash, weights, eligible, &edges,
    ));
}
