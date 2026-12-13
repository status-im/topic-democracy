// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @notice One immutable set per governance decision, shared by all tracks created under that policy.
contract QuorumExceptions {
    // Bound the number of historical balance reads required to settle a track.
    uint256 public constant MAX_ACCOUNTS = 32;
    address[] private holders;
    mapping(address => bool) public contains;

    constructor(address[] memory owners) {
        // The zero policy address is the sole empty set and keeps the original tally source.
        require(owners.length != 0, "Empty quorum policy");
        require(owners.length <= MAX_ACCOUNTS, "Too many quorum exceptions");
        for (uint256 i; i < owners.length; ++i) {
            address account = owners[i];
            require(account != address(0), "Invalid quorum exception");
            if (contains[account]) continue;
            contains[account] = true;
            holders.push(account);
        }
    }

    function accounts() external view returns (address[] memory) {
        return holders;
    }
}

abstract contract QuorumPolicy {
    // Precompute this once per implementation instead of embedding the set's runtime in every check.
    bytes32 public immutable quorumPolicyCodeHash = keccak256(type(QuorumExceptions).runtimeCode);
    QuorumExceptions internal exceptions;

    function quorumExceptions() public view returns (address[] memory) {
        if (address(exceptions) == address(0)) return new address[](0);
        return exceptions.accounts();
    }
}
