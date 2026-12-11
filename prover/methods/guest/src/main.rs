#![no_main]
use risc0_steel::ethereum::EthEvmInput;
use risc0_zkvm::guest::env;
use topic_tally::{journal, Election};
risc0_zkvm::guest::entry!(main);
fn main() {
    let election: Election = env::read();
    let input: EthEvmInput = env::read();
    let (hash, weights, eligible, edges) = tally_guest::closing_state(&election, input);
    env::commit_slice(&journal(&election, hash, weights, eligible, &edges));
}
