// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {BlockStateProof} from "./BlockStateProof.sol";
import {StateProofVerifier} from "ethereum-state-proofs/StateProofVerifier.sol";

interface IERC20WeightSource {
    function balanceOf(address holder) external view returns (uint256);
    function totalSupply() external view returns (uint256);
}

/// @notice Historical raw weights for a non-upgradeable token with a uint256 balance mapping and supply slot.
/// @dev The democracy selects the adapter after checking the token's storage layout. Anyone can provide witnesses.
contract ERC20StorageWeight is BlockStateProof {
    error InvalidToken();
    error IncorrectTokenCode();
    error MissingStorageRoot();

    IERC20WeightSource public immutable asset;
    bytes32 public immutable tokenCodeHash;
    uint256 public immutable balancesSlot;
    uint256 public immutable totalSupplySlot;
    mapping(uint256 => bytes32) public storageRoots;
    mapping(uint256 => mapping(bytes32 => ProvenValue)) private weights;

    constructor(address token, uint256 balancesSlot_, uint256 totalSupplySlot_) {
        if (token.code.length == 0) revert InvalidToken();
        asset = IERC20WeightSource(token);
        tokenCodeHash = token.codehash;
        balancesSlot = balancesSlot_;
        totalSupplySlot = totalSupplySlot_;
    }

    /// @notice Authenticate the token's storage root once for everyone using this snapshot.
    function proveToken(uint256 height, bytes calldata headerRlp, bytes[] calldata accountProof) external {
        bytes32 stateRoot = _verifyHeader(height, headerRlp);
        StateProofVerifier.Account memory account = _account(stateRoot, address(asset), accountProof);
        if (!account.exists || account.codeHash != tokenCodeHash) revert IncorrectTokenCode();
        storageRoots[height] = account.storageRoot;
    }

    function proveBalance(uint256 height, address holder, bytes[] calldata storageProof) external returns (uint256) {
        return _prove(height, _balanceKey(holder), storageProof);
    }

    function proveSupply(uint256 height, bytes[] calldata storageProof) external returns (uint256) {
        return _prove(height, bytes32(totalSupplySlot), storageProof);
    }

    /// @dev The democracy factory probes the current height at creation. Closed tracks always read proven history.
    function balanceOfAt(address holder, uint256 height) external view returns (uint256) {
        if (height == block.number) return asset.balanceOf(holder);
        return _read(height, _balanceKey(holder));
    }

    function totalSupplyAt(uint256 height) external view returns (uint256) {
        if (height == block.number) return asset.totalSupply();
        return _read(height, bytes32(totalSupplySlot));
    }

    function _balanceKey(address holder) private view returns (bytes32) {
        return keccak256(abi.encode(holder, balancesSlot));
    }

    function _read(uint256 height, bytes32 slot) private view returns (uint256) {
        ProvenValue storage saved = weights[height][slot];
        if (!saved.known) revert MissingWeight();
        return saved.value;
    }

    function _prove(uint256 height, bytes32 slot, bytes[] calldata proof) private returns (uint256) {
        bytes32 root = storageRoots[height];
        if (root == bytes32(0)) revert MissingStorageRoot();
        StateProofVerifier.SlotValue memory result =
            StateProofVerifier.extractSlotValueFromProof(keccak256(abi.encode(slot)), root, _nodes(proof));
        // Ethereum omits zero-valued slots. A verified exclusion is a known zero.
        weights[height][slot] = ProvenValue(result.value, true);
        return result.value;
    }
}
