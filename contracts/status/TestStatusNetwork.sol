// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.9.0;

import "./StatusNetwork.sol";
/**
 * @title SNTController
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH) 
 * @notice Test net version of SNTController which allow public mint
 */
contract TestStatusNetwork is StatusNetwork {

    bool public open = false;

    /**
     * @notice Constructor
     * @param _owner Authority address
     * @param _snt SNT token
     */
    constructor(address payable _owner, MiniMeToken _snt)
        StatusNetwork(_owner, _snt)
    { }

    fallback() external {
        _mintDefaultAmount();
    }

    receive() external payable override {
        if (msg.sender == address(snt)) return;
        require(msg.value == 0, "Unexpected Ether");
        _mintDefaultAmount();
    }

    function _mintDefaultAmount() private {
        _generateTokens(msg.sender, 1000 * (10 ** uint(snt.decimals())));
    }
    
    function mint(uint256 _amount) external {
        _generateTokens(msg.sender, _amount);
    }
    
    function generateTokens(address _who, uint _amount) external {
        _generateTokens(_who, _amount);
    }

    function destroyTokens(address _who, uint _amount) external onlyOwner {
        snt.destroyTokens(_who, _amount);
    }

    function setOpen(bool _open) external onlyOwner {
        open = _open;
    }

    function _generateTokens(address _who, uint _amount) private {
        require(msg.sender == owner || open, "Test Mint Disabled");
        address statusNetwork = snt.controller();
        
        if(statusNetwork == address(this)){
            snt.generateTokens(_who, _amount);
        } else {
            TestStatusNetwork(payable(statusNetwork)).generateTokens(_who, _amount);
        }
        
    }
    
    
}
