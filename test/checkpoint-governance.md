# Governance checkpoint coverage

Case numbers follow the `it` declarations in `test/proposal.js` and `test/democracy.js` at commit `61136a9`. Forge resets each test to a fresh deployment of the real factories. Steps that shared state in the Embark suite now run together inside their scenario.

| Proposal cases | Behavior | Forge test |
| --- | --- | --- |
| 1–14, 16 | Factory setup, voting start and end, direct and signed votes, vote events, tabulation guards and initial state | `testFactorySetsControllerAndInclusivePeriodBoundaries` |
| 15, 24, 42 | Unvoted self, empty default, and circular chains with or without a leading path | `testEmptyDefaultSelfAndTailWithoutVotersTerminate` |
| 17, 45 | Empty tabulation and the zero-delay deadline | `testEmptyProposalWithZeroDelayHasOneTabulationBlock` |
| 18–20, 29 | Default voter claims, direct and signed weight, replacement of a delegate's opposing choice, tally events | `testDefaultDelegateAndLaterSignerTransferWeightBetweenChoices` |
| 21, 43 | Direct voter takes precedence over delegation before and after tabulation | `testDirectVoteTakesPrecedenceOverSignaturesAndDelegates`, `testDefaultDelegateAndLaterSignerTransferWeightBetweenChoices` |
| 22–23, 25–28, 30–32 | Direct and indirect claims around a cycle, new signer, stale cache, same-choice reassignment and tally timestamp | `testCircularClaimsAndCacheRefreshWhenANearerVoterIsRevealed` |
| 33, 35–40, 44 | Finalization on the following block, last-block tally, direct/delegated/signed tabulation cutoff, repeated finalization | `testLastBlockCountsAndEveryTabulationClosesBeforeFinalization` |
| 34, 41, 55, 63, 71, 78 | Former cleanup checks now exercise authorized finalized withdrawals and persistent results | `testFinalizedControllerCanWithdrawWithoutChangingHistory`, `testFundedProposalExecutesOnceAndItsFinalizedHistoryRemainsReadable` |
| 46 | Signed choice, signer identity, chain, proposal address and sorted Merkle proof | `testMerkleProofBindsSignerChoiceChainAndProposal` |
| 47 | Conflicts in either reveal order, direct-vote priority, reassignment of previously claimed indirect weight | `testConflictAfterApprove`, `testConflictAfterReject`, `testDirectVoteTakesPrecedenceOverSignaturesAndDelegates` |
| 48–54, 56–62, 64–70 | Signed approvals and rejections through voting, reveal and finalization for qualified rejection, simple tie and simple approval | `testQualifiedSignedTieRejects`, `testSimpleSignedTieRejects`, `testSimpleSignedMajorityApproves` |
| 72–77 | Precomputation preserves the recipient and weight and reduces gas for both lookup and subsequent tabulation, excluding the cost of precomputation | `testPrecomputeShortensLookupWithoutChangingTheDelegate` |

| Democracy case | Behavior | Forge test |
| --- | --- | --- |
| 1 | Approval and veto periods exactly match the configured windows | `testApprovalAndVetoUseTheConfiguredDurations` |
| 2 | Create a topic, apply and revoke scoped and wildcard permissions, execute a child action after an empty veto | `testScopedAndWildcardPermissionsControlChildActions` |
| 3 | An approved veto blocks the action and transfers the deposit to the treasury | `testVetoBlocksActionAndForfeitsStakeToTreasury` |

A blank on approval leaves veto and other proposals unchanged (`testBlankStopsDelegationOnlyOnThisApproval`). A late signed blank reclaims the holder’s weight and stops incoming delegation after the claim refresh (`testSignedBlankReclaimsOwnWeightAndStopsIncomingDelegation`). A conflicting signature restores the full denominator.

Additional checks cover the strict qualified-majority threshold and fuzz all three quorums against voting-end snapshot balances and supply. Funded execution tests cover replay prevention, stake refunds, ETH recovery after execution, and the ability to execute after a recipient declines a withdrawal.

The [ballot tests](foundry/ProposalBallots.t.sol) clear a child's default on the final voting block and verify that the tally retains the historical parent default and individual delegations. The [settlement tests](foundry/StakeRefund.t.sol) retry failed token payments, check the refund and recipient balances, and cover calls that legitimately return zero or no data.

The [factory tests](foundry/Factory.t.sol) cover model rotation, fixed targets for existing clones, initialization failures and explicit controllers for deterministic proposals. The settlement suite also exercises overlapping deposits, allowance isolation, fee forfeiture and refunds after the voting token changes.

The [Anvil integration test](integration/governance.test.ts) verifies each proof and the total weight for approval batches of five and six signers. The first round also verifies a rejection in a second batch using the position emitted by the proposal. Both proposals request the same allowance starting from zero. A veto blocks the first action and the second succeeds without a veto.
