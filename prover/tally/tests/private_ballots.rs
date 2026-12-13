#![cfg(feature = "private-ballots")]
use alloy_primitives::{keccak256, Address, Bytes, B256};
use alloy_sol_types::SolValue;
use k256::ecdsa::SigningKey;
use std::collections::BTreeMap;
use topic_tally::{
    private::{admit, keypair, tally_journal, Command, Config, Record},
    Election, U256,
};

fn account(n: u8) -> Address {
    Address::from([n; 20])
}
fn config(public: B256) -> Config {
    Config {
        chain_id: 31337,
        track: account(10),
        action: B256::from([42; 32]),
        encryption_key: public,
        admission_image_id: B256::from([2; 32]),
        tally_image_id: B256::from([3; 32]),
    }
}
fn sign(cfg: &Config, choice: u8) -> Command {
    let key = SigningKey::from_slice(&[5; 32]).unwrap();
    let account = Address::from_slice(
        &keccak256(&key.verifying_key().to_encoded_point(false).as_bytes()[1..])[12..],
    );
    let salt = B256::from([choice; 32]);
    let domain = keccak256((keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
        keccak256("Topic Democracy"), keccak256("1"),U256::from(cfg.chain_id),cfg.track).abi_encode());
    let structure = keccak256(
        (
            keccak256("PrivateBallot(bytes32 config,uint8 choice,bytes32 salt)"),
            cfg.digest(),
            U256::from(choice),
            salt,
        )
            .abi_encode(),
    );
    let digest = keccak256([&[0x19, 1][..], domain.as_slice(), structure.as_slice()].concat());
    let (sig, id) = key.sign_prehash_recoverable(digest.as_slice()).unwrap();
    let mut bytes = sig.to_bytes().to_vec();
    bytes.push(27 + id.to_byte());
    Command {
        kind: 0,
        account,
        choice,
        salt,
        signature: bytes.into(),
    }
}
fn direct(account: Address, choice: u8) -> Command {
    Command {
        kind: 1,
        account,
        choice,
        salt: B256::from([9; 32]),
        signature: Bytes::new(),
    }
}
fn election(cfg: &Config, holders: Vec<Address>) -> Election {
    Election {
        chain_id: cfg.chain_id,
        track: cfg.track,
        action: cfg.action,
        token: account(11),
        delegation: account(12),
        close: 1234,
        quorum: 2,
        inbox: vec![],
        holders,
        nodes: vec![],
    }
}
fn totals(journal: &[u8]) -> Vec<U256> {
    assert_eq!(journal.len(), 17 * 32);
    journal[12 * 32..]
        .chunks_exact(32)
        .map(U256::from_be_slice)
        .collect()
}

#[test]
fn a_voter_who_reveals_the_command_and_randomness_can_open_their_ciphertext() {
    let (_, public) = keypair([12; 32]);
    let cfg = config(public);
    let command = sign(&cfg, 1);
    let seed = [33; 32];
    let published = admit(&cfg, &command, seed);
    // A third party can check this voluntary opening using the public key alone.
    let reopened = admit(&cfg, &command, seed);
    assert_eq!(reopened.envelope, published.envelope);
    assert_ne!(admit(&cfg, &command, [34; 32]).envelope, published.envelope);
}

#[test]
fn opposing_signatures_and_last_direct_command_route_delegated_weight() {
    let (secret, public) = keypair([11; 32]);
    let cfg = config(public);
    let yes = sign(&cfg, 2);
    let no = sign(&cfg, 1);
    let elector = election(&cfg, vec![account(1), account(2), account(3)]);
    // Two holders reach a zero-weight signer, one through a cycle containing that voter.
    // The third holder's voter-free self-loop contributes to unrepresented weight.
    let edges = [
        (account(1), yes.account),
        (account(2), account(4)),
        (account(4), yes.account),
        (yes.account, account(2)),
        (account(3), account(3)),
    ]
    .into_iter()
    .collect();
    let tally = |records: &[Record]| {
        tally_journal(
            &elector,
            &cfg,
            records,
            secret,
            B256::ZERO,
            [40, 60, 7].map(U256::from).to_vec(),
            U256::from(107),
            &edges,
        )
    };
    let a = admit(&cfg, &yes, [1; 32]);
    let b = admit(&cfg, &yes, [2; 32]);
    assert_ne!(a.envelope, b.envelope);
    assert!(a.caller.is_zero());
    assert_eq!(a.envelope.len(), 166);
    assert_eq!(a.journal(&cfg).len(), 5 * 32);
    let mut records = vec![a, b];
    assert_eq!(
        totals(&tally(&records)),
        [100, 0, 0, 7, 107].map(U256::from)
    );
    records.push(admit(&cfg, &no, [3; 32]));
    assert_eq!(
        totals(&tally(&records)),
        [0, 0, 100, 7, 107].map(U256::from)
    );
    records.push(admit(&cfg, &direct(yes.account, 2), [4; 32]));
    records.push(admit(&cfg, &direct(yes.account, 1), [5; 32]));
    records.push(admit(&cfg, &yes, [6; 32]));
    assert_eq!(
        totals(&tally(&records)),
        [0, 100, 0, 7, 107].map(U256::from)
    );
    let original = tally(&records);
    records.swap(0, 1);
    assert_ne!(
        tally(&records),
        original,
        "even equivalent envelopes commit to publication order"
    );
}

#[test]
fn authorization_and_encryption_bind_chain_track_key_and_direct_caller() {
    let (secret, public) = keypair([11; 32]);
    let cfg = config(public);
    let cmd = sign(&cfg, 2);
    for other in [
        Config {
            chain_id: 1,
            ..cfg.clone()
        },
        Config {
            track: account(4),
            ..cfg.clone()
        },
        Config {
            encryption_key: keypair([17; 32]).1,
            ..cfg.clone()
        },
        Config {
            action: B256::ZERO,
            ..cfg.clone()
        },
    ] {
        assert!(std::panic::catch_unwind(|| admit(&other, &cmd, [4; 32])).is_err());
    }
    let bad_choice = Command {
        choice: 0,
        ..cmd.clone()
    };
    assert!(std::panic::catch_unwind(|| admit(&cfg, &bad_choice, [4; 32])).is_err());
    let record = admit(&cfg, &direct(account(1), 1), [7; 32]);
    let mut bytes = record.envelope.to_vec();
    bytes[165] ^= 1;
    let altered = [
        Record {
            kind: 0,
            caller: Address::ZERO,
            ..record.clone()
        },
        Record {
            caller: account(2),
            ..record.clone()
        },
        Record {
            envelope: bytes.into(),
            ..record.clone()
        },
    ];
    let tally = |record: Record, key| {
        tally_journal(
            &election(&cfg, vec![account(1)]),
            &cfg,
            &[record],
            key,
            B256::ZERO,
            vec![U256::from(8)],
            U256::from(8),
            &BTreeMap::new(),
        )
    };
    for candidate in altered {
        assert!(std::panic::catch_unwind(|| tally(candidate, secret)).is_err());
    }
    assert!(std::panic::catch_unwind(|| tally(record, keypair([27; 32]).0)).is_err());
}

#[test]
fn an_empty_private_inbox_still_requires_full_unique_coverage() {
    let (secret, public) = keypair([11; 32]);
    let cfg = config(public);
    let run = |holders, balances| {
        tally_journal(
            &election(&cfg, holders),
            &cfg,
            &[],
            secret,
            B256::ZERO,
            balances,
            U256::from(8),
            &[(account(1), account(1))].into_iter().collect(),
        )
    };
    assert!(std::panic::catch_unwind(|| run(vec![], vec![])).is_err());
    assert!(
        std::panic::catch_unwind(|| run(vec![account(1), account(1)], vec![U256::from(4); 2]))
            .is_err()
    );
    assert_eq!(
        totals(&run(vec![account(1)], vec![U256::from(8)])),
        [0, 0, 0, 8, 8].map(U256::from)
    );
}
