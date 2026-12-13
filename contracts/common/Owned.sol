// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.9.0;

/// @dev `Owned` is a base level contract that assigns an `owner` that can be
///  later changed
abstract contract Owned {

    /// @dev `owner` is the only address that can call a function with this
    /// modifier
    modifier onlyOwner() {
        require(msg.sender == owner, "Unauthorized");
        _;
    }

    address payable public owner;

    /// @notice The Constructor assigns the message sender to be `owner`
    constructor() {
        owner = payable(msg.sender);
    }

    address payable public newOwner;

    /// @notice Nominate a successor. Ownership changes only when the nominee accepts.
    /// @param _newOwner Pass zero to cancel a pending transfer and retain ownership.
    function changeOwner(address payable _newOwner) public onlyOwner {
        newOwner = _newOwner;
    }


    function acceptOwnership() public {
        if (msg.sender == newOwner) {
            owner = newOwner;
            delete newOwner;
        }
    }
}
