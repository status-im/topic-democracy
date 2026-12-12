use risc0_steel::ethereum::EthBlockHeader;
use topic_tally::require_supported_header;

#[test]
fn accepts_osaka_and_rejects_amsterdam_mainnet_headers() {
    let mut header = EthBlockHeader::new(Default::default());
    header.inner_mut().requests_hash = Some(Default::default());
    require_supported_header(1, &header);
    header.inner_mut().slot_number = Some(0);
    assert!(std::panic::catch_unwind(|| require_supported_header(1, &header)).is_err());
    header.inner_mut().slot_number = None;
    header.inner_mut().block_access_list_hash = Some(Default::default());
    assert!(std::panic::catch_unwind(|| require_supported_header(1, &header)).is_err());
}

#[test]
fn development_chain_uses_cancun_only() {
    let mut header = EthBlockHeader::new(Default::default());
    assert!(std::panic::catch_unwind(|| require_supported_header(31337, &header)).is_err());
    header.inner_mut().parent_beacon_block_root = Some(Default::default());
    require_supported_header(31337, &header);
    header.inner_mut().requests_hash = Some(Default::default());
    assert!(std::panic::catch_unwind(|| require_supported_header(31337, &header)).is_err());
}
