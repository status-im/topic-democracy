#![no_main]
use risc0_zkvm::guest::env;
use topic_tally::private::{admit, Command, Config};
risc0_zkvm::guest::entry!(main);
fn main() {
    let (config, command, seed): (Config, Command, [u8; 32]) = env::read();
    let record = admit(&config, &command, seed);
    env::commit_slice(&record.journal(&config));
}
