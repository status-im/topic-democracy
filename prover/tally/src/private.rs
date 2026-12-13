//! Private ballot v1, shared byte-for-byte by the voter, coordinator and both guests.
use crate::{allocate, Election, U256};
use alloy_primitives::{keccak256, Address, Bytes, B256};
use alloy_sol_types::SolValue;
use hpke::{
    aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256, rand_core::SeedableRng,
    Deserializable, Kem, OpModeR, OpModeS, Serializable,
};
use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
use rand_chacha::ChaCha20Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const ENVELOPE_SIZE: usize = 166;
type K = X25519HkdfSha256;
fn hash(input: &[u8]) -> B256 {
    B256::from_slice(&Sha256::digest(input))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub chain_id: u64,
    pub track: Address,
    pub action: B256,
    pub encryption_key: B256,
    pub admission_image_id: B256,
    pub tally_image_id: B256,
}
impl Config {
    pub fn digest(&self) -> B256 {
        hash(
            &(
                U256::from(1),
                U256::from(self.chain_id),
                self.track,
                self.action,
                self.encryption_key,
                self.admission_image_id,
                self.tally_image_id,
            )
                .abi_encode(),
        )
    }
    fn command_digest(&self, choice: u8, salt: B256) -> B256 {
        let domain = keccak256((
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Topic Democracy"), keccak256("1"), U256::from(self.chain_id), self.track,
        ).abi_encode());
        let command = keccak256(
            (
                keccak256("PrivateBallot(bytes32 config,uint8 choice,bytes32 salt)"),
                self.digest(),
                U256::from(choice),
                salt,
            )
                .abi_encode(),
        );
        keccak256([&[0x19, 1][..], domain.as_slice(), command.as_slice()].concat())
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Command {
    pub kind: u8,
    pub account: Address,
    pub choice: u8,
    pub salt: B256,
    pub signature: Bytes,
}
impl Command {
    fn plaintext(&self) -> [u8; 118] {
        let mut out = [0; 118];
        out[0] = self.choice;
        out[1..21].copy_from_slice(self.account.as_slice());
        out[21..53].copy_from_slice(self.salt.as_slice());
        match self.kind {
            0 => out[53..].copy_from_slice(&self.signature),
            1 => assert!(self.signature.is_empty(), "direct authority is the caller"),
            _ => panic!("invalid private ballot kind"),
        }
        out
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Record {
    pub kind: u8,
    pub caller: Address,
    pub envelope: Bytes,
}
impl Record {
    pub fn journal(&self, cfg: &Config) -> Vec<u8> {
        (
            cfg.digest(),
            cfg.encryption_key,
            U256::from(self.kind),
            self.caller,
            hash(&self.envelope),
        )
            .abi_encode()
    }
    fn accumulate(&self, previous: B256) -> B256 {
        keccak256(
            (
                previous,
                U256::from(self.kind),
                self.caller,
                hash(&self.envelope),
            )
                .abi_encode(),
        )
    }
}

/// Validate the *same plaintext* that is sealed or opened in the guest.
fn authorized(cfg: &Config, kind: u8, caller: Address, plaintext: &[u8]) -> (Address, u8) {
    assert!(plaintext.len() == 118);
    let choice = plaintext[0];
    let account = Address::from_slice(&plaintext[1..21]);
    assert!(
        matches!(choice, 1 | 2) && !account.is_zero(),
        "invalid command"
    );
    match kind {
        0 => {
            assert!(caller.is_zero());
            let sig = Signature::from_slice(&plaintext[53..117]).expect("invalid signature");
            assert!(sig.normalize_s().is_none(), "noncanonical signature");
            let parity = match plaintext[117] {
                0 | 27 => 0,
                1 | 28 => 1,
                _ => panic!("invalid recovery ID"),
            };
            let digest = cfg.command_digest(choice, B256::from_slice(&plaintext[21..53]));
            let key = VerifyingKey::recover_from_prehash(
                digest.as_slice(),
                &sig,
                RecoveryId::from_byte(parity).unwrap(),
            )
            .expect("invalid signature");
            let signer =
                Address::from_slice(&keccak256(&key.to_encoded_point(false).as_bytes()[1..])[12..]);
            assert!(account == signer, "unauthorized signed command");
        }
        1 => assert!(
            caller == account && plaintext[53..].iter().all(|&x| x == 0),
            "unauthorized direct command"
        ),
        _ => panic!("invalid kind"),
    }
    (account, choice)
}

/// A fresh, private 256-bit seed lets the admission guest reproduce exactly one HPKE encryption.
pub fn admit(cfg: &Config, command: &Command, seed: [u8; 32]) -> Record {
    let caller = if command.kind == 1 {
        command.account
    } else {
        Address::ZERO
    };
    let message = command.plaintext();
    authorized(cfg, command.kind, caller, &message);
    let key = <K as Kem>::PublicKey::from_bytes(cfg.encryption_key.as_slice()).unwrap();
    let aad = (U256::from(command.kind), caller).abi_encode();
    let (enc, ciphertext) = hpke::single_shot_seal::<ChaCha20Poly1305, HkdfSha256, K, _>(
        &OpModeS::Base,
        &key,
        cfg.digest().as_slice(),
        &message,
        &aad,
        &mut ChaCha20Rng::from_seed(seed),
    )
    .expect("invalid election encryption key");
    let envelope = [enc.to_bytes().as_slice(), &ciphertext].concat();
    assert_eq!(envelope.len(), ENVELOPE_SIZE);
    Record {
        kind: command.kind,
        caller,
        envelope: envelope.into(),
    }
}

pub fn keypair(seed: [u8; 32]) -> (B256, B256) {
    let (secret, public) = K::derive_keypair(&seed);
    (
        B256::from_slice(&secret.to_bytes()),
        B256::from_slice(&public.to_bytes()),
    )
}

pub fn tally_journal(
    election: &Election,
    cfg: &Config,
    inbox: &[Record],
    secret: B256,
    close_hash: B256,
    balances: Vec<U256>,
    eligible: U256,
    edges: &BTreeMap<Address, Address>,
) -> Vec<u8> {
    assert!(
        election.track == cfg.track
            && election.action == cfg.action
            && election.chain_id == cfg.chain_id
    );
    assert!(election.inbox.is_empty());
    assert!(
        election.holders.len() == balances.len()
            && election.holders.windows(2).all(|x| x[0] < x[1])
    );
    assert!(
        balances
            .iter()
            .try_fold(U256::ZERO, |sum, x| sum.checked_add(*x))
            == Some(eligible),
        "incomplete electorate"
    );
    let secret = <K as Kem>::PrivateKey::from_bytes(secret.as_slice()).unwrap();
    assert!(
        K::sk_to_pk(&secret).to_bytes().as_slice() == cfg.encryption_key.as_slice(),
        "wrong coordinator key"
    );
    let config = cfg.digest();
    let mut digest = B256::ZERO;
    let mut direct = BTreeMap::new();
    let mut signed = BTreeMap::new();
    for record in inbox {
        assert_eq!(record.envelope.len(), ENVELOPE_SIZE);
        let (enc, ciphertext) = record.envelope.split_at(32);
        let enc = <K as Kem>::EncappedKey::from_bytes(enc).unwrap();
        let aad = (U256::from(record.kind), record.caller).abi_encode();
        let command = hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, K>(
            &OpModeR::Base,
            &secret,
            &enc,
            config.as_slice(),
            ciphertext,
            &aad,
        )
        .expect("invalid encrypted ballot");
        let (voter, choice) = authorized(cfg, record.kind, record.caller, &command);
        if record.kind == 1 {
            direct.insert(voter, choice);
        } else {
            signed
                .entry(voter)
                .and_modify(|prev| {
                    if *prev != choice {
                        *prev = 3
                    }
                })
                .or_insert(choice);
        }
        digest = record.accumulate(digest);
    }
    signed.extend(direct);
    let weights: Vec<_> = election.holders.iter().copied().zip(balances).collect();
    let [absent, reject, approve, conflict] = allocate(&weights, edges, signed);
    let mut out = (
        U256::from(election.chain_id),
        election.track,
        election.action,
        election.token,
        election.delegation,
        U256::from(election.close),
        close_hash,
        digest,
        U256::from(inbox.len()),
        U256::from(election.quorum),
        config,
        cfg.encryption_key,
    )
        .abi_encode();
    out.extend((approve, reject, conflict, absent, eligible).abi_encode());
    out
}
