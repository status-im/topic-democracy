// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {ERC20ViewWeight} from "../../contracts/democracy/weight/ERC20ViewWeight.sol";
import {BlockStateProof} from "../../contracts/democracy/weight/BlockStateProof.sol";
import {ERC20StorageWeightFactory} from "../../contracts/democracy/weight/ERC20StorageWeightFactory.sol";
import {IReceiptVerifier} from "../../contracts/common/IReceiptVerifier.sol";
import {TestToken} from "../../contracts/token/TestToken.sol";

contract ERC20ViewWeightTest is Test {
    bytes32 private constant IMAGE = keccak256("view program");
    bytes32 private constant ANCHOR = keccak256("closing header");
    TestToken private asset;
    ERC20ViewWeight private adapter;
    address private verifier = makeAddr("receipt verifier");
    address private holder = makeAddr("holder");
    uint256 private constant HEIGHT = 50;

    function setUp() external {
        asset = new TestToken();
        // Unit-test stand-in: all inputs revert unless a test explicitly expects the full verifier calldata.
        vm.etch(verifier, hex"60006000fd");
        adapter = new ERC20ViewWeight(address(asset), verifier, IMAGE);
        vm.roll(HEIGHT + 1);
        vm.setBlockhash(HEIGHT, ANCHOR);
    }

    function accept(address who, bool supply, uint256 value) internal returns (bytes memory seal) {
        bytes32 digest =
            sha256(abi.encode(block.chainid, address(adapter), address(asset), HEIGHT, ANCHOR, who, supply, value));
        seal = hex"c001";
        bytes memory expected = abi.encodeCall(IReceiptVerifier.verify, (seal, IMAGE, digest));
        vm.mockCall(verifier, expected, bytes(""));
        vm.expectCall(verifier, expected);
    }

    function testCurrentValuesAndSeparatelyAuthenticatedZero() public {
        vm.prank(holder);
        asset.mint(13);
        assertEq(adapter.balanceOfAt(holder, block.number), 13);
        assertEq(adapter.totalSupplyAt(block.number), 13);
        vm.expectRevert(BlockStateProof.MissingWeight.selector);
        adapter.balanceOfAt(address(0), HEIGHT);
        adapter.submitWeight(HEIGHT, address(0), false, 0, accept(address(0), false, 0));
        assertEq(adapter.balanceOfAt(address(0), HEIGHT), 0);
        vm.expectRevert(BlockStateProof.MissingWeight.selector);
        adapter.totalSupplyAt(HEIGHT);
        adapter.submitWeight(HEIGHT, address(0), true, 11, accept(address(0), true, 11));
        assertEq(adapter.totalSupplyAt(HEIGHT), 11);
        assertEq(adapter.balanceOfAt(address(0), HEIGHT), 0);
    }

    function testBindsEveryWordAndRejectsSwappedModes() public {
        bytes memory seal = accept(holder, false, 7);
        adapter.submitWeight(HEIGHT, holder, false, 7, seal);
        assertEq(adapter.balanceOfAt(holder, HEIGHT), 7);
        vm.expectRevert();
        adapter.submitWeight(HEIGHT, holder, false, 8, seal);
        vm.expectRevert();
        adapter.submitWeight(HEIGHT, holder, false, 7, hex"c002");
        vm.expectRevert(ERC20ViewWeight.UnexpectedSupplyHolder.selector);
        adapter.submitWeight(HEIGHT, holder, true, 7, seal);
        vm.expectRevert();
        adapter.submitWeight(HEIGHT, address(0), true, 7, seal);
        vm.chainId(block.chainid + 1);
        vm.expectRevert();
        adapter.submitWeight(HEIGHT, holder, false, 7, seal);
    }

    function testPinnedSnapshotSurvivesWindowAndFactoryReusesOnlyIdenticalPolicy() public {
        ERC20StorageWeightFactory factory = new ERC20StorageWeightFactory();
        ERC20ViewWeight first = factory.getOrCreateView(address(asset), verifier, IMAGE);
        assertEq(address(first), address(factory.getOrCreateView(address(asset), verifier, IMAGE)));
        assertNotEq(address(first), address(factory.getOrCreateView(address(asset), verifier, bytes32(uint256(1)))));
        vm.expectRevert(ERC20ViewWeight.InvalidViewConfiguration.selector);
        factory.getOrCreateView(address(asset), verifier, bytes32(0));
        adapter.pinBlock(HEIGHT);
        vm.roll(HEIGHT + 400);
        adapter.submitWeight(HEIGHT, holder, false, 9, accept(holder, false, 9));
        assertEq(adapter.balanceOfAt(holder, HEIGHT), 9);
        vm.expectRevert(BlockStateProof.BlockHashUnavailable.selector);
        adapter.submitWeight(HEIGHT - 1, holder, false, 9, hex"c001");
    }
}
