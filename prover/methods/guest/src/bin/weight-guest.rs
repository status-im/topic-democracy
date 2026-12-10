#![no_main]
use risc0_steel::{ethereum::EthEvmInput, Contract, EvmBlockHeader};
use risc0_zkvm::guest::env;
use topic_tally::{
    chain_spec, require_supported_header,
    weight_view::{IViewSource, WeightRequest},
    U256,
};

risc0_zkvm::guest::entry!(main);
fn main() {
    let request: WeightRequest = env::read();
    let input: EthEvmInput = env::read();
    let EthEvmInput::Block(block) = input else {
        panic!("expected an execution block");
    };
    let state = block.into_env(&chain_spec(request.chain_id));
    require_supported_header(request.chain_id, state.header());
    assert_eq!(state.header().number(), request.close);
    let source = Contract::new(request.adapter, &state);
    let asset = source.call_builder(&IViewSource::assetCall {}).call();
    let close = U256::from(request.close);
    // Calling the adapter's live branch at the snapshot gives the underlying ERC-20 the adapter as caller.
    let value = if request.supply {
        source
            .call_builder(&IViewSource::totalSupplyAtCall { close })
            .call()
    } else {
        source
            .call_builder(&IViewSource::balanceOfAtCall {
                holder: request.holder,
                close,
            })
            .call()
    };
    env::commit_slice(&request.journal(asset, state.header().seal(), value));
}
