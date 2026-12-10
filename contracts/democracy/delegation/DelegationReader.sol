// SPDX-License-Identifier: CC0-1.0
pragma solidity >=0.6.0 <0.8.0;

import "./Delegation.sol";

abstract contract DelegationReader {
    struct CachedDelegate {
        address voter;
        uint96 epoch;
    }

    Delegation delegation;
    // Pack the cache revision with the delegation address to preserve the proxy layout.
    uint96 internal delegationCacheEpoch;
    mapping(address => CachedDelegate) private delegationOf;

    function validDelegate(
        address _who
    )
        virtual
        internal
        view
        returns(bool);


    function precomputeDelegateOf(
        address _who,
        uint _block, 
        bool _revalidate
    )
        internal
    {
        address voter = delegateOfAt(_who, _block, !_revalidate);
        delegationOf[_who] = CachedDelegate(voter, delegationCacheEpoch);
    }

    function delegateOfAt(
        address _who,
        uint _block,
        bool _cached
    )
        internal
        view
        returns(address delegate)
    {
        uint96 epoch = delegationCacheEpoch;
        delegate = _who;
        // Brent's cycle detection checks each delegate in order with one lookup per hop.
        for (uint256 span = 1; ; span *= 2) {
            address checkpoint = delegate;
            for (uint256 i = 0; i < span; i++) {
                if (_cached) {
                    CachedDelegate memory cached = delegationOf[delegate];
                    if (cached.voter != address(0) && cached.epoch == epoch) return cached.voter;
                }
                delegate = delegation.delegatedToAt(delegate, _block);
                if (validDelegate(delegate)) return delegate;
                require(delegate != checkpoint, "No delegate voted");
            }
        }
    }
}
