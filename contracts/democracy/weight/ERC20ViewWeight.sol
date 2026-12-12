// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {BlockStateProof} from "./BlockStateProof.sol";
import {IERC20WeightSource} from "./ERC20BalanceWeight.sol";
import {IReceiptVerifier} from "../../common/IReceiptVerifier.sol";
import {WeightRequirements} from "../WeightRequirements.sol";

/// @notice Accepts authenticated balanceOf or totalSupply results from an ERC-20 at a canonical closing block.
contract ERC20ViewWeight is BlockStateProof {
    error InvalidViewConfiguration();
    error UnexpectedSupplyHolder();

    IERC20WeightSource public immutable asset;
    IReceiptVerifier public immutable verifier;
    bytes32 public immutable imageId;

    mapping(uint256 => mapping(address => ProvenValue)) private balances;
    mapping(uint256 => ProvenValue) private supplies;

    event WeightVerified(uint256 indexed height, address indexed holder, bool supply, uint256 value);

    function electorateRestriction() external view returns (bytes32) {
        return WeightRequirements.assetRestriction(address(asset));
    }

    constructor(address token, address receiptVerifier, bytes32 program) {
        if (token.code.length == 0 || receiptVerifier.code.length == 0 || program == bytes32(0)) {
            revert InvalidViewConfiguration();
        }
        asset = IERC20WeightSource(token);
        verifier = IReceiptVerifier(receiptVerifier);
        imageId = program;
    }

    function weightJournalDigest(uint256 height, address holder, bool supply, uint256 value)
        public
        view
        returns (bytes32)
    {
        if (supply && holder != address(0)) revert UnexpectedSupplyHolder();
        bytes32 anchor = blockHashes[height];
        if (anchor == bytes32(0)) revert BlockHashUnavailable();
        return sha256(abi.encode(block.chainid, address(this), address(asset), height, anchor, holder, supply, value));
    }

    function submitWeight(uint256 height, address holder, bool supply, uint256 value, bytes calldata seal) external {
        pinBlock(height);
        verifier.verify(seal, imageId, weightJournalDigest(height, holder, supply, value));
        if (supply) supplies[height] = ProvenValue(value, true);
        else balances[height][holder] = ProvenValue(value, true);
        emit WeightVerified(height, holder, supply, value);
    }

    function balanceOfAt(address holder, uint256 height) external view returns (uint256) {
        if (height == block.number) return asset.balanceOf(holder);
        return _read(balances[height][holder]);
    }

    function totalSupplyAt(uint256 height) external view returns (uint256) {
        if (height == block.number) return asset.totalSupply();
        return _read(supplies[height]);
    }

    function _read(ProvenValue storage saved) private view returns (uint256) {
        if (!saved.known) revert MissingWeight();
        return saved.value;
    }
}
