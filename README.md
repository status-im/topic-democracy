# Topic Democracy

A governance dashboard and Ethereum contracts for topic-specific delegation. Anyone can spawn an independent democracy and choose its approval and veto trust networks. Each can reuse an existing delegation or specialize it with a child delegation, local overrides, and an optional default. A democracy can use its own snapshot voting token. The parent link records provenance. Adding a topic or changing permissions inside a democracy requires a successful governance proposal. [Delegation draft](doc/eip-2502.md)

Under **Spawn sub-democracy → Voting asset**, choose a regular ERC-20 or native ETH. The dashboard can prove a reviewed storage layout, canonical WETH9 accounting, or the historical result of an ERC-20 contract call, including a proxy or computed balance. Holders keep their assets in their wallets. A democracy can set a zero proposal bond or select a separate ERC-20 for bonds. [Asset setup and proof submission](doc/regular-token-voting.md#using-the-permissionless-storage-proof-adapter)

Under **Ballot processing**, choose the complete token electorate for a reviewed balance-conserving token, or the enrolled electorate for assets such as ETH. Voters sign EIP-712 ballots off-chain. Anyone can publish them, check inclusion, and reconstruct the outcome. Each track accepts an independent validity proof when configured with a verifier, or a permissionless on-chain recount. Both approval and veto must finish before a proposal can execute. [Gasless voting and proving instructions](doc/gasless-delegated-tally.md#running-a-packed-election)

Receipt-enabled networks can also select **Packed ballots · optimistic bonded tally**. Anyone can post the five totals with collateral. A funded observer can challenge them during review and a validity proof or complete recount decides the dispute. Run `npm run tally:check -- RPC TRACK` to compare an assertion with the public ballots and closing weights. [Optimistic election setup and deadlines](doc/optimistic-ballot-submission.md#run-an-optimistic-election)

### Run the dashboard locally

Install the prerequisites under [Contract development](#contract-development) and run `npm ci`. Start a local IPFS node using `docker compose -f storage/compose.yaml up -d`, or run a local Kubo daemon with its RPC on port 5001 and gateway on port 8080. The Compose volume keeps pinned manifests across restarts.

1. Start `anvil --hardfork cancun --chain-id 31337 --block-time 2` in one terminal. Timed mining advances voting and tabulation when there are no transactions.
2. Run `npm run deploy:local` to create the local root and write the deployment manifest.
3. Start `npm run storage:serve` in another terminal. This publishes metadata selected in the forms.
4. Run `npm run dev` and open the local Vite URL. Browse without a wallet. To submit transactions, connect a browser wallet configured for the local Anvil chain. Use a development account funded by that node.

To sponsor ballot publication, run `npm run relayer:serve` with a funded signer and the packed approval or veto tracks you want to cover. Set the dashboard manifest’s `relayerUrl` to the service’s `/ballots` endpoint. Voters can then choose **Sign and send to relayer** and check their ballot’s position on-chain. [Relayer setup and HTTP API](doc/gasless-delegated-tally.md#running-the-ballot-relayer)

Open **Democracies → Root democracy → Spawn sub-democracy**. Choose each delegation source independently, review its controller and inheritance, then submit. A fresh browser can discover the child from the factory logs. To create a governed topic instead, open **New proposal → Add topic**. The proposal page shows the two voting periods, snapshot token weights, and separate tabulation, finalization and settlement actions. **Portable signed ballots** exports individual EIP-712 votes and complete batches for another participant to publish or reveal.

The local test token starts with zero supply. To give your development wallet voting weight, call `mint(uint256)` on the deployed `TestStatusNetwork` from that wallet before the voting snapshot. Amounts are in token base units. [Local test mint](contracts/status/TestStatusNetwork.sol)

### Choose a parameter with sub-proposals

Use **New proposal → Choose a parameter** to elect one address with `elect(address)` or set a limit with `setLimit(uint256)`. Enter the contract address, a function signature claim and 2–8 distinct values, one per line. The dashboard accepts decimal integers, addresses and full 32-byte hex words. Existing deployments need a democracy with `newParameterProposal` to offer this action.

**Verify the target ABI before submitting or voting.** The target must accept exactly one static ABI argument. The dashboard derives the selector and simulates each choice. Even a successful simulation can reach a different function or fallback, interpret the word differently, or ignore it. Check the deployed contract's function and argument type against its verified source.

1. Vote on the parent action. Under **Ballot track**, approve or reject each option independently. Voters can support several values. Each option uses the parent approval track’s voting period, weight source, delegation, factory and quorum. The veto applies to the entire proposal and may close before a winning value is known.
2. Count and finalize each track. For example, if three limits pass quorum with 20, 35 and 30 units of approval weight, the second limit wins. Each additional value requires its own ballot contract and tally. For enrolled voting, enroll on each relevant track. For optimistic voting, monitor each assertion separately.
3. Select **Settle proposal**. The democracy derives the argument from the ballots and checks the target and selector permission again. Anyone can settle using `executeProposal(approval)`. The caller supplies no argument for the target.

| Result | Action | Proposal bond |
| --- | --- | --- |
| Parent rejected or veto approved | Skip execution once both parent tracks finish, even with unfinished choices | Treasury |
| Parent passed, veto failed, a choice is unfinished | Wait for all results. A required unfinished packed tally permits cancellation after the grace period | Locked until settlement or refunded on cancellation |
| Tie for highest approval weight or no choice passes quorum | Settle as `NoWinner` without a call | Refunded |
| Permission revoked | Settle as `PermissionRevoked` without a call | Refunded |
| Unique winner with permission | Execute the winning call once. A revert rolls back settlement for retry | Refunded on success |

`ParameterChoices` publishes the target, selector, ordered values and ballot addresses at creation. The manifest stores the selector in `action.data`, the optional signature claim and the ordered words in `action.values`. Older version 1 parameter manifests without a signature claim remain readable. Both parent ballots commit to the full list and each sub-proposal also commits to its own word. The dashboard checks that a declared signature produces the selector and verifies all on-chain action hashes before enabling signing. A four-byte selector collision can still map to a different target function, so the signature claim does not prove the target ABI. `ParameterSelected` records the executed word.

Parameter proposals use the factory’s `predictInstanceAddress` and `newInstance` methods. All bundled proposal factories support these methods. The dashboard checks both methods by simulating track creation before offering this action. A custom factory that only creates fixed proposals can still serve those proposals.

The CREATE2 address of each track depends on the action commitment in its initializer. If a replacement block changes the target, selector or ordered values, the signed ballots for the original tracks no longer match the new addresses. Fixed calls keep their existing deployment path. [Contract](contracts/democracy/Democracy.sol) · [Settlement tests](test/foundry/ParameterProposal.t.sol) · [Dashboard example](test/browser/parameter-proposal.test.ts)

### Configure networks and storage

The static site reads `networks.json` beside its index at runtime. With no catalog it uses `31337.json`. During development put these files in `deployments/`. For a static deployment, build with `npm run build:ui` and serve `dist/` with the intended public network files beside its index. Example catalog:

```json
[{ "name": "Local Anvil", "manifest": "./31337.json" }]
```

Use the output of `npm run deploy:local` as the deployment manifest format. Each network needs its numeric `chainId`, HTTP `rpcUrl`, factory `deploymentBlock`, and `addresses` for `DemocracyFactory`, `Democracy` (a root launched by that factory), `DelegationFactory`, `ProposalFactory`, and `MiniMeToken`. On other networks set `gateways` to an array of IPFS gateway base URLs and optionally set `publishUrl` to the operator's full `/manifests` endpoint. Keep credentials out of these public files. The directory reads canonical logs from that deployment block and replays them on a chain reorganization.

Creation events carry the SHA-256 digest of a versioned UTF-8 JSON manifest. The IPFS adapter maps it to a raw CIDv1. Readers verify the bytes and match proposal actions against every on-chain ballot contract. The publisher checks a durable Kubo pin and reads its contents back before acknowledging publication. Forms can also import a verified, already-pinned CID. Additional storage providers can implement the byte-level `ContentBackend` interface. [Manifest adapter](storage/manifest.ts) · [Publisher](storage/server.ts)

The publisher accepts JSON up to 64 KiB. Set `PUBLISH_ORIGINS` to a comma-separated list of dashboard origins, `KUBO_RPC` to the operator's private Kubo API, and `PUBLISH_HOST` and `PUBLISH_PORT` for the HTTP listener. The defaults allow Vite on localhost or 127.0.0.1 port 5173 and bind the publisher to 127.0.0.1 port 8787. `PUBLISH_PER_IP` and `PUBLISH_TOTAL` set requests per minute. Back up the pin volume or replicate pins to another node for availability. Sending a ballot to the optional relayer shares its signed choice with the sponsor, who publishes it in the public proposal inbox.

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
- Execution requires a finalized approval in favor and a finalized veto against vetoing the action.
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

**Packed inbox.** Sign once and send the ballot file to any relayer. Anyone can publish one or more records before the deadline. The dashboard can look up the signed record in a confirmed batch. A later direct vote supersedes signed choices for that voter. Otherwise two opposing valid choices count as Conflict, including delegated weight. Publication and proving cost gas or compute for the relayer. [Complete tally workflow](doc/gasless-delegated-tally.md#running-a-packed-election)

**Legacy claims.** The default proposal factory accepts a sorted-pair Merkle root. Each Merkle leaf is `keccak256(0x00 || voteDigest || voter || signature)`, with the 32-byte digest from `getVoteHash(choice)`, the 20-byte voter address, and a canonical 65-byte signature. `getVotePrefixedHash(choice)` returns the same EIP-712 digest. Use `voteLeaf` for each ballot and `ballotTree` to produce the root and inclusion proofs. Keep the `0x` prefix and all leading zeros. The helpers reject inputs of the wrong width before hashing. Each internal node hashes its two children in ascending byte order.

A direct vote takes precedence. If both signed choices from one voter are proven by `signedRevealBlockEnd`, their own and delegated weight goes into the neutral `Conflict` tally.

Counting starts in the block after voting ends. The topic's tabulation delay sets the length of the counting period, with a minimum of one block. If a voter or relayer submitted a signed ballot root, anyone can reveal ballots through `signedRevealBlockEnd`. The proposal then allows one more period of the same length to count direct votes and update delegated balances. For signed proposals, the simplest way to count delegated balances is to wait until the first block after `signedRevealBlockEnd`. If you count them earlier, compare `tabulated(holder)` with `delegateOf(holder)` after the final reveal for each holder who has not voted. Call `tabulateDelegated` again for each changed delegate before the deadline. Finalization uses the recorded weights and does not repeat those lookups.

Without a signed root, counting ends after the first period. In both cases, `tabulationBlockEnd` is the last block in which votes can be counted. The deadline is fixed when voting closes. Anyone can finalize in the next block. A proposal with no counted votes is rejected, so an unused veto can expire. Both factories apply the topic’s quorum rules independently to approval and veto.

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

`npm test` runs Forge, TypeScript, storage, directory, React, portable ballot and viem integration checks. Set `KUBO_BINARY` to the path of the Kubo executable for the real pin and garbage-collection test. Run `npx playwright install chromium`, then `npm run test:browser` for Chromium coverage with isolated Anvil, Kubo, and publisher instances. The browser runner also accepts `ipfs` on PATH. [Governance coverage](test/checkpoint-governance.md) · [Token and delegation coverage](test/checkpoint-token.md)

### Local deployment

#### Instance deployment and factory upgrades

Each new proposal, delegation, and democracy uses the canonical 45-byte ERC-1167 runtime. Wallets and explorers can read the fixed implementation address from bytes 10 through 29. Solidity's native `new` and salted `new` handle creation. [ERC-1167](https://eips.ethereum.org/EIPS/eip-1167) · [EIP-1014 CREATE2](https://eips.ethereum.org/EIPS/eip-1014)

OpenZeppelin Contracts 5.6.1 declares a Solidity 0.8.x pragma for its Clones library. This project keeps Solidity 0.9.0 and assembles the standard runtime in one shared constructor helper. [OpenZeppelin Clones source](https://github.com/OpenZeppelin/openzeppelin-contracts/blob/v5.6.1/contracts/proxy/Clones.sol) · [ERC-1167 helper](contracts/deploy/ERC1167.sol)

Each governance module has three parts. The interface defines the external voting or delegation protocol. The implementation owns the state, initialization, and behavior. The typed factory encodes the initializer call and creates the instance. Contracts interacting with external trust networks can continue to use the narrow delegation interface. [Proposal implementation](contracts/democracy/proposal/Proposal.sol) · [Delegation interface](contracts/democracy/delegation/IDelegation.sol)

Deploy `Proposal` and `Delegation` once each, then pass the matching implementation to each factory's one-argument constructor. The clone constructor runs the initializer against that implementation in the new instance's storage context. Initialization errors roll back creation. After the runtime is installed, calls to `initialize` revert. The clone's `base()` getter reads an immutable implementation address, saving a storage write at creation. The controller can call `setImplementation(implementation)` to select the model for future instances. [Governance clone constructor](contracts/deploy/GovernanceInstance.sol)

The existing proposal/delegation creation overloads, governance calls, events and read methods keep their ABI. For new deterministic deployments, encode `Proposal.initialize` or `Delegation.initialize` and use `predictInstanceAddress(implementation, data, salt)` and `newInstance(implementation, data, salt)` on the **deploying governance factory**. Recalculate pending predictions before funding an address. Existing deployed instances keep their original code and storage. The standalone generic `InstanceFactory` still supports separately supplied implementations and initializers. [Typed factory](contracts/deploy/GovernanceInstanceFactory.sol) · [Generic factory](contracts/deploy/InstanceFactory.sol)

The table compares median factory-call gas across the same four Foundry suites with Solidity 0.9.0 and the repository's Cancun optimizer settings.

| Deployment | Split implementation (`cf307b5`) | Unified implementation |
| --- | ---: | ---: |
| Root delegation | 100,089 | 71,237 |
| Delegation with controller and default | 169,392 | 140,193 |
| Proposal | 301,249 | 229,225 |
| Deterministic delegation | 187,364 | 161,804 |

Reproduce with `forge test --match-path 'test/foundry/{Delegation,ProposalLifecycle,Democracy,SubDemocracy}.t.sol' --gas-report`.

#### Deploy to Anvil

Start `anvil --hardfork cancun --chain-id 31337` in one terminal. Run `npm run deploy:local` in another. Set `ANVIL_RPC_URL` to use a different local port. The script deploys the token and governance factories, hands the token to the test mint controller, and writes the verified contract addresses to `deployments/31337.json`. The local root topic uses simple majority, zero stake, and start, voting and tabulation delays of 3, 7 and 12 blocks. [Deployment script](script/DeployLocal.s.sol)

The deployer checks the manifest destination before broadcasting. If publication fails after Forge has written receipts, the error gives their location. Check `broadcast/DeployLocal.s.sol/31337/run-latest.json` in that run before retrying. A new invocation deploys new instances.

### Delegation app

1. Start Anvil and run the local deployment above.
2. Run `npm run dev`. Open `/delegation.html` on the local URL printed by Vite and connect an EIP-1193 wallet configured for that Anvil node on chain 31337. Use a funded local test account.
3. Create a delegation or open `/delegation.html#/<delegation-address>`. Review the chain before confirming a change. Set the delegate to your account to end the chain or to zero to restore inheritance.

For a static preview, run `npm run build` after deploying, then `npm run preview`. Rebuild after replacing the deployment manifest. ENS lookup requires a resolver on the connected network. A standard local Anvil node uses hexadecimal addresses.

The form creates standalone delegations. Democracy creates its own approval and veto delegations for each topic. The example editors and chat poll helper are tested separately. `TopicPoll` accepts a connected client with `joinChat(topic)` and `sendGroupMessage(topic, text)`.

Each poll creation message carries its own random 32-byte `nonce`. Recompute the ID with `getPollId(timestamp, getDataHash(data), nonce)` using the fields from that message. Omitting the nonce reproduces IDs from older messages. Votes reference the resulting `pollId`.

### Factories and snapshots

Typed governance factories create clones of their active implementation. Changing the implementation affects future instances only.

Democracy requires a factory that advertises the seven-argument `ProposalCreator` interface through ERC-165 and an implementation that accepts the voting source and quorum. `ProposalFactory.createProposal` supplies the caller as controller. A generic `InstanceFactory` forwards the arguments unchanged, even when configured with the same proposal implementation. For deterministic creation with `newInstance`, encode the eight-argument initializer with an explicit controller.

A token clone inherits the closing state of the selected block. Wait until the next block before transferring, minting or burning in the clone.

### Action execution

Approve the Democracy contract to collect the proposal deposit. It sends the deposit directly to its `stakeEscrow()`, separately from treasury funds and spending allowances. Settlement refunds an approved, unvetoed proposal in its original token. A rejected or vetoed proposal forfeits its deposit to the treasury at settlement. If the topic's permission was revoked, an approved proposal still receives its refund and the action is skipped. Cancelling an unfinished packed tally after its grace period returns the deposit to the original proposer.

Finalized proposals keep their results on chain. If the target reverts or the stake refund fails, the transaction rolls back. Anyone can retry `executeProposal` after the cause is resolved. A successful retry executes the action and refunds the stake once. A finalized proposal's controller can recover its ETH separately with `withdrawEther(recipient)`.

For direct calls with the ERC-20 selectors `transfer`, `transferFrom` and `approve`, Democracy requires a returned value to be ABI-encoded `true`. The proposal's original stake token must always return this value. Other contracts with these selectors can omit the return value. A returned `false` rolls back the action and refund. Democracy passes through the return data of other calls without interpreting it as a boolean.

Commit `61136a9` contains the Embark app and Solidity 0.7.3 checkpoint. The new dashboard requires the discovery events and read methods on the factory-backed contracts. Existing immutable deployments continue using their original interface.
