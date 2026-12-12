# A cheap proof for mass delegated voting

**Packed proposals accept signed ballots in a public inbox and settle each approval or veto track independently.** Voters sign with their existing wallets. Anyone can publish a batch before close, reconstruct it from logs, and sponsor a single ballot. Each track supports a permissionless on-chain recount. A verifier-enabled factory also accepts a RISC Zero Groth16 receipt for the complete tally. [Packed proposal](../contracts/democracy/proposal/PackedProposal.sol) · [Tally program](../prover/tally/src/lib.rs)

## Running a packed election

1. When spawning a democracy, choose **Ballot processing**. **Complete token electorate** covers a specific reviewed token whose positive raw balances sum exactly to its supply. **Enrolled electorate** covers all addresses admitted to that track before its voting deadline. Anyone can enroll a holder. A delegate can cast a vote with zero personal balance and without enrollment. Approval and veto have separate inboxes and electorates.
2. In **Portable signed ballots**, choose **Sign and send to relayer** when the deployment has a sponsor. You can also sign and export the file, send imported files with **Send ballots to relayer**, or pay for publication with **Publish ballots to inbox**. To verify inclusion independently, import the original file and leave the batch position empty. **Check ballot inclusion** finds the exact record in the published inbox and reports its batch, record index and block. A known batch position narrows the search. If your ballot is missing and voting is still open, anyone can publish it directly. [Receipt checks](../test/integration/inbox-receipt.test.ts)
3. For an on-chain recount, replay every batch, then count each holder. A relayer can repeat either step in bounded transactions. With a proof-based weight adapter, pin the adapter’s closing block within 256 blocks and prove each required historical value. The complete-token policy needs proven supply for its coverage check under every quorum. An enrolled track needs a reported-supply proof only for a supply-relative quorum. Incomplete counts keep the outcome pending. [Wallet workflow](../app/actions-ui/BallotExchange.tsx) · [Cross-asset elections](../test/integration/packed-governance.test.ts)
4. For a succinct proof, pin the **track’s** closing block within 256 blocks. For complete-token coverage or a supply-relative quorum, also pin the weight adapter's snapshot if it needs historical proofs, and prove its reported supply. The guest authenticates individual balances itself. Run the exporter and prover against a historical proof-capable RPC. Submit the resulting JSON through **Submit tally receipt**. The contract checks the fixed program, configured weight source, sealed inbox, track, action, closing hash, and totals. Finalize both tracks, then settle the proposal. [Guest verification](../prover/methods/guest/src/main.rs) · [Proof contract](../contracts/democracy/proposal/PackedProposal.sol)

The reference exporter reads accepted logs in chain order, checks their count and running digest, and follows the effective delegation of every represented source. For a conserving MiniMe clone it discovers holder candidates through the parent lineage and checks the sum. For enrollment it reconstructs the admission set and checks on-chain membership and cardinality. The guest independently authenticates balances and edges against the closing execution state with Steel, recovers signatures, and checks coverage. The reference exporter can also accept a candidate address file for a reviewed conserving ERC-20 with a different holder discovery mechanism. [Exporter](../scripts/export-election.ts) · [Reference implementation](../utils/referenceTally.ts)

### When a track has quorum exceptions

Use `token()` for asset discovery and adapter proofs. Use `tallySource()` for the guest's token input and the journal's source word. An empty list selects the original token. With exceptions, the source is the track itself. Its `balanceOfAt` and `totalSupplyAt` accept only the track's closing height and apply the frozen [exception list](../README.md#quorum-exceptions). A democracy rejects this single-block source when choosing its voting asset, even at that closing height. A receipt made against the raw token then has a different journal. The guest and the 15-word journal format stay the same.

Complete coverage requires the adjusted supply. Enrolled coverage still accounts for every enrolled owner, including listed owners with zero weight. The supply denominator for an absolute or qualified quorum also excludes listed balances held outside enrollment. If an adapter requires historical proofs, prove every excluded balance, even a zero balance, whenever the contract needs the supply. Check that the posting window allows these extra transactions before expanding the list on a whole-supply optimistic topic. Use `npm run tally:check` during review to compare the assertion with the filtered tally. [Cross-checks](../test/integration/quorum-exceptions.test.ts)

For unusually expensive historical reads, [process the exclusions in batches](../README.md#quorum-exceptions) before submitting a tally, resolving a recount or finalizing. Budget for those transactions when selecting the posting window. Each batch reads the same closing snapshot as a single call. The guest and exporter use the state at close, before any cache writes, so their journal stays unchanged. To stay within the RPC gas limit, the exporter and optimistic checker read each excluded balance separately at that block. They subtract the sum from the original supply and stop if a required read fails.

## Running the ballot relayer

The relayer pays the transaction fee to publish signed ballots to the packed proposal inbox. It works with either electorate and any supported voting asset. The voter signs the existing EIP-712 ballot. Holder enrollment, delegation, balance proofs and tally settlement follow the election workflow above. [Service](../relayer/server.ts) · [Publication worker](../relayer/publisher.ts)

Run `npm ci` from the repository root. The service submits EIP-1559 transactions and needs an HTTP RPC that supports them. Fund a dedicated sponsor account with the chain’s native currency and supply its private key through the service process’s `RELAYER_PRIVATE_KEY` environment variable. Use one running service and a persistent database per signer and chain. For local Anvil, copy the packed **approval** and **veto** contract addresses from the proposal page and start the service in PowerShell. Replace the two address placeholders with the tracks you want to sponsor.

```powershell
$env:RELAYER_RPC_URL = 'http://127.0.0.1:8545'
$env:RELAYER_CHAIN_ID = '31337'
$env:RELAYER_TRACKS = '<approval-track>,<veto-track>'
npm run relayer:serve
```

Set `"relayerUrl": "http://127.0.0.1:8788/ballots"` in the dashboard deployment manifest and reload. For a new local deployment, setting `RELAYER_PUBLIC_URL` before `npm run deploy:local` writes this field for you. For a hosted dashboard, publish an HTTPS endpoint reachable by the voter’s browser, forward it to the service, and set `RELAYER_ORIGINS` to the dashboard’s exact origin. The sponsor key belongs only in the service environment.

| Operator setting | Default | Meaning |
| --- | --- | --- |
| `RELAYER_HOST`, `RELAYER_PORT` | `127.0.0.1`, `8788` | HTTP listener |
| `RELAYER_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | Comma-separated browser origins. Command-line clients can submit portable files directly. |
| `RELAYER_DB` | `.relayer/ballots.sqlite` | Persistent queue, signed transactions and receipts. Use a fresh database when resetting a local chain. |
| `RELAYER_BATCH_SIZE`, `RELAYER_POLL_MS` | `512`, `1500` | Maximum records per transaction and interval between publication checks |
| `RELAYER_MAX_FEE_WEI`, `RELAYER_MAX_GAS` | `10000000000`, `3000000` | Maximum wei per gas and gas units per transaction. The worker waits when the base fee is too high and splits batches to fit the gas limit and the sponsor's available balance, including when the RPC rejects an oversized estimate. |
| `RELAYER_QUEUE_LIMIT`, `RELAYER_TRACK_LIMIT` | `4096`, `10000` | Maximum outstanding records across tracks and maximum distinct signed records ever admitted per track |
| `RELAYER_REQUESTS_PER_IP`, `RELAYER_REQUESTS_TOTAL` | `30`, `300` | POST requests per minute per connecting IP and across the service. Clients behind the same reverse proxy share its IP allowance. |
| `RELAYER_CONFIRMATIONS` | `1` | Required chain depth, including the block containing the ballot batch |

**HTTP API.** Send a version 1 portable ballot file for one sponsored track. A file may contain up to 512 records and 512 KiB. Anyone holding the file can submit it. Signatures authorize individual choices and bind them to the chain and track. Repeating the same signed record returns the same ID. Opposing signed choices remain separate records so the tally can apply its conflict rule.

```powershell
curl.exe --json "@ballot.json" http://127.0.0.1:8788/ballots
curl.exe http://127.0.0.1:8788/ballots/<id>
```

A successful POST returns HTTP 202 and `{"ids":["0x…"]}`. A GET for an ID returns its track and state. **queued** means accepted locally. **submitted** means the sponsor has reserved and signed a transaction, which may still await broadcast or mining. **confirmed** includes the transaction hash, batch number and zero-based record index after the worker verifies the mined event and the contract’s batch commitment. Use **Check ballot inclusion** for an independent chain lookup. **expired** means the record was still queued when voting closed. **failed** includes the reason. If publication is still possible, the original file can be submitted to another sponsor or published directly. [HTTP and restart tests](../test/relayer/service.test.ts)

The service persists the signed transaction before broadcast and retries those same bytes after an interrupted send. Stop the service and restart with an updated `RELAYER_TRACKS` list to change sponsorship. An explicitly empty list withdraws all tracks and keeps receipt lookup available. Queued ballots for removed tracks are marked failed. A transaction already seen by the node can still be mined and receive a confirmation. A POST with a new ballot returns HTTP 409 when the track’s voting window cannot accept it in the next block, and HTTP 429 when an admission limit is reached.

After the configured confirmation depth, the worker retains the signed bytes and inclusion block hash until that block is canonical and the RPC reports it finalized. A reorganization during this interval reopens the affected receipts and rechecks or republishes their original transactions in order. Later ballots can be published while earlier confirmations await finality. An RPC without the `finalized` block tag keeps the corresponding observations and signed bytes in the database. On a continuous chain the worker checks each new inclusion and verifies that the previously checked head is still an ancestor. Restarting the worker or changing forks triggers a full check of retained blocks. Receipts already confirmed by an older database version have no saved inclusion anchor. Verify those receipts with the dashboard’s chain lookup.

The worker also records the block that caused each queued ballot to expire. If a reorganization removes that block before finalization, the worker restores the affected ballots and checks the voting window again, even after a restart. Each ballot keeps its ID and consumes no additional lifetime sponsorship slot. Withdrawn tracks remain ineligible. Ballots that expired before this upgrade lack a block reference and cannot be restored automatically.

If a reorganization removes a track before broadcast, the worker marks its queued ballots **failed** and releases their queue slots after confirming the absence of contract code at two distinct heights on the same chain. The same check protects a signed transaction that the RPC has not seen. The worker keeps the signed bytes and nonce reserved while the absence is uncertain. The first observation must reach the configured confirmation depth. The worker retains that observation across restarts and clears it when the contract reappears. It ignores heads older than the recorded admission check. For queues created before this check was recorded, start the upgraded worker with a synchronized RPC so it can establish the height from the live contract.

The sponsor waits for its mined and pending nonces to agree before reserving a new batch. If a known pending batch expires, its signed nonce stays reserved until the transaction is mined or leaves the pool. A chain reorganization can also remove a previously mined batch after its voting window or sponsorship has ended. If a higher signed publication depends on that remembered nonce, the worker can retire it with one zero-value transfer to the sponsor itself. It persists the signed transfer before sending it. The gas limit is 21,000 and the fee cap is bounded by both the orphaned transaction and the current configuration. Only one transaction at that nonce can charge the sponsor on the canonical chain. If an operator lowers the gas or fee limit below the signed ballot or recovery transaction's budget, rebroadcast waits until both limits allow it. A transaction already held by the network can still be mined.

For a nonce gap already present when upgrading, an older database may lack the transaction at the missing nonce. Stop the publisher and back up the database. Compare the signer’s latest and pending transaction counts and inspect receipts and the node’s transaction pool. If the missing transaction is known, wait for mining or recover its original signed bytes. If the nonce is vacant and later signed transactions are waiting, the signer operator can submit a zero-value self-transfer at the missing nonce under the approved fee budget. Verify canonical inclusion and the new nonce before restarting the publisher with the same database and signer.

## Proving the tally

When selecting an external weight source or delegation contract for a receipt-enabled track, review its historical getters. The proof executes them at the closing block. A later on-chain recount asks for that same height. Both paths require the same answer, including after a proxy upgrade. A getter that depends on the relayer, transaction origin, available gas or a later block's mutable state cannot provide that guarantee. The repository’s delegation checkpoints and voting-weight adapters implement the historical reads used in these tests.

```sh
node scripts/export-election.ts "$RPC_URL" "$TRACK" election.json
topic-prover execute "$RPC_URL" election.json recount.json
topic-prover prove "$RPC_URL" election.json receipt.json
```

For complete coverage of a regular additive ERC-20, the exporter uses the underlying token's transfer events to discover candidate holders. For tokens with allocations outside that history, supply a JSON array of candidate addresses with `node scripts/export-election.ts "$RPC_URL" "$TRACK" election.json holders.json`. In both cases, the closing balances must sum exactly to the authenticated supply. An omitted positive holder prevents proof generation. Enrolled elections discover their holders from the track's events. [ERC-20 census test](../test/integration/reference-election.test.ts)

Build the guest and host on Linux or WSL. The tested CPU prover used a running Docker daemon, Rust 1.94 for the host, the RISC Zero Rust guest toolchain 1.94.1 and version 3.1.0 of both `cargo-risczero` and `r0vm`. Both Cargo lockfiles are versioned. `topic-prover image-id` prints the digest to pin with the official Groth16 verifier when creating the factory. The receipt contains the seal and totals in approve, reject, conflict, unrepresented and eligible-weight order. An execution-only result contains a null seal. [RISC Zero toolchain installation](https://dev.risczero.com/api/zkvm/install) · [Prover host](../prover/host/src/main.rs) · [Verifier builder](../prover/tools/build-verifier.py)

```sh
RISC0_BUILD_LOCKED=1 cargo build --locked --release --manifest-path prover/Cargo.toml -p topic-prover
export PATH="$PWD/prover/target/release:$PATH"
python3 prover/tools/build-verifier.py /tmp/topic-verifier.json
export TOPIC_VERIFIER_ARTIFACT=/tmp/topic-verifier.json
npm run test:prover
```

Publish the exact guest binaries alongside the program IDs when configuring a deployment. An independent relayer can check the binary against the image pinned by the track or weight adapter, then use it for `execute` or `prove`. This also works when the relayer's local compiler produces a different build.

```sh
topic-prover export-elf tally.elf
weight-prover export-elf weight.elf
export TOPIC_TALLY_ELF="$PWD/tally.elf" TOPIC_WEIGHT_ELF="$PWD/weight.elf"
topic-prover image-id
weight-prover image-id
```

The proof tests deploy the verifier on isolated Anvil nodes. The guest supports Cancun Anvil (31337) and Ethereum mainnet rules through Osaka. It checks the actual header format and rejects unsupported Amsterdam headers. The Cargo files pin the Steel v3.0.0 release commit. [Steel release source](https://github.com/Wollac/steel/tree/4cc27367913b712408c04e2facdfaf35b5146a8c) · [RISC Zero Ethereum verification](https://dev.risczero.com/api/blockchain-integration/risc-zero-on-eth)

For a local dashboard deployment, start Cancun Anvil and set `TOPIC_TALLY_IMAGE_ID` to the output of `topic-prover image-id`. Supply either `TOPIC_VERIFIER_ARTIFACT` from the builder above or an already deployed `TOPIC_TALLY_VERIFIER` address on that Anvil node. Run `npm run deploy:local`. The script records the verifier and program in the manifest and configures the complete-token factory to accept receipts. With ordinary local settings it deploys packed factories that use the on-chain recount.

To use receipts with enrollment, select the voting asset in **Spawn sub-democracy**, choose the enrolled ballot option with validity proofs and click **Deploy enrolled receipt factory**. The dashboard verifies that the new factory pins the selected source, verifier and program. The deploying wallet controls the factory’s implementation for future proposals. To reuse an existing factory, select **Choose a proposal factory** and enter its address. [Factory constructors](../contracts/democracy/proposal/PackedProposalFactory.sol) · [Dashboard launch test](../test/browser/enrolled-factory.test.ts)

For a packed approval/veto pair, recounts or receipt submission can continue past the nominal tabulation deadline. If either track is still unfinished 7,201 blocks after the later deadline, anyone can cancel the proposal. Cancellation records a terminal outcome and refunds the original bond. A pair that has already finalized uses ordinary settlement. A missing veto never authorizes execution. [Recovery tests](../test/foundry/UnfinishedTally.t.sol)

## What the proof must count

On the claims-based factory, one `voteSigned` call commits a whole batch cheaply. Each counted signed ballot still needs a separate reveal, signature check and Merkle path. Each counted nonvoter needs a claim against their closing balance and delegate chain. If a nearer voter appears during tabulation, someone must update affected claims before the deadline. A complete tally would count every eligible balance automatically. That can change an outcome where volunteers previously submitted only some claims. [Current ballot and claim processing](../contracts/democracy/proposal/Proposal.sol#L99-L188)

| Input | Rule for the tally |
| --- | --- |
| Ballots | The last direct vote in the voting window wins, including calls from contract wallets. Otherwise verify the existing EIP-712 ballot against the chain and proposal address. Count repeated signatures for one choice once. Opposite valid signed choices from one voter produce `Conflict`, including weight delegated to that voter. [Ballot rules](../contracts/democracy/proposal/Proposal.sol#L118-L165) · [Signature checks](../contracts/common/MessageSigned.sol#L41-L60) |
| Delegations | An address's nonzero local choice takes precedence. An unset or reset choice queries the parent for that same address. Following the resulting chain through address zero can reach the effective default. Stop at the first voter, even if their own balance is zero or their vote is `Conflict`. A cycle with no voter leaves the weight uncounted. [Historical choices](../contracts/democracy/delegation/Delegation.sol#L36-L68) · [Traversal](../contracts/democracy/delegation/DelegationReader.sol#L37-L59) |
| Weights and outcomes | Use each holder's MiniMe balance once, at the track's final voting block. Simple majority requires more approvals than rejections. Absolute and qualified majorities require approvals strictly above half and three fifths of snapshot supply, respectively. Ties and empty ballots reject. Approval and veto have separate windows, snapshots and delegation sources. [Quorum and balances](../contracts/democracy/proposal/Proposal.sol#L267-L305) · [Track creation and settlement](../contracts/democracy/Democracy.sol#L69-L112) |

For example, Alice holds 60 tokens and delegates to Bob, who holds zero and delegates to Carol. Carol signs Approve. If Bob submits a direct Reject, Alice's 60 count as Reject. If Bob instead submits opposite signed ballots and both enter the inbox in time, her 60 count as Conflict. If Alice votes directly, her own vote controls her 60. A prover that loads only positive-balance accounts or only people who signed misses at least one of these cases. [Delegated-voting test cases](../test/foundry/ProposalBallots.t.sol#L138-L280)

## What the earlier designs established

The original gasless branch asked voters to wait for a volunteer's inclusion proof and suggested publishing data for independent recounts. The knowledge-vault draft *ERC Micro Topic Democracy* proposed Waku for transport and a fee for staked tabulators, leaving adjudication and on-chain execution open. The *Micro Topic Democracy* requirements specified closing-block balances and separate approval and veto delegations. [Historical gasless design](https://github.com/status-im/topic-democracy/blob/79fae29a8d4589775396f3073b0e80b52df7b032/README.md#gasless-voting) · [Delegation draft](eip-2502.md#specification)

The vault's *Status Democracy / Notes / Waku v2 for Community Directory Curation DApp*, June 9 minutes, records a specific ambiguity. After a result appears, a new signature could be an omitted vote or a vote the signer withheld until seeing the result. The signature alone cannot distinguish those cases. A canonical inbox gives the deadline an observable meaning and gives voters time to obtain inclusion before it closes.

## Which proof to use

The public inbox also supports bonded optimistic tallies. The dashboard and independent checker let observers challenge an assertion and settle it with the existing receipt or a full recount. A separate research design covers encrypted choices and proof of ballot validity. [Run an optimistic election](optimistic-ballot-submission.md#run-an-optimistic-election) · [ZK ballot submission and private voting](private-ballot-submission.md)

The cost depends on which operation changes. In the existing benchmarks, publishing 10,000 public records cost 26,764,660 gas across 20 transactions. Verifying and submitting a complete tally receipt for a separate, small ETH election cost 348,116 gas. An optimistic tally with the same inbox still pays the publication cost. To reduce the cost of **casting** at scale, compare the bytes and fees per accepted ballot as well as the gas to settle the result. [Benchmark conditions and results](#measured-ballot-publication-and-proof-settlement)

| Approach | What Ethereum can verify | Fit for this project |
| --- | --- | --- |
| **Recursive validity proof of the tally** | A fixed verifier checks that a specific program consumed the entire sealed inbox and correctly allocated the authenticated snapshot supply. Many off-chain proofs can compose into one final proof per track. | Best match for binding execution without a challenger. The expensive engineering is authenticating the electorate and delegation graph, proving ECDSA recovery, and getting a proof on time. [RISC Zero proof composition](https://dev.risczero.com/api/zkvm/composition) · [Vocdoni DAVINCI paper](https://spec.davinci.vote/) |
| **Optimistic tally with a dispute window** | A bonded party posts five totals. A funded observer can challenge the assertion and anyone can supply a validity receipt or finish a recount. | Avoids proving an uncontested result. A wrong assertion can become binding if nobody challenges it in time. [Implementation and measurements](optimistic-ballot-submission.md) |
| **Sponsored voting on a rollup** | The rollup executes voting and settles through its own proof or dispute mechanism. A voting contract on another chain can authenticate Ethereum voting power at a snapshot. | Practical if the immediate goal is gasless UX. Each vote and delegated claim still costs execution unless the tally algorithm also changes. Cross-chain approval and veto require settlement finality. [Aave governance](https://aave.com/docs/ecosystem/governance) |
| **Sparse Merkle tree, multiproof, or KZG vector commitment** | Membership, keyed absence in a sparse map, or values at committed positions. EIP-4844's KZG point proof is 48 bytes and its precompile costs 50,000 gas per opening. | Useful for receipts and data publication. These checks alone say nothing about signature validity, omitted eligible holders, or which delegate should get their weight. [Project's sparse-tree proposal](https://github.com/status-im/topic-democracy/issues/8) · [EIP-4844](https://eips.ethereum.org/EIPS/eip-4844) |

Two voting precedents narrow the implementation choice. RISC Zero's governance showcase records an input stream in a running hash and proves signatures and duplicate processing. Its prototype puts ballots on-chain and leaves voting-power lookup outside the guest. DAVINCI verifies signatures, eligibility and batch state transitions, but its census assigns each voter a weight. Here, even a zero-weight delegate can acquire influence after the final signed ballot arrives. An election-wide participant map must precede weight allocation. MACI is a candidate if private ballots become a requirement, with different voter keys, coordinator duties and tally rules. [Bonsai governance showcase](https://github.com/risc0/risc0/blob/c19fd33acb0404957b11579253be303c8972ab7d/bonsai/examples/governance/README.md) · [DAVINCI census and batch program](https://spec.davinci.vote/) · [MACI workflow](https://maci.pse.dev/docs/v2.x/core-concepts/workflow)

## Proposed protocol for an opt-in proposal factory

1. **Accept ballots before the deadline.** Keep the current wallet signature and direct contract-wallet vote. Allow any relayer to post a batch. For the first prototype, publish packed records as calldata. Have the proposal accumulate the ordered batch commitments, record counts and direct-vote updates in a running hash. Fix the encoding and deterministic handling of malformed, invalid and repeated records so one bad record cannot block a tally. An unchanged legacy `voteSigned(bytes32)` root has no body or authenticated count and cannot serve as an input to this guarantee. [Existing signed and direct entry points](../contracts/democracy/proposal/Proposal.sol#L99-L125) · [Running-hash precedent](https://github.com/risc0/risc0/blob/c19fd33acb0404957b11579253be303c8972ab7d/bonsai/examples/governance/README.md)
2. **Give a voter two ways to check inclusion.** A wallet can look up its exact record in a published batch, check the batch against the contract, and display its confirmed position. If it sees no inclusion in time, anyone can sponsor submission of the original signature directly to the mandatory inbox before close. A sequencer's private acknowledgment or a Waku broadcast gives no such guarantee. For a rollup inbox, define the deadline against the chain that receives forced entries. For blobs, bind each batch's decoded records and count to the versioned hashes actually published in its transaction, and keep archival copies for later proof generation. IPFS is useful as an archive alongside a data-availability layer. [Forced-inclusion precedent](https://docs.arbitrum.io/how-arbitrum-works/deep-dives/forced-transactions) · [Ethereum data availability](https://ethereum.org/developers/docs/data-availability/) · [MACI relayer availability caveat](https://maci.pse.dev/docs/technical-references/offchain-relayer/)
3. **Authenticate the electorate at close.** Anchor each track's closing block hash on-chain while it is available and verify the header's state root against that hash. For a supported, balance-conserving MiniMe lineage, an indexer can *discover* candidate holders. The prover authenticates positive balances for strictly increasing unique addresses and proves their exact, non-overflowing sum equals the authenticated snapshot supply. Omitting any positive holder then breaks the equality. Include inherited clone balances at the applicable parent snapshot block. Storage proofs authenticate queried slots, while the supply invariant establishes full coverage. For other token implementations require an independently verified complete holder commitment and weight rule, or select the existing factory at proposal creation. A matching ABI or an operator-supplied list is insufficient. [MiniMe snapshot lookup](../contracts/token/MiniMeToken.sol#L320-L375) · [External token and delegation selection](../contracts/democracy/DemocracyFactory.sol#L28-L65) · [EIP-1186 storage proofs](https://eips.ethereum.org/EIPS/eip-1186)
4. **Resolve the entire graph against the final ballots.** First consume every inbox record and reduce the choices for each voter, including direct updates in chain order. Then authenticate the effective edge of each reachable nonvoter under the selected delegation contract at the snapshot. Include zero-balance intermediates, address zero, default changes and parent fallbacks. Pin supported code and storage layouts, including clone targets, or prove the external view execution against the anchored state. A prover can share work across holders by labeling each voting node with itself at distance zero. Each resolved nonvoter inherits its successor's voter and has distance one greater. Each unresolved nonvoter must have an unresolved successor. Check every successor and bound distances with ordinary integer arithmetic. These rules give a voter-free cycle no weight and give a cycle containing voters the first participating voter along each directed path. [Historical delegation lookup](../contracts/democracy/delegation/Delegation.sol#L40-L69) · [Nearest-voter traversal](../contracts/democracy/delegation/DelegationReader.sol#L39-L59)
5. **Verify and settle once per track.** Bind the program version, chain ID, proposal and track, action/configuration, token and delegation source, close block hash, sealed inbox digest and count, and resulting totals. Enforce `approve + reject + conflict + unrepresented == snapshotSupply` without overflow. Chunk proofs must cover contiguous, nonoverlapping input ranges and holder ranges, with the same final participant map and snapshot. An optional proved per-holder output map lets a wallet verify who received its weight and why. Anyone with the public inputs and witnesses can generate or submit the proof. Each proposal pins its verifier and program at creation. The governance contract applies its quorum and waits for both approval and veto. Give proving a separate time budget from ballot admission. Define a missed-proof state with a retry or a fresh election and explicit stake disposition. Automatically treating a missing veto proof as an empty veto could execute an action without counting its opposition. [Current execution rules](../contracts/democracy/Democracy.sol#L94-L121) · [Proof composition](https://dev.risczero.com/api/zkvm/composition)

For a cheap individual receipt, an accepted batch can also commit to an indexed tree of its records. Tie that root to the published bytes in the proof. A voter then checks one short path locally. A separate leaf in the proved output map can show the holder, snapshot weight, effective voter and final choice. The first receipt answers “was my signed record accepted?” and the second answers “how was my weight counted?” Neither requires an on-chain reveal per voter.

## Costs and evidence

On the original benchmark commit `19638e7` (rebased as `244bff3` with the same contracts), the Foundry medians at the governance proxy were **57,355 gas** for `voteSigned` (one root), **150,992** for `tabulateSigned` (one ballot), and **78,425** for `tabulateDelegated` (one source). These are small-fixture call medians, including negative cases. A million-ballot benchmark needs actual large batches, realistic paths and receipts. The portable UI currently caps a batch at 512 entries. [Foundry ballot scenarios](../test/foundry/ProposalBallots.t.sol) · [Portable batch format](../app/actions-ui/ballotFiles.ts#L7-L30)

Reproduce in PowerShell with the repository's Foundry settings.

```powershell
$env:FOUNDRY_FUZZ_SEED = '0x1234'
forge test --match-path 'test/foundry/{ProposalBallots,ProposalLifecycle}.t.sol' --gas-report
```

| Scale | Packed signed records | Minimum blobs at 31 payload bytes per field element |
| ---: | ---: | ---: |
| 100,000 signed ballots | 6.6 MB | 52 |
| 1,000,000 signed ballots | 66 MB | 520 |

This sizing uses the current 65-byte recoverable signature plus one byte of choice, amortizing the track identifier across each batch. It excludes framing, partially filled batches, direct votes, and snapshot witnesses. Each blob has 4,096 field elements. Spread publication across the voting window and budget it independently of proof verification. Voters can pay zero gas while relayers or the democracy still pay for data and proving. [Signature format](../contracts/common/MessageSigned.sol#L31-L60) · [Blob format and fee market](https://eips.ethereum.org/EIPS/eip-4844)

As an external comparison, DAVINCI reports **84.3 seconds** for a steady batch of **512 ballots** with two active fields and one refresh per ballot, on one RTX 5090. Its proof was **768 bytes plus 512 bytes of public values**. Two-blob settlement on Gnosis Chain used **460,000–500,000 execution gas**, with blob fees separately payable. Those are measurements of its election program. Topic Democracy's Ethereum snapshot reads and delegation traversal require their own measurements. [DAVINCI performance evaluation](https://spec.davinci.vote/#performance-evaluation)

## Reference recount measurements

On an AMD Ryzen 9 9950X with Node v24.21.0, the TypeScript reference implementation replayed the following corpora in 512-record batches. The repeated-signature runs exercised publication volume and deduplication. Signature generation was outside the timed section. Each run also allocated closing balances over graphs with 1,000 or 10,000 holders and 100 or 20,000 intermediate nodes. The largest graph took 22–27 ms after ballot recovery for the three repeated-signature runs. Process peak RSS includes fixture construction. [Reproducible benchmark](../scripts/benchmark-tally.ts)

| Signed records | Distinct signatures | Packed data | Replay wall time | Process CPU time | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 256 | 0.66 MB | 0.30 s | 0.31 s | 144 MiB |
| 100,000 | 256 | 6.6 MB | 0.54 s | 0.58 s | 191 MiB |
| 1,000,000 | 256 | 66 MB | 3.10 s | 3.20 s | 419 MiB |
| 10,000 | 10,000 | 0.66 MB | 10.06 s | 10.14 s | 201 MiB |
| 100,000 | 100,000 | 6.6 MB | 115.51 s | 115.16 s | 396 MiB |
| 1,000,000 | 1,000,000 | 66 MB | 1,256.00 s | 1,255.27 s | 2,124 MiB |

Run `node scripts/benchmark-tally.ts` for the three repeated-signature scales. For the largest distinct-signature case, run `node --max-old-space-size=8192 scripts/benchmark-tally.ts 1000000 1000000`. After signature recovery, allocating weight for 10,000 holders through the graph with 20,000 intermediate nodes took 218 ms.

## Measured ballot publication and proof settlement

One relayer published batches of up to 512 packed records to an Osaka Anvil 1.10.1 node. The corpus cycled through 512 genuine, distinct EIP-712 signatures. The benchmark checked each transaction's calldata and emitted records, then compared the final digest and record count to the sealed inbox. The gas column sums the relayer's transaction receipts. [Publication benchmark](../scripts/benchmark-inbox.ts)

| Signed records | Transactions | Calldata bytes | Publication gas | Gas per record |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 20 | 661,360 | 26,764,660 | 2,676.47 |
| 100,000 | 196 | 6,613,328 | 267,557,990 | 2,675.58 |
| 1,000,000 | 1,954 | 66,132,872 | 2,675,448,980 | 2,675.45 |

Reproduce with `forge build` and `node scripts/benchmark-inbox.ts`. Anvil mined these transactions locally. On Ethereum, publication would need block space over the voting window and each sponsor would pay the prevailing fee.

In separate small elections, a holder delegated to a zero-weight signer and a sponsor published the ballot. The RISC Zero prover produced a Groth16 receipt over the closing state. On Anvil, the official verifier rejected altered totals, accepted the original receipt, and the track finalized. The timings include witness retrieval and proving on the Ryzen 9 9950X workstation with concurrent workloads. Submission gas excludes deployment, ballot publication, the separate closing-block pin and finalization. [Tally receipt tests](../prover/tests/receipt.test.ts)

| Operation | Proof generation | Seal | Submission gas |
| --- | ---: | ---: | ---: |
| Inherited MiniMe balance, complete electorate | 510.1 s | 260 bytes | 366,794 |
| Regular ERC-20 balance, enrolled electorate | 412.0 s | 260 bytes | 347,924 |
| Native ETH balance, enrolled electorate | 392.5 s | 260 bytes | 348,116 |
| Historical supply call through an ERC-20 proxy | 340.3 s | 260 bytes | 303,333 |

The table used Cancun Anvil. Repeating the MiniMe proof on an Osaka node with mainnet chain rules took 280.6 s and 366,818 gas to submit. The proxy measurement used the separate weight program and authenticated a past supply of 32 after the token reported 96. A million-record publication and an independent CPU recount have been measured. The proving time and memory needed to settle a million distinct ballots remain open. [Weight receipt test](../prover/tests/view-weight.test.ts)

On a separate execution-only pass over those Cancun fixtures, retrieving the state witnesses from local Anvil took 59–61 ms per tally and 13 ms for the proxy supply. The three tally guests used 2.00–2.22 million user cycles across three segments each. The proxy read used 421,297 user cycles in one segment. GNU `time -v` reported a peak process RSS of 9.19 GiB for the tally proof test run and 9.16 GiB for the separate proxy proof run. These figures exclude memory used by Docker's Groth16 service. Both hosts print witness preflight time separately from execution or proving time.

To measure how the proving program scales with distinct signatures and funded holders, run `node scripts/benchmark-guest.ts` after building the host and contracts. Each signer held one unit, and two additional holders routed their balances through the delegation graph. Each guest journal matched the on-chain digest and independently calculated totals. These runs execute the real zkVM program without producing a Groth16 seal. [Guest benchmark](../scripts/benchmark-guest.ts)

| Distinct signed ballots | Positive-balance holders | Export | State preflight | Guest execution | User cycles | Segments |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 3 | 0.027 s | 0.079 s | 0.418 s | 2,780,781 | 4 |
| 32 | 34 | 0.072 s | 0.389 s | 1.077 s | 26,828,812 | 30 |
| 512 | 514 | 1.260 s | 9.503 s | 11.440 s | 402,574,941 | 432 |
