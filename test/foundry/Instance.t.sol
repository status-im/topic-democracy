// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

import {Test} from "forge-std/Test.sol";
import {Instance} from "../../contracts/deploy/Instance.sol";
import {IInstance, InstanceStorage} from "../../contracts/deploy/IInstance.sol";
import {InstanceFactory, TypedInstanceFactory} from "../../contracts/deploy/InstanceFactory.sol";
import {GovernanceFixture, ProposalBase} from "./GovernanceFixture.sol";

abstract contract InstanceFixtureState is InstanceStorage {
    uint256 public value;
    address public caller;
}

contract InstanceFixtureBase is InstanceFixtureState {
    error ValueMismatch(uint256 actual, uint256 expected);

    function echo(bytes calldata payload) external payable returns (bytes memory) {
        value = msg.value;
        caller = msg.sender;
        return payload;
    }

    function checkValue(uint256 expected) external view {
        if (expected != value) revert ValueMismatch(value, expected);
    }

    receive() external payable {
        value += msg.value;
    }
}

contract InstanceFixtureInit is InstanceFixtureState {
    error InvalidSeed();

    function configure(uint256 seed) external payable {
        if (seed == 0) revert InvalidSeed();
        value = seed;
        caller = msg.sender;
    }
}

contract FallbackInitializer is InstanceStorage {
    fallback() external {}
}

contract InstanceTest is Test {
    InstanceFixtureBase private implementation;
    InstanceFixtureInit private initializer;
    InstanceFactory private factory;
    IInstance private constant NONE = IInstance(address(0));

    function setUp() public {
        implementation = new InstanceFixtureBase();
        initializer = new InstanceFixtureInit();
        factory = new InstanceFactory(implementation, initializer);
    }

    function assertRuntime(address deployed, address target) private view {
        bytes memory runtime = abi.encodePacked(hex"363d3d373d3d3d363d73", target, hex"5af43d82803e903d91602b57fd5bf3");
        assertEq(deployed.code, runtime);
        assertEq(address(IInstance(deployed).base()), target);
    }

    function testFactoryCreateInstallsRuntimeAndKeepsInitializerStateLocal() public {
        bytes memory initCall = abi.encodeCall(initializer.configure, (41));
        address predicted = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        vm.expectEmit(address(factory));
        emit TypedInstanceFactory.InstanceCreated(IInstance(predicted));
        (bool created,) = address(factory).call(initCall);
        assertTrue(created);
        assertRuntime(predicted, address(implementation));
        InstanceFixtureBase instance = InstanceFixtureBase(payable(predicted));
        assertEq(instance.value(), 41);
        assertEq(instance.caller(), address(factory));
        assertEq(initializer.value(), 0);
        assertEq(implementation.value(), 0);
    }

    function testForwardsPayableCallsReturnBytesAndTypedReverts() public {
        Instance proxy = new Instance{value: 1 ether}(implementation, NONE, "");
        InstanceFixtureBase instance = InstanceFixtureBase(payable(address(proxy)));
        bytes memory payload = bytes("unaligned return payload larger than one word");
        (bool ok, bytes memory returned) = address(instance).call{value: 73}(abi.encodeCall(instance.echo, (payload)));
        assertTrue(ok);
        assertEq(returned, abi.encode(payload));
        assertEq(instance.caller(), address(this));
        (ok,) = address(instance).call{value: 2}("");
        assertTrue(ok);
        assertEq(instance.value(), 75);
        assertEq(address(instance).balance, 1 ether + 75);
        assertEq(address(implementation).balance, 0);
        vm.expectRevert(abi.encodeWithSelector(InstanceFixtureBase.ValueMismatch.selector, 75, 1));
        instance.checkValue(1);
    }

    function testCreate2PredictionBindsInitializerAndImplementation() public {
        bytes memory initCall = abi.encodeCall(initializer.configure, (7));
        uint256 salt = 256;
        address predicted = factory.predictInstanceAddress(implementation, initializer, initCall, salt);
        assertNotEq(predicted, factory.predictInstanceAddress(new InstanceFixtureBase(), initializer, initCall, salt));
        assertNotEq(
            predicted, factory.predictInstanceAddress(implementation, new InstanceFixtureInit(), initCall, salt)
        );
        bytes memory otherCall = abi.encodeCall(initializer.configure, (8));
        address second = factory.predictInstanceAddress(implementation, initializer, otherCall, salt);
        assertNotEq(predicted, second);
        vm.expectEmit(address(factory));
        emit TypedInstanceFactory.DeterministicInstanceCreated(IInstance(predicted), implementation);
        assertEq(address(factory.newInstance(implementation, initializer, initCall, salt)), predicted);
        assertEq(address(factory.newInstance(implementation, initializer, otherCall, salt)), second);
        assertRuntime(predicted, address(implementation));
        assertEq(InstanceFixtureBase(payable(second)).value(), 8);
        vm.expectRevert();
        factory.newInstance{gas: 200_000}(implementation, initializer, initCall, salt);
        assertEq(InstanceFixtureBase(payable(predicted)).value(), 7);
    }

    function testInitializationErrorBubblesAndLeavesPredictedAddressEmpty() public {
        bytes memory initCall = abi.encodeCall(initializer.configure, (0));
        address predicted = factory.predictInstanceAddress(implementation, initializer, initCall, 12);
        vm.expectRevert(InstanceFixtureInit.InvalidSeed.selector);
        factory.newInstance(implementation, initializer, initCall, 12);
        assertEq(predicted.code.length, 0);
    }

    function testRejectsMissingImplementationOrSpecifiedInitializerCode() public {
        IInstance empty = IInstance(makeAddr("no code"));
        vm.expectRevert();
        new Instance(NONE, NONE, "");
        vm.expectRevert();
        new Instance(empty, NONE, "");
        vm.expectRevert();
        new Instance(implementation, empty, abi.encodeCall(initializer.configure, (1)));
        vm.expectRevert(Instance.MissingInitializer.selector);
        new Instance(implementation, NONE, abi.encodeCall(initializer.configure, (1)));
    }

    function testFactoryRejectsInvalidDefaultsAndUnauthorizedRotation() public {
        IInstance empty = IInstance(makeAddr("no code"));
        vm.expectRevert();
        new InstanceFactory(empty, initializer);
        vm.expectRevert();
        new InstanceFactory(implementation, empty);
        vm.prank(makeAddr("not controller"));
        vm.expectRevert("Unauthorized");
        factory.setImplementation(implementation, initializer);
        vm.expectRevert();
        factory.setImplementation(empty, initializer);
        vm.expectRevert();
        factory.setImplementation(implementation, empty);
        assertEq(address(factory.base()), address(implementation));
        assertEq(address(factory.initializer()), address(initializer));
    }
}

contract GovernanceInstanceTest is GovernanceFixture {
    function testRetiredRegistrySelectorCannotCreateTypedInstance() public {
        IInstance fallbackInit = new FallbackInitializer();
        delegationFactory.setImplementation(delegationFactory.base(), fallbackInit);
        proposalFactory.setImplementation(proposalFactory.base(), fallbackInit);
        bytes memory callData = abi.encodeWithSignature(
            "updateBase(address,address,address,bool,bool)", address(1), address(2), address(0), false, false
        );
        address[2] memory factories = [address(delegationFactory), address(proposalFactory)];
        for (uint256 i = 0; i < factories.length; ++i) {
            uint64 nonce = vm.getNonce(factories[i]);
            (bool ok,) = factories[i].call(callData);
            assertFalse(ok);
            assertEq(vm.getNonce(factories[i]), nonce);
        }
    }

    function testProposalOverloadsAndRotationKeepExistingInstancesIndependent() public {
        address creator = makeAddr("creator");
        address controller = makeAddr("controller");
        address firstBase = address(proposalFactory.base());
        vm.prank(creator);
        ProposalBase first = _newProposal(SIMPLE, 112, 3);
        ProposalBase nextBase = ProposalBase(deployCode("ProposalBase.sol:ProposalBase"));
        proposalFactory.setImplementation(nextBase, proposalFactory.initializer());
        ProposalBase second = ProposalBase(
            address(
                proposalFactory.createProposal(
                    token, delegation, keccak256("second"), 5, 114, 9, SIMPLE, payable(controller)
                )
            )
        );
        assertEq(first.controller(), creator);
        assertEq(second.controller(), controller);
        assertEq(address(first.base()), firstBase);
        assertEq(address(second.base()), address(nextBase));
        assertEq(first.voteBlockEnd(), 117);
        assertEq(second.voteBlockEnd(), 123);
    }
}
