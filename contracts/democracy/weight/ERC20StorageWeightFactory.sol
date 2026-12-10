// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {ERC20StorageWeight} from "./ERC20StorageWeight.sol";
import {WETH9Weight} from "./WETH9Weight.sol";
import {ERC20ViewWeight} from "./ERC20ViewWeight.sol";

/// @notice Anyone can create or reuse a historical weight source with a specific ERC-20 accounting policy.
contract ERC20StorageWeightFactory {
    mapping(bytes32 => ERC20StorageWeight) private adapters;
    mapping(address => mapping(bytes32 => WETH9Weight)) public weth9AdapterFor;
    mapping(address => mapping(address => mapping(bytes32 => ERC20ViewWeight))) public viewAdapterFor;

    event AdapterCreated(address indexed asset, address indexed adapter, uint256 balancesSlot, uint256 totalSupplySlot);
    event WETH9AdapterCreated(address indexed asset, address indexed adapter, bytes32 indexed reviewedCodeHash);
    event ViewAdapterCreated(address indexed asset, address indexed verifier, bytes32 indexed imageId, address adapter);

    function getOrCreateView(address asset, address verifier, bytes32 imageId)
        external
        returns (ERC20ViewWeight adapter)
    {
        adapter = viewAdapterFor[asset][verifier][imageId];
        if (address(adapter) == address(0)) {
            adapter = new ERC20ViewWeight(asset, verifier, imageId);
            viewAdapterFor[asset][verifier][imageId] = adapter;
            emit ViewAdapterCreated(asset, verifier, imageId, address(adapter));
        }
    }

    function getOrCreateWETH9(address asset, bytes32 reviewedCodeHash) external returns (WETH9Weight adapter) {
        adapter = weth9AdapterFor[asset][reviewedCodeHash];
        if (address(adapter) == address(0)) {
            adapter = new WETH9Weight(asset, reviewedCodeHash);
            weth9AdapterFor[asset][reviewedCodeHash] = adapter;
            emit WETH9AdapterCreated(asset, address(adapter), reviewedCodeHash);
        }
    }

    function adapterFor(address asset, uint256 balancesSlot, uint256 totalSupplySlot)
        public
        view
        returns (ERC20StorageWeight)
    {
        return adapters[_key(asset, balancesSlot, totalSupplySlot)];
    }

    function getOrCreate(address asset, uint256 balancesSlot, uint256 totalSupplySlot)
        external
        returns (ERC20StorageWeight adapter)
    {
        bytes32 key = _key(asset, balancesSlot, totalSupplySlot);
        adapter = adapters[key];
        if (address(adapter) == address(0)) {
            adapter = new ERC20StorageWeight(asset, balancesSlot, totalSupplySlot);
            adapters[key] = adapter;
            emit AdapterCreated(asset, address(adapter), balancesSlot, totalSupplySlot);
        }
    }

    function _key(address asset, uint256 balancesSlot, uint256 totalSupplySlot) private view returns (bytes32) {
        return keccak256(abi.encode(asset, asset.codehash, balancesSlot, totalSupplySlot));
    }
}
