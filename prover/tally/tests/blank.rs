use alloy_primitives::{address, hex, Address, B256, U256};
use alloy_sol_types::SolValue;
use std::collections::BTreeMap;
use topic_tally::{journal, Election, Entry};

const DELEGATE: Address = Address::repeat_byte(0x33);

// Packed viem EIP-712 vectors signed by test key 1 for this chain and track.
// INVALID signs the internal Conflict value, which must be ignored.
const VOTER: Address = address!("7e5f4552091a69125d5dfcb7b8c2659029395bdf");
const BLANK: [u8; 66] = hex!("0489c978d1d1fcb574c81f71f0b4a6cfdd05c88ec62d4fe1320b73868154113d3b44176e968a15aa141d9a7899b4cef69b5abb468976d4341823e0354b3b552f451c");
const YES: [u8; 66] = hex!("02df1733a48c53665bc17f45ad2cac143abf0b1ff50375a656b96459170a1190dd1dbad9756fa5e8081068a3b8f6d688e93147b9c1549abb69503eaf3d03aff2291c");
const INVALID: [u8; 66] = hex!("03e3bb94406ad82fee7a8741a816bc15a12750531bf8eef95ca2fe3209e8a814792490c68dbee199e032daf02c7df4b992884bc500ba6f018c3e433ad6143ea1da1c");

fn totals(inbox: Vec<Entry>) -> [U256; 6] {
    let holder = Address::repeat_byte(0x22);
    let election = Election {
        chain_id: 31337,
        track: Address::repeat_byte(0x11),
        action: B256::ZERO,
        token: Address::repeat_byte(0x44),
        delegation: Address::repeat_byte(0x55),
        close: 21,
        quorum: 0,
        inbox,
        holders: vec![holder, DELEGATE, VOTER],
        nodes: vec![holder, VOTER],
    };
    let edges = BTreeMap::from([(holder, VOTER), (VOTER, DELEGATE)]);
    let bytes = journal(
        &election,
        B256::ZERO,
        vec![U256::from(2), U256::from(3), U256::from(5)],
        U256::from(10),
        &edges,
    );
    assert_eq!(bytes.len(), 16 * 32);
    <[U256; 6]>::abi_decode(&bytes[10 * 32..]).unwrap()
}

#[test]
fn blank_stops_delegation_and_counts_own_and_incoming_weight_once() {
    let vote = || Entry::Direct {
        voter: DELEGATE,
        choice: 1,
    };
    let batch = |records: &[[u8; 66]]| Entry::Batch(records.concat().into());
    assert_eq!(
        totals(vec![vote(), batch(&[INVALID])]),
        [0, 10, 0, 0, 0, 10].map(U256::from)
    );
    assert_eq!(
        totals(vec![vote(), batch(&[BLANK, BLANK])]),
        [0, 3, 0, 7, 0, 10].map(U256::from)
    );
    assert_eq!(
        totals(vec![vote(), batch(&[YES, BLANK])]),
        [0, 3, 7, 0, 0, 10].map(U256::from)
    );
    let direct = |choice| Entry::Direct {
        voter: VOTER,
        choice,
    };
    assert_eq!(
        totals(vec![vote(), direct(2), direct(4), batch(&[YES, BLANK])]),
        [0, 3, 0, 7, 0, 10].map(U256::from)
    );
}
