# Token, delegation and controller checkpoint coverage

The case numbers below follow the order of the 31 tests in commit `61136a9`. Each Forge test starts with a fresh fixture.

| Checkpoint suite and cases | Forge test |
| --- | --- |
| Delegation 1, create root | `DelegationTest.testRootStartsWithoutDelegates` |
| Delegation 2–3, create first child and check default | `testFactoryCreatesChildWithDefaultDelegate` |
| Delegation 4–6, three links and their events | `testDirectDelegationsEmitEachLinkInOrder` |
| Delegation 7–9, create grandchild, inherit, override | `testGrandchildInheritsThenOverridesParentDelegation` |
| Delegation 10, delegate from a default delegate | `testDefaultDelegateCanAlsoDelegate` |
| Delegation 11, snapshots before and at first checkpoints | `testSnapshotsUseParentOrZeroBeforeFirstLocalCheckpoint` |
| MiniMe 1 and 7, mint and initialize holder balances | `TokenTest.testMintBalancesAndSupply` |
| MiniMe 2 and ERC20 1, transfer | `testTransferPreservesSupplyAndEarlierBalances` |
| MiniMe 3, burn | `testBurnReducesBalanceAndSupply` |
| MiniMe 4, clone and read parent snapshots | `testCloneInheritsParentAtSnapshot` |
| MiniMe 5, transfer in clone | `testCloneTransfersChangeOnlyChildBalances` |
| MiniMe 6, mint in clone | `testCloneMintChangesOnlyChildSupply` |
| ERC20 2 and 5, set and reset allowance | `testApproveAndUnsetAllowance` |
| ERC20 3–4, spend allowance and transfer approved amount | `testTransferFromConsumesAllowanceEvenForSelfTransfer` |
| ERC20 6–7, deposit and withdraw | `testReceiverDepositsAndWithdrawsApprovedTokens` |
| Controlled 1–3, deployer, handoff, restore | `testOnlyCurrentControllerCanHandOffControlAndRestoreIt` |
| Status 1–2, mint increases supply and caller balance | `StatusTest.testOpenMintIncreasesSupplyAndCreditsCaller` |
| Status 3, burn account supply | `testOwnerCanBurnMintedSupply` |

Additional tests cover snapshot limits, delayed clone writes, same-block delegation changes, cancellation and acceptance of ownership, controller authorization, asset recovery and the CREATE2 address derived from the migrated proxy bytecode. A rejected transfer preserves the allowance. Both deposit methods revert without credit on a failed transfer.
