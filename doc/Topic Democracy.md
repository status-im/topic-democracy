---
title: 'Topic Democracy'
tags:
  - vault/technical
  - ethereum/governance
  - ethereum/topic-democracy
  - ethereum/delegative-democracy
kind: concept-note
area: technical
status: active
---

# Topic Democracy

Topic Democracy lets a holder vote on a proposal or leave that decision to someone they trust on the subject. A cold wallet can delegate everyday decisions to a hot wallet, choose a specialist for one topic, and still vote directly on a particular action. The delegation contract records **who represents an address**. The democracy selects **how much voting weight that address has**. [µTopic Delegation draft](eip-2502.md) · [Voting-weight guide](regular-token-voting.md)

## Topics and sub-democracies

A **topic** belongs to a democracy. It defines which contracts and functions proposals may call, the voting periods and quorum, and the delegation networks used for approval and veto. Creating a topic or changing its permissions requires a governance action. A new topic specializes its parent's approval and veto delegations. [Topic configuration](../contracts/democracy/Democracy.sol)

A **sub-democracy** is an independent democracy that anyone can spawn. In **Spawn sub-democracy**, choose a voting asset, then choose the approval and veto networks separately. Reusing a network keeps its existing controller. Specializing creates a delegation controlled by the child democracy, with an optional local default. For example, a design community can inherit the parent community's approval representatives and use an independent network for veto. The dashboard records the parent topic for discovery. Spawning a child grants it no authority over the parent's contracts or treasury. [Sub-democracy factory](../contracts/democracy/DemocracyFactory.sol) · [Dashboard walkthrough](../README.md#run-the-dashboard-locally)

## How voting weight follows a delegate

At each track's final voting block, look up the holder's choice on that topic. A nonzero local delegate takes precedence. An unset choice or a reset to zero inherits the parent's choice for **the same holder at the same block**. If the chain reaches address zero, look up zero's delegate on that topic. This is how a child can give otherwise unrepresented holders a default curator. Delegating to yourself makes you your own endpoint.

Count a holder's weight once, at the first account on that path with a recorded ballot. Suppose Alice owns 40 units and delegates to Ben, who delegates to Cara. If only Cara votes, her choice receives Alice's 40 units. If Ben also votes, his choice receives them even if he owns zero units. If Alice votes, her choice takes precedence. A cycle with no voter leaves the weight unrepresented. Changing a delegation later affects subsequent snapshots. [Influence flow](eip-2502.md#influence-flow) · [Historical lookup](../contracts/democracy/delegation/Delegation.sol)

## Voting assets and the electorate

Holders keep their assets in their wallets. A regular ERC-20 can participate without modifying the token, routing transfers through governance, or requiring token allowances to vote. Approval and veto each read balances and delegation at their own close.

| Voting asset | Closing weight and coverage |
| --- | --- |
| MiniMe or a reviewed additive ERC-20 | A complete-electorate tally includes passive holders. For the regular ERC-20, the adapter authenticates closing balances, and the tally must account for the entire voting supply after exceptions. An indexer's address list alone cannot establish completeness. |
| ERC-20 with computed balances or a proxy | A proof can execute the token's historical balance or supply getter. When the sum of eligible balances is unknown, choose an enrolled electorate. Canonical WETH9 has a dedicated adapter because its reported supply can exceed the sum of balances credited to holders. |
| Native ETH | The adapter authenticates the ETH held at an execution-layer address at close, including a contract wallet. A packed ETH track uses enrollment and simple majority. |

Following delegation links tells you where a known holder's weight goes. A passive holder can own tokens without appearing in any delegation event. This is why a complete tally checks the total supply or verifies the full list of enrolled addresses. Anyone may enroll a holder during voting, separately for each track. A delegate can vote without enrolling their own address. [Electorate and coverage rules](regular-token-voting.md#choosing-a-voting-weight-source)

For historical state proofs, anyone can pin the required closing block hash during the 256 blocks after close. The asset guide explains which snapshots and supply proofs each policy needs. [Regular ERC-20 and native ETH voting](regular-token-voting.md)

## Quorum exceptions

The democracy can exclude specific balance owners across all its topics. Its `quorumExceptions()` getter shows the list for new proposals. Each approval and veto track exposes its own frozen list, `votingWeight(holder)` and `quorumSupply()`. Replacing the list takes effect at execution and leaves all existing proposals unchanged, including the vote on the replacement. A sub-democracy chooses its own policy even if it reuses both parent delegation networks. [Launch and update instructions](../README.md#quorum-exceptions)

For SNT, review the Emergency Reserve, DevTokensHolder, SGTExchanger, the address returned by `SNT.controller()` and any ENS username lock contracts. Verify the actual holder addresses on the intended chain. Add each address whose entire balance should be out of circulation. All five roles follow the same rule when listed. The balance contributes zero directly, zero through a delegate and zero to the voting supply. Overlapping roles count once. A listed account can cast a ballot for eligible holders who delegated to it.

Each track deducts the historical balances of those addresses from the reported supply at its own closing block. Verify balances against that block when auditing the result. Transfers between the two closing blocks can change the veto denominator. Historical percentages and role names never enter the calculation. A controller rotation, a new ENS lock or a change of voting asset warrants reviewing the list and proposing any replacement addresses. There is no automatic role lookup or per-depositor allocation of pooled balances. Excluding every positive balance would leave no weight to pass a corrective proposal.

## Gasless voting

A voter signs an EIP-712 ballot for one chain and one proposal track. Anyone can pay to publish it. The last on-chain direct vote from an address takes precedence over all its signed ballots. Otherwise, opposite valid signed choices counted for the same address produce **Conflict**, including for weight delegated to that address. Updating a personal delegation uses a separate on-chain transaction. [Ballot rules](../contracts/democracy/proposal/Proposal.sol) · [Typed ballot format](../utils/signedVote.ts)

- **Packed ballots.** A relayer publishes signed records before voting closes. Import the original ballot file in **Portable signed ballots** and select **Check ballot inclusion** to find its confirmed batch and record. If it is missing, anyone can publish it while voting is open. After close, anyone can recount on-chain. A verifier-enabled track can also accept one validity proof covering its sealed inbox, closing weights and delegation paths. [Packed voting and proof instructions](gasless-delegated-tally.md#running-a-packed-election)
- **Legacy Merkle claims.** A relayer publishes a root during voting. Counted signed ballots need an individual reveal and Merkle proof. Delegated balances need claims during the fixed tabulation period. The outcome reflects the claims submitted in time. [Claims-based proposal](../contracts/democracy/proposal/Proposal.sol)

## Approval, veto and execution

Submitting an action creates two tracks. **Approve** on the approval track supports execution. **Approve** on the veto track blocks it. Both use the topic's quorum rule. Simple majority requires more approve than reject weight. Absolute majority requires strictly more than half the closing voting supply in approvals. Qualified majority requires strictly more than three fifths. Equality fails in all three cases. [Quorum calculation](../contracts/democracy/proposal/Proposal.sol)

The veto opens **on the final approval voting block**. For example, if approval closes at block 110 and the topic's `startBlockDelay` is 3, veto votes are accepted at blocks 110 through 113 inclusive. A transfer or delegation change at block 112 can affect veto while leaving approval fixed. With a zero delay, block 110 is the only veto voting block. Execution requires both tracks to finalize, approval to pass, veto to fail, and the action still to be permitted. An unfinished veto keeps execution pending. [Track creation and settlement](../contracts/democracy/Democracy.sol)

A topic can require a bond from the proposer and use a separate ERC-20 for that purpose. Once both tracks finalize, rejection or a successful veto leaves the bond with the democracy. A successful action refunds the proposer. If an approved target reverts, the action and refund roll back together. Execution can be retried. As long as the target keeps reverting and the action remains permitted, the bond stays locked. [Execution and refund tests](../test/foundry/StakeRefund.t.sol)

If either packed track is still unfinished 7,201 blocks after the later tabulation deadline, anyone can cancel and refund the original bond to its proposer. This rule also applies when the finished track already rejected approval or passed a veto. Cancellation consumes the proposal and never executes its action. [Cancellation tests](../test/foundry/UnfinishedTally.t.sol) · [Settlement contract](../contracts/democracy/Democracy.sol)

For a treasury funded by contributions, voters can collectively veto a proposed withdrawal. A promise that each contributor can recover or veto the use of their own funds needs a separate rule in the treasury contract.

## Topic polls and elections

The original design also proposed ranked elections and advisory polls in Status chat. A room such as `#status/design` could inherit the `#status` trust network and let members choose a different delegate for design questions. Chat transport, chat-key voting and ranked results remain design proposals. The dashboard implements binding approve/reject actions, portable ballot files and IPFS-backed proposal metadata. [Historical design context](gasless-delegated-tally.md#what-the-earlier-designs-established)
