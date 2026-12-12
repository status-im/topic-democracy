// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {MiniMeToken} from "../token/MiniMeToken.sol";
import {ERC20Token} from "../token/ERC20Token.sol";

interface IElectorateRestriction {
    function electorateRestriction() external view returns (bytes32);
}

/// @dev Check only the extra reads a topic's quorum and bond settings need.
library WeightRequirements {
    error MissingSnapshotSupply();
    error MissingTokenAllowance();
    error EnrollmentRequired();

    bytes32 internal constant ENROLLED_ONLY = keccak256("Topic Democracy: enrolled electorate only");
    bytes32 internal constant SINGLE_SNAPSHOT = keccak256("Topic Democracy: single closing snapshot");
    // The reviewed canonical WETH9 runtime, including its compiler metadata.
    bytes32 private constant WETH9_CODE_HASH = 0xd0a06b12ac47863b5c7be4185c2deaad1c61557033f56c7d4ea74429cbb25e23;

    function assetRestriction(address asset) internal view returns (bytes32) {
        return asset.codehash == WETH9_CODE_HASH ? ENROLLED_ONLY : bytes32(0);
    }

    function requireReusableSource(MiniMeToken source) internal view {
        require(
            _optionalWord(address(source), IElectorateRestriction.electorateRestriction.selector) != SINGLE_SNAPSHOT,
            "Single snapshot source"
        );
    }

    function requireConservingSource(MiniMeToken source) internal view {
        address adapter = address(source);
        if (_optionalWord(adapter, IElectorateRestriction.electorateRestriction.selector) == ENROLLED_ONLY) {
            revert EnrollmentRequired();
        }
        // Earlier WETH9Weight deployments declare account-balance supply and pin the underlying runtime hash.
        if (_optionalWord(adapter, bytes4(keccak256("supplyFromAccountBalance()"))) == bytes32(uint256(1))) {
            bytes32 underlying = _optionalWord(adapter, bytes4(keccak256("asset()")));
            address asset = address(uint160(uint256(underlying)));
            if (underlying == bytes32(uint256(uint160(asset))) && asset.code.length != 0
                && _optionalWord(adapter, bytes4(keccak256("tokenCodeHash()"))) == asset.codehash) {
                revert EnrollmentRequired();
            }
        }
    }

    function _optionalWord(address source, bytes4 selector) private view returns (bytes32) {
        (bool ok, bytes memory value) = source.staticcall(abi.encodeWithSelector(selector));
        return ok && value.length == 32 ? bytes32(value) : bytes32(0);
    }

    function requireSupply(MiniMeToken token) internal view {
        (bool ok, bytes memory result) = address(token).staticcall(abi.encodeCall(token.totalSupplyAt, (block.number)));
        if (!ok || result.length < 32) revert MissingSnapshotSupply();
    }

    function requireTokenBond(ERC20Token token) internal view {
        // The bond is paid via transferFrom. Probe its allowance API without moving funds.
        (bool ok, bytes memory result) =
            address(token).staticcall(abi.encodeCall(token.allowance, (address(this), address(this))));
        if (!ok || result.length < 32) revert MissingTokenAllowance();
    }
}
