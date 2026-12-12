# Topic Democracy

A liquid democracy of topics with a hierarchy of delegates.

## Introduction

### Properties

#### Direct Democracy

Every address that votes goes into direct democracy mode, otherwise it would go to delegative democracy mode, and it's influence passed to the first delegate that voted.

#### Delegative Democracy

Vote influence can be delegated through a hierarchical trust network of specialized delegates.

To delegate is to entrust (a task or responsibility) to another person.
The delegate property enables the “liquid” feature of topic democracy. 
Means that “influence” can easily (but still democratically) flow between accounts.
A delegation is not only the direct delegate, but also the indirect delegates, which easily can withdraw indirect influence.
Delegations can derive childs where a specific delegate can be found and that a default delegate might be used for sub democracies.
A hierarchy of delegations is defined as trust network.

##### Ignores low user engagement
A default delegate address is defined, but anyone can change their delegate at anytime. 

Default delegate can be defined as a kickstart curator, for taking actions to unclog approval of needed proposals.
Once most users are engaged with governance, the default delegate would become irrelevant for approval.
Once proven that Default Delegate is unnecessary, a removal can be proposed, or the change of it can be requested.
A sub-democracy can set its own default delegate. A nonzero local default takes priority over the parent default. Clearing the local default restores the parent default. An individual voter’s explicit delegation still applies before the default is consulted.

#### Veto safety
Each action has an approval proposal and a veto proposal. Both must be finalized before the action can execute.

Even with advanced democratic properties on delegation, a last minute vote could cast undesirable execution by a cheaply bribed/forced superdelegate(s).
- The veto opens on the approval proposal's final voting block and stays open through that block plus the topic's `startBlockDelay`. With a zero delay, voters have only the shared block to veto. Veto voting can close before the approval tally is final.
- Veto process is a totally brand new Proposal, that if Approved causes the cancelation of execution proposal.
- Veto phase gives a second chance of canceling a pending execution proposal.
- To be executed a proposal needs to be Approved in “Vote” phase and rejected/ignored in “Veto” phase.
- Veto uses different delegation.
- Veto could have different voting and quorum rules.

#### Extendable
Sub democracies can implement their own rules and become governed by the same trust network.
- New subsystems can be controlled by a new sub democracy. 
- A sub democracy is a democracy which uses the same trust network. 
- Aggregating new sub democracies to a trust network is permissionless. 
- Common factor between sub/root democracies are the choose of same trust network.
- Completely customizable sub democracy
- Sub democracy use a child delegation with possible custom default delegate.
- Using a common trust network utilize user trusted actors to take decisions, without user having to configure it for each sub democracy 
- Unrelated DAOs can reuse the same trust network at any specialization level to kickstart their delegations, even if they use totally different token/system.

### Methodology

#### Gasless voting

Sign the EIP-712 message `Ballot(uint8 choice)` with choice 1 for Reject or 2 for Approve. The domain has name `Topic Democracy`, version `1`, the voting chain ID, and the proposal instance as `verifyingContract`. Pass the result of `ballot(chainId, proposal, choice)` to viem's `signTypedData`. [Ballot helpers](utils/signedVote.ts)

Each Merkle leaf is `keccak256(0x00 || voteDigest || voter || signature)`, with the 32-byte digest from `getVoteHash(choice)`, the 20-byte voter address, and a canonical 65-byte signature. `getVotePrefixedHash(choice)` returns the same EIP-712 digest. Use `voteLeaf` for each ballot and `ballotTree` to produce the root and inclusion proofs. Keep the `0x` prefix and all leading zeros. The helpers reject inputs of the wrong width before hashing. Each internal node hashes its two children in ascending byte order.

A direct vote takes precedence. If both signed choices from one voter are proven by `signedRevealBlockEnd`, their own and delegated weight goes into the neutral `Conflict` tally.

Absolutely free to vote, outsourcing the cost to the execution of proposal.

Topic Democracy enables users to set delegates and vote in proposals, by sending their signature in a specific status.im #channels, volunteers can include all signatures in one transaction near voting period end. 
Proposals are first voted by users and later tabulated, only if an inchain consequence is required the proposal is processed in chain. 
The processing of proposals is done by stake, which can be proven as wrong to transfer the stake to prover. (TBD)

Anyone can be a volunteer to include merkle root of voters signatures in the proposals.
- A likely volunteer would be proponent, however it would only include approval votes. 
- Volunteering voters could include their signed vote along other user’s vote.
- Voters should wait for volunteer merkle proof response and verify vote inclusion.
Gas intense operations are done in tabulation, using signatures and merkle proofs provided by volunteers or collected from whisper channels. 
Counting starts in the block after voting ends. The topic's tabulation delay sets the length of the counting period, with a minimum of one block. If a voter or relayer submitted a signed ballot root, anyone can reveal ballots through `signedRevealBlockEnd`. The proposal then allows one more period of the same length to count direct votes and update delegated balances. For signed proposals, the simplest way to count delegated balances is to wait until the first block after `signedRevealBlockEnd`. If you count them earlier, compare `tabulated(holder)` with `delegateOf(holder)` after the final reveal for each holder who has not voted. Call `tabulateDelegated` again for each changed delegate before the deadline. Finalization uses the recorded weights and does not repeat those lookups.

Without a signed root, counting ends after the first period. In both cases, `tabulationBlockEnd` is the last block in which votes can be counted. The deadline is fixed when voting closes. Anyone can finalize in the next block. A proposal with no counted votes is rejected, so an unused veto can expire.

#### Delegations

Every address have a delegate, which by default is address `0x0000000000000000000000000000000000000000` (default delegate). Circular delegations are possible.
A root with no parent starts with the zero address as its default delegate. An approved root proposal can change the default for approval votes or veto votes. A child delegation can set its own default or inherit its parent's default.
When an address defines the delegate to itself, it means an delegation endpoint (equivalent to "not having a delegate"), but in practice is a ciruclar delegation to itself.
At tabulation, cached and uncached lookups use the delegation as of the final voting block. They select the first delegate with a recorded vote. If a chain repeats without reaching one, the lookup reverts with `No delegate voted` and the balance stays uncounted.

### Proposal Types

Initially it would be implemented 3 types of proposals:
- Execution: absolute majority quorum with delegation, only touchs blockchain if approval is possible
- Elections: builds a ranking of most voted, inchain or offchain
- Polls: offchain/chat only

### Topic Polls
Topic polls are like Proposals, however they exists only in chat layer. These polls don't cause any inchain consequences therefore no reason to process this inside blockchain - but technically they could if needed.

Topic polls happen inside public chats, anyone would be able to start or vote a poll, just like in Twitter. 
Opening a poll is like sending a message questioning, and voting is like sending a message answering. "My vote for \<proposal\> is \<vote\>" 
The voting uses delegatable SNT as carbon vote. Delegation is read from blockchain or through a signature. 
Works with EIP1581 (separation of wallet and chat key) because wallet can delegate to any chat key.

Anyone can retrieve the messages from history nodes and calculate by themselves, volunteers can cast the results with a merkle tree of voters with data available in IPFS/Swarm.

A different delegate can be defined for each chat room. 
Chat rooms can inherit delegates from upper level room, 
e.g. 
root topic = #status
sub topic = #status-design  

## Topic Democracy is not an ICO
Topic Democracy could be used to control a contract that executes withdraws, however it won't be truly fair/safe, specially if the voting token is generated proportionally to the deposits (like in ICOs). 
For that cases the contract should ensure that whoever contributed, can veto their own contribution against a "majority attack". This is an important safety aspect of ICOs (and any influence minting based on contributed funds to be used by the governance), otherwise, during the ICO period, a whale could simply make the majority of contribution, and right after this period execute a proposal of 100% withdraw of everyone else's contribution. 
A simple way to implement an ICO for Topic Democracy would be ICO contract, the genesis would mint influence to this contract (and others, such as for SGT system), and they would sell tokens during the Contribution Period, and after that would buy back giving the remaining funds back (and burning the token).
> This does not concern for SNT, as the Contribution period ended, which was conducted with blind limiting on the contributions (and its current price in ETH is way larger then the remaining funds in ETH), however Topic Democracy is also being designed to allow communities to build their own governances inside Status, so this is still relevant for Topic Democracy.  
 

### Blockers
- Extensions pre-v1 are limited
- Extensions in v1 are not implemented
- Dapps cannot access chat key or broadcast to status network.

## Contract development

Use Node.js 24.2 or later and Foundry v1.10.1. Install the pinned Foundry release with `foundryup --install v1.10.1` or use its prebuilt binaries on Windows. Forge downloads Solidity 0.9.0 and targets the Cancun EVM with 200 optimizer runs. [Foundry v1.10.1](https://github.com/foundry-rs/foundry/releases/tag/v1.10.1)

```sh
git submodule update --init --recursive
npm ci
npm run build
npm test
```

`npm run build` compiles the contracts and builds the delegation app from the generated ABIs. `npm test` runs the Forge suites, checks TypeScript, exercises the governance lifecycle on disposable Anvil nodes, and runs the React and helper tests with simulated providers. [Governance coverage](test/checkpoint-governance.md) · [Token and delegation coverage](test/checkpoint-token.md)

### Local deployment

Start `anvil --hardfork cancun --chain-id 31337` in one terminal. Run `npm run deploy:local` in another. Set `ANVIL_RPC_URL` to use a different local port. The script deploys the token and governance factories, hands the token to the test mint controller, and writes the verified contract addresses to `deployments/31337.json`. The local root topic uses simple majority, zero stake, and start, voting and tabulation delays of 3, 7 and 12 blocks. [Deployment script](script/DeployLocal.s.sol)

The deployer checks the manifest destination before broadcasting. If publication fails after Forge has written receipts, the error gives their location. Check `broadcast/DeployLocal.s.sol/31337/run-latest.json` in that run before retrying. A new invocation deploys new instances.

### Delegation app

1. Start Anvil and run the local deployment above.
2. Run `npm run dev`. Open the local URL printed by Vite and connect an EIP-1193 wallet configured for that Anvil node on chain 31337. Use a funded local test account.
3. Create a delegation or open `#/<delegation-address>`. Review the chain before confirming a change. Set the delegate to your account to end the chain or to zero to restore inheritance.

For a static preview, run `npm run build` after deploying, then `npm run preview`. Rebuild after replacing the deployment manifest. ENS lookup requires a resolver on the connected network. A standard local Anvil node uses hexadecimal addresses.

The form creates standalone delegations. Democracy creates its own approval and veto delegations for each topic. The example editors and chat poll helper are tested separately. `TopicPoll` accepts a connected client with `joinChat(topic)` and `sendGroupMessage(topic, text)`.

Each poll creation message carries its own random 32-byte `nonce`. Recompute the ID with `getPollId(timestamp, getDataHash(data), nonce)` using the fields from that message. Omitting the nonce reproduces IDs from older messages. Votes reference the resulting `pollId`.

### Factories and snapshots

A typed factory needs a deployed implementation and initializer. Switch the active implementation before removing its prototype. Existing upgrade and extension approvals remain until explicitly revoked.

Democracy requires a factory that advertises the seven-argument `ProposalCreator` interface through ERC-165. `ProposalFactory` supplies the caller as controller. A generic `InstanceFactory` forwards the arguments unchanged, even when configured with the same proposal implementation and initializer. For deterministic creation with `newInstance`, encode the eight-argument initializer with an explicit controller.

A token clone inherits the closing state of the selected block. Wait until the next block before transferring, minting or burning in the clone.

### Action execution

Approve the Democracy contract to collect the proposal deposit. It sends the deposit directly to its `stakeEscrow()`, separately from treasury funds and spending allowances. Settlement refunds an approved, unvetoed proposal in its original token. A rejected or vetoed proposal forfeits its deposit to the treasury at settlement. If the topic's permission was revoked, an approved proposal still receives its refund and the action is skipped.

Finalized proposals keep their results on chain. If the target reverts or the stake refund fails, the transaction rolls back. Anyone can retry `executeProposal` after the cause is resolved. A successful retry executes the action and refunds the stake once. A finalized proposal's controller can recover its ETH separately with `withdrawEther(recipient)`.

For direct calls with the ERC-20 selectors `transfer`, `transferFrom` and `approve`, Democracy requires a returned value to be ABI-encoded `true`. The proposal's original stake token must always return this value. Other contracts with these selectors can omit the return value. A returned `false` rolls back the action and refund. Democracy passes through the return data of other calls without interpreting it as a boolean.
