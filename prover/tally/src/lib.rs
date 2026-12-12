//! Deterministic complete tally for the conserving electorate.
pub mod weight_view;
pub use alloy_primitives::U256;
use alloy_primitives::{keccak256, Address, Bytes, B256};
use alloy_sol_types::{sol, SolValue};
use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
use risc0_steel::ethereum::{EthBlockHeader, EthChainSpec, ETH_MAINNET_CHAIN_SPEC};
use risc0_steel::revm::primitives::hardfork::SpecId;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

sol! {
    interface IWeight {
        function balanceOfAt(address holder, uint256 close) external view returns (uint256);
        function totalSupplyAt(uint256 close) external view returns (uint256);
    }
    interface IGraph {
        function delegatedToAt(address holder, uint256 close) external view returns (address);
    }
    interface ICoverage {
        function enrollmentRequired() external view returns (bool);
        function enrolledCount() external view returns (uint256);
        function enrolled(address holder) external view returns (bool);
    }
}

pub fn chain_spec(chain: u64) -> EthChainSpec {
    match chain {
        1 => ETH_MAINNET_CHAIN_SPEC.clone(),
        31337 => EthChainSpec::new_single(chain, SpecId::CANCUN),
        _ => panic!("unsupported chain specification"),
    }
}

/// Steel 3 models mainnet through Osaka. Amsterdam requires these additional header fields.
/// Check the authenticated header so future mainnet blocks cannot silently use Osaka execution rules.
pub fn require_supported_header(chain_id: u64, header: &EthBlockHeader) {
    if chain_id == 1 {
        assert!(
            header.slot_number.is_none() && header.block_access_list_hash.is_none(),
            "Amsterdam and later mainnet headers need an updated proving program"
        );
    } else if chain_id == 31337 {
        assert!(
            header.parent_beacon_block_root.is_some() && header.requests_hash.is_none(),
            "the development chain must use Cancun"
        );
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Election {
    pub chain_id: u64,
    pub track: Address,
    pub action: B256,
    pub token: Address,
    pub delegation: Address,
    pub close: u64,
    pub quorum: u8,
    pub inbox: Vec<Entry>,
    pub holders: Vec<Address>,
    pub nodes: Vec<Address>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Entry {
    Batch(Bytes),
    Direct { voter: Address, choice: u8 },
}

// Solidity Vote discriminants. Null (0) and Conflict (3) are never selectable.
const BALLOT_CHOICES: [u8; 3] = [1, 2, 4];

fn ballot_digests(chain: u64, track: Address) -> [B256; BALLOT_CHOICES.len()] {
    let domain = keccak256((
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
        keccak256("Topic Democracy"), keccak256("1"), U256::from(chain), track,
    ).abi_encode());
    BALLOT_CHOICES.map(|choice| {
        let ballot =
            keccak256((keccak256("Ballot(uint8 choice)"), U256::from(choice)).abi_encode());
        keccak256([&[0x19, 1][..], domain.as_slice(), ballot.as_slice()].concat())
    })
}

fn signed_record(record: &[u8], digests: &[B256; BALLOT_CHOICES.len()]) -> Option<(Address, u8)> {
    let choice = record[0];
    let digest = digests[BALLOT_CHOICES.iter().position(|&c| c == choice)?];
    let sig = Signature::from_slice(&record[1..65]).ok()?;
    if sig.normalize_s().is_some() {
        return None;
    }
    let parity = match record[65] {
        0 | 27 => 0,
        1 | 28 => 1,
        _ => return None,
    };
    let key =
        VerifyingKey::recover_from_prehash(digest.as_slice(), &sig, RecoveryId::from_byte(parity)?)
            .ok()?;
    let voter = Address::from_slice(&keccak256(&key.to_encoded_point(false).as_bytes()[1..])[12..]);
    (!voter.is_zero()).then_some((voter, choice))
}

/// Replay every published byte and direct vote before resolving delegation.
fn participants(e: &Election) -> (B256, u64, BTreeMap<Address, u8>) {
    let mut hash = B256::ZERO;
    let mut count = 0u64;
    let digests = ballot_digests(e.chain_id, e.track);
    let mut direct = BTreeMap::new();
    let mut signed = BTreeMap::new();
    for entry in &e.inbox {
        match entry {
            Entry::Direct { voter, choice } => {
                assert!(BALLOT_CHOICES.contains(choice));
                hash = keccak256((hash, U256::from(2), *voter, U256::from(*choice)).abi_encode());
                count = count.checked_add(1).unwrap();
                direct.insert(*voter, *choice);
            }
            Entry::Batch(bytes) => {
                assert!(!bytes.is_empty() && bytes.len() % 66 == 0);
                let n = u64::try_from(bytes.len() / 66).unwrap();
                hash =
                    keccak256((hash, U256::from(1), keccak256(bytes), U256::from(n)).abi_encode());
                count = count.checked_add(n).unwrap();
                for record in bytes.chunks_exact(66) {
                    if let Some((voter, choice)) = signed_record(record, &digests) {
                        signed
                            .entry(voter)
                            .and_modify(|prev| {
                                if *prev != choice {
                                    *prev = 3;
                                }
                            })
                            .or_insert(choice);
                    }
                }
            }
        }
    }
    signed.extend(direct);
    (hash, count, signed)
}

/// Cache final outcomes so a shared path is traversed once. Zero is an ordinary graph node.
pub fn allocate(
    weights: &[(Address, U256)],
    edges: &BTreeMap<Address, Address>,
    mut choices: BTreeMap<Address, u8>,
) -> [U256; 5] {
    let mut totals = [U256::ZERO; 5]; // unrepresented, reject, approve, conflict, blank
    for &(holder, weight) in weights {
        if weight.is_zero() {
            continue;
        }
        let mut node = holder;
        let mut path = BTreeSet::new();
        let choice = loop {
            if let Some(&choice) = choices.get(&node) {
                break choice;
            }
            if !path.insert(node) {
                break 0;
            }
            node = *edges
                .get(&node)
                .expect("missing authenticated delegation edge");
        };
        for node in path {
            choices.insert(node, choice);
        }
        let bucket = &mut totals[usize::from(choice)];
        *bucket = bucket.checked_add(weight).expect("weight overflow");
    }
    totals
}

pub fn journal(
    e: &Election,
    close_hash: B256,
    balances: Vec<U256>,
    eligible_weight: U256,
    edges: &BTreeMap<Address, Address>,
) -> Vec<u8> {
    assert_eq!(e.holders.len(), balances.len());
    assert!(
        e.holders.windows(2).all(|pair| pair[0] < pair[1]),
        "duplicate or unordered holder"
    );
    assert_eq!(
        balances
            .iter()
            .try_fold(U256::ZERO, |n, v| n.checked_add(*v)),
        Some(eligible_weight),
        "incomplete electorate"
    );
    let (digest, count, choices) = participants(e);
    let weights: Vec<_> = e.holders.iter().copied().zip(balances).collect();
    let [absent, reject, approve, conflict, blank] = allocate(&weights, edges, choices);
    // A static Solidity tuple is the concatenation of its ABI words.
    let mut out = (
        U256::from(e.chain_id),
        e.track,
        e.action,
        e.token,
        e.delegation,
        U256::from(e.close),
        close_hash,
        digest,
        U256::from(count),
        U256::from(e.quorum),
    )
        .abi_encode();
    out.extend((approve, reject, conflict, blank, absent, eligible_weight).abi_encode());
    out
}
