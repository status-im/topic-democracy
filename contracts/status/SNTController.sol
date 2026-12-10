// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.9.0;

import "../token/TokenController.sol";
import "../common/Owned.sol";
import "../token/ERC20Token.sol";
import "../token/MiniMeToken.sol";
/**
 * @title SNTController
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH) 
 * @notice enables economic abstraction for SNT
 */
contract SNTController is TokenController, Owned {

    MiniMeToken public snt;

    event ClaimedTokens(address indexed _token, address indexed _controller, uint256 _amount);
    event ControllerChanged(address indexed _newController);

    /**
     * @notice Constructor
     * @param _owner Authority address
     * @param _snt SNT token
     */
    constructor(address payable _owner, MiniMeToken _snt) {
        if(_owner != address(0)){
            owner = _owner;
        }
        snt = _snt;
    }

    /// @dev The token sends recovered Ether here before it is forwarded to the owner.
    receive() external payable virtual {
        require(msg.sender == address(snt), "Unauthorized");
    }
    /** 
     * @notice The owner of this contract can change the controller of the SNT token
     *  Please, be sure that the owner is a trusted agent or 0x0 address.
     *  @param _newController The address of the new controller
     */
    function changeController(address  payable _newController) public onlyOwner {
        snt.changeController(_newController);
        emit ControllerChanged(_newController);
    }

    /**
     * @notice This method can be used by the controller to extract mistakenly
     *  sent tokens to this contract.
     * @param _token The address of the token contract that you want to recover
     *  set to 0 in case you want to extract ether.
     */
    function claimTokens(address _token) public onlyOwner {
        address payable recipient = owner;
        if (snt.controller() == address(this)) {
            snt.claimTokens(_token);
        }
        if (_token == address(0)) {
            uint256 amount = address(this).balance;
            if (amount > 0) {
                (bool success, ) = recipient.call{value: amount}("");
                require(success, "Ether transfer failed");
                emit ClaimedTokens(address(0), recipient, amount);
            }
            return;
        }

        ERC20Token token = ERC20Token(_token);
        uint256 balance = token.balanceOf(address(this));
        if (balance == 0) return;
        require(token.transfer(recipient, balance), "Token recovery failed");
        emit ClaimedTokens(_token, recipient, balance);
    }

    /**
     * @notice payment by address coming from controlled token
     * @dev In between the offering and the network. Default settings for allowing token transfers. 
     */
    function proxyPayment(address) override external payable returns (bool) {
        //Uncomment above line when using parameters
        //require(msg.sender == address(snt), "Unauthorized");
        return false;
    }

    /**
     * @notice register and authorizes transfer from token
     * @dev called by snt when a transfer is made
     */
    function onTransfer(address, address, uint256) override external pure returns (bool) {
        //Uncomment above line when using parameters
        //require(msg.sender == address(snt), "Unauthorized");
        return true;
    }

    /**
     * @notice register and authorizes approve from token
     * @dev called by snt when an approval is made
     */
    function onApprove(address, address, uint256) override external pure returns (bool) {
        //Uncomment above line when using parameters
        //require(msg.sender == address(snt), "Unauthorized"); 
        return true;
    }
}
