import { formatEther, zeroAddress, type Address } from 'viem';
import { tallyKeys } from '../../utils/referenceTally.ts';
import { useGovernance } from '../governance.tsx';
import { address, field, uint, useAction } from './common.tsx';
import { tokenAbi } from './contracts.ts';
import { expiredClaim, isTallyOpen, lastAssertionBlock, optimisticAbi, optimisticStatus, Phase, totalNames, type OptimisticPolicy, type OptimisticState } from './optimistic.ts';

export function OptimisticTally({ track, policy, state, end, verified, settled, recountComplete, wholeElectorate, supplyQuorum, supply }: {
  track: Address; policy: OptimisticPolicy; state: OptimisticState; end: bigint; verified: boolean; settled: boolean; recountComplete: boolean;
  wholeElectorate: boolean; supplyQuorum: boolean; supply?: bigint
}) {
  const { account, client, currentBlock, transact } = useGovernance();
  const task = useAction();
  const { phase, claim, allowance } = state;
  const call = { address: track, abi: optimisticAbi, blockTag: 'pending' } as const;
  const locked = !account || !verified || task.busy;
  const native = policy.collateral === zeroAddress;
  const bondUnits = (n: bigint) => native ? formatEther(n) + ' ETH' : String(n) + ' token base units';
  const next = currentBlock + 1n;
  const bond = phase === Phase.Open ? policy.assertionBond : policy.challengeBond;
  const approvalNeeded = !native && allowance < bond;
  // Clearing a partial allowance and setting its replacement each require a mined transaction.
  const approvalBlocks = allowance ? 2n : 1n;
  const firstDeposit = approvalNeeded ? next + approvalBlocks : next;
  const lastAssertion = lastAssertionBlock(state, policy, end);
  const assertionPossible = !settled && phase === Phase.Open && lastAssertion > end && next <= lastAssertion;
  const canAssert = assertionPossible && next > end && firstDeposit <= lastAssertion;
  const canChallenge = !settled && phase === Phase.Asserted && !!claim && firstDeposit <= claim.reviewEnd;
  // Another participant may assert without waiting for our allowance.
  const canPrepare = assertionPossible && !native && allowance < policy.challengeBond &&
    next + approvalBlocks <= lastAssertion + policy.reviewBlocks;
  const canExpire = expiredClaim(state, policy, next);

  async function approve(amount: bigint) {
    const target = allowance ? 0n : amount;
    await transact({ address: policy.collateral, abi: tokenAbi, functionName: 'approve', args: [track, target],
      blockTag: 'pending', optionalApprovalReturn: true });
    const actual = await client.readContract({ address: policy.collateral, abi: tokenAbi, functionName: 'allowance', args: [account!, track] });
    if (actual !== target) throw Error('The token allowance differs from the requested amount. Check the token and try again.');
    return target ? 'Dispute bond allowance approved.' : 'Previous dispute bond allowance cleared.';
  }
  async function post(data: FormData) {
    const reviewer = address(field(data, 'reviewer') || account || '', 'reviewer payout');
    const value = native ? bond : 0n;
    if (canAssert) {
      const totals = totalNames.map((label, i) => uint(field(data, 'total' + i), label));
      const eligible = totals.at(-1);
      if (totals.slice(0, -1).reduce((sum, v) => sum + v, 0n) !== eligible) throw Error('All outcomes, including blank and unrepresented weight, must sum to eligible weight.');
      if (wholeElectorate && eligible !== supply) throw Error('Eligible weight must equal the verified closing supply for this track.');
      const blank = totals[tallyKeys.indexOf('blank')];
      if (supplyQuorum && blank > 0n && supply === undefined) {
        throw Error('Prove the closing supply under Tabulation before posting blank weight.');
      }
      const evidence = field(data, 'evidence');
      if (!evidence || new TextEncoder().encode(evidence).length > 256) throw Error('Provide an evidence location of 1 to 256 bytes.');
      await transact({ ...call, functionName: 'assertTally', args: [totals, evidence, reviewer], value });
      return 'Tally asserted. The review window is open.';
    }
    if (!canChallenge || !claim) throw Error('This assertion is outside its challenge window.');
    await transact({ ...call, functionName: 'challengeTally', args: [claim.id, reviewer], value });
    return 'Challenge recorded. A validity proof or a complete recount can decide the result.';
  }
  return <fieldset><legend>Optimistic tally</legend>
    <dl>
      <dt>Tally status</dt><dd>{optimisticStatus(state, policy, currentBlock, end)}</dd>
      {assertionPossible && <><dt>Last assertion block with current snapshot</dt><dd>{String(lastAssertion)}</dd></>}
      <dt>Assertion bond / challenge bond</dt><dd>{bondUnits(policy.assertionBond)} / {bondUnits(policy.challengeBond)}</dd>
      {!native && <><dt>Bond token</dt><dd><code>{policy.collateral}</code></dd></>}
      <dt>Dispute treasury</dt><dd><code>{policy.treasury}</code></dd>
      <dt>Review / response periods</dt><dd>{String(policy.reviewBlocks)} / {String(policy.responseBlocks)} blocks</dd>
      <dt>Track recovery block</dt><dd>{String(policy.recoveryBlock)}</dd>
      {claim && <>
        <dt>Assertion ID</dt><dd><code>{claim.id}</code></dd>
        <dt>Asserter</dt><dd><code>{claim.asserter}</code></dd>
        <dt>Assertion reviewer</dt><dd><code>{claim.assertionReviewer}</code></dd>
        <dt>Evidence location</dt><dd><code>{claim.evidence}</code></dd>
        <dt>Last challenge block</dt><dd>{String(claim.reviewEnd)}</dd>
        {claim.challenger !== zeroAddress && <><dt>Challenger</dt><dd><code>{claim.challenger}</code></dd>
          <dt>Challenge reviewer</dt><dd><code>{claim.challengeReviewer}</code></dd>
          <dt>Last response block</dt><dd>{String(claim.responseEnd)}</dd></>}
      </>}
    </dl>
    {claim && <details open={phase === Phase.Asserted || phase === Phase.Challenged}><summary>Asserted totals in base units</summary>
      <dl>{totalNames.map((name, i) => <div key={name}><dt>{name}</dt><dd>{String(claim.totals[i])}</dd></div>)}</dl>
    </details>}
    {(phase === Phase.Challenged || phase === Phase.EvidenceRequired) && !settled &&
      <p>Open Portable signed ballots to submit a tally receipt or replay ballots and count closing weights for a recount.</p>}
    {(canAssert || canChallenge) && <form key={phase} onSubmit={e => {
      e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => post(data));
    }}>
      <fieldset disabled={locked}><legend>{canAssert ? 'Assert a tally' : 'Challenge this assertion'}</legend>
        {canAssert && <>
          <p>Enter closing weights in base units. An uncontested assertion can determine the track result.</p>
          {wholeElectorate && <p>{supply === undefined ? 'Prove the closing supply under Tabulation before posting a tally.' :
            'This electorate has a closing supply of ' + supply + ' base units.'}</p>}
          {!wholeElectorate && supplyQuorum && supply === undefined && <p>Prove the closing supply under Tabulation before posting blank weight.</p>}
          {!wholeElectorate && supplyQuorum && supply !== undefined && <p>If blank weight reaches or exceeds the closing supply of {String(supply)} base units, this track rejects.</p>}
          <div className="form-grid">{totalNames.map((label, i) => <label key={label}>{label} total
            <input name={'total' + i} inputMode="numeric" pattern="[0-9]+" required /></label>)}</div>
          <label>Evidence location<input name="evidence" required maxLength={256} spellCheck={false} placeholder="ipfs://…" /></label>
        </>}
        <label>Reviewer payout address<input name="reviewer" spellCheck={false} placeholder={account || 'Defaults to your wallet'} /></label>
        <p>This transaction deposits {bondUnits(bond)}. The reviewer receives one quarter of the losing bond, rounded down, if your side wins a dispute.</p>
        {approvalNeeded ? <button type="button" onClick={() => void task.run(() => approve(bond))}>{allowance ? 'Clear previous dispute allowance' : 'Approve dispute bond'}</button> :
          <button type="submit" disabled={canAssert && wholeElectorate && supply === undefined}>{canAssert ? 'Post bonded tally' : 'Post bonded challenge'}</button>}
      </fieldset>
    </form>}
    {canPrepare &&
      <details><summary>Prepare to challenge</summary>
        <p>A challenge must be mined within {String(policy.reviewBlocks)} blocks of an assertion. Approve {bondUnits(policy.challengeBond)} for this track in advance.</p>
        <button type="button" disabled={locked} onClick={() => void task.run(() => approve(policy.challengeBond))}>
          {allowance ? 'Clear previous challenge allowance' : 'Approve challenge bond in advance'}
        </button>
      </details>}
    {canExpire && <button type="button" disabled={locked} onClick={() => void task.run(async () => {
      await transact({ ...call, functionName: 'expireAssertion' }); return 'Expired assertion discarded.';
    })}>Discard expired assertion</button>}
    {!settled && isTallyOpen(phase) && next > end && <button type="button" disabled={locked || !recountComplete} onClick={() => void task.run(async () => {
      await transact({ ...call, functionName: 'resolveRecount' }); return 'Complete recount accepted.';
    })}>Resolve with complete recount</button>}
    {!!account && state.credit > 0n && <form onSubmit={e => {
      e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(async () => {
        const recipient = address(field(data, 'recipient') || account, 'withdrawal recipient');
        await transact({ ...call, functionName: 'withdrawBond', args: [recipient] }); return 'Bond credit withdrawn.';
      });
    }}>
      <label>Withdrawal recipient<input name="recipient" spellCheck={false} placeholder={account} /></label>
      <p>Available to withdraw · {bondUnits(state.credit)}</p>
      <button type="submit" disabled={locked}>Withdraw bond credit</button>
    </form>}
    {task.notice}
  </fieldset>;
}
