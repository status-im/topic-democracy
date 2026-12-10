// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @dev Minimal offline fixture for the canonical WETH9 balance and reported-supply rules.
contract WrappedLedgerFixture {
    uint256[3] private metadataSlots;
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function totalSupply() external view returns (uint256) {
        return address(this).balance;
    }
}
