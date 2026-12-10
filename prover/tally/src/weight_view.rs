use alloy_primitives::{Address, B256, U256};
use alloy_sol_types::{sol, SolValue};
use serde::{Deserialize, Serialize};

sol! {
    interface IViewSource {
        function asset() external view returns (address);
        function balanceOfAt(address holder, uint256 close) external view returns (uint256);
        function totalSupplyAt(uint256 close) external view returns (uint256);
    }
}

#[derive(Serialize, Deserialize)]
pub struct WeightRequest {
    pub chain_id: u64,
    pub adapter: Address,
    pub close: u64,
    pub holder: Address,
    pub supply: bool,
}

impl WeightRequest {
    pub fn journal(&self, asset: Address, close_hash: B256, value: U256) -> Vec<u8> {
        assert!(!self.supply || self.holder.is_zero());
        (
            U256::from(self.chain_id),
            self.adapter,
            asset,
            U256::from(self.close),
            close_hash,
            self.holder,
            self.supply,
            value,
        )
            .abi_encode()
    }
}
