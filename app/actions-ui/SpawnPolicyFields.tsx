import { useState } from 'react';
import { parseAbi, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import type { Deployment } from '../config.ts';
import { useGovernance } from '../governance.tsx';
import { address, field, uint, useAction, WalletPrompt } from './common.tsx';
import { factoryAbi, readFactory, sameDispute, sameSettings, type Settings } from './spawnFactory.ts';
import { checkAssertionWindow } from './proofSnapshot.ts';
import { packedTallyRetryBlocks, type DisputePolicy } from './optimistic.ts';

const batchConstructor = parseAbi(['constructor(address,bool,address,bytes32,bytes32,address,bytes32)']);
const privateConstructor = parseAbi(['constructor(address,bool,address,bytes32,bytes32,address)']);
const optimisticConstructor = parseAbi(['constructor(address source,bool enrolled,address verifier,bytes32 imageId,address collateral,uint256 assertionBond,uint256 challengeBond,uint256 reviewBlocks,uint256 responseBlocks,address treasury)']);
export function parseDisputePolicy(data: FormData): DisputePolicy {
  const collateral = field(data, 'collateral');
  const reviewBlocks = uint(field(data, 'reviewBlocks'), 'challenge window', 1n);
  const responseBlocks = uint(field(data, 'responseBlocks'), 'response window', 1n);
  if (reviewBlocks + responseBlocks > packedTallyRetryBlocks) throw Error('The challenge and response windows together can be at most 7,200 blocks.');
  const assertionBond = uint(field(data, 'assertionBond'), 'assertion bond', 1n);
  const challengeBond = uint(field(data, 'challengeBond'), 'challenge bond', 1n);
  if (assertionBond + challengeBond >= 2n ** 256n) throw Error('The two bonds together must fit in one escrow balance.');
  return {
    collateral: collateral ? address(collateral, 'dispute collateral', true) : zeroAddress,
    assertionBond, challengeBond,
    reviewBlocks, responseBlocks,
    treasury: address(field(data, 'treasury'), 'dispute treasury')
  };
}

async function factoryDeployment({ source, verifier, imageId, enrolled, privatePolicy }: Settings, dispute?: DisputePolicy) {
  if (privatePolicy) {
    const args = [source, enrolled, verifier, privatePolicy.admissionImageId, imageId, privatePolicy.coordinator];
    if (privatePolicy.batchImageId) {
      const { default: bytecode } = await import('virtual:batch-private-factory-bytecode');
      return { abi: batchConstructor, bytecode, args: [...args, privatePolicy.batchImageId] };
    }
    const { default: bytecode } = await import('virtual:private-factory-bytecode');
    return { abi: privateConstructor, bytecode, args };
  }
  if (dispute) {
    const { default: bytecode } = await import('virtual:optimistic-factory-bytecode');
    return { abi: optimisticConstructor, bytecode, args: [
      source, enrolled, verifier, imageId, dispute.collateral, dispute.assertionBond, dispute.challengeBond,
      dispute.reviewBlocks, dispute.responseBlocks, dispute.treasury
    ] };
  }
  const { default: bytecode } = enrolled
    ? await import('virtual:verified-enrolled-factory-bytecode')
    : await import('virtual:complete-token-factory-bytecode');
  return { abi: factoryAbi, bytecode, args: [source, verifier, imageId] };
}

type FactorySelection = Omit<Settings, 'source'> & { source?: Address };
function usePreparedFactory({ source, verifier, imageId, enrolled, privatePolicy }: FactorySelection) {
  const { account, client, chainId, deploy } = useGovernance();
  const task = useAction();
  const [candidate, setCandidate] = useState<{ key: string; factory: Address; block: bigint; base?: Address; controller?: Address }>();
  const key = [chainId, source, verifier, imageId, enrolled, privatePolicy?.admissionImageId, privatePolicy?.batchImageId, privatePolicy?.coordinator].join('/').toLowerCase();
  const active = candidate?.key === key ? candidate : undefined;
  async function prepareFactory(optimistic?: { dispute: DisputePolicy; tabulationDelay: string }) {
    if (!source) throw Error('Select a voting source first.');
    const settings = { source, verifier, imageId, enrolled, privatePolicy };
    if (optimistic) {
      await checkAssertionWindow(client, source, !enrolled, optimistic.dispute, optimistic.tabulationDelay, await client.getBlockNumber({ cacheTime: 0 }));
    }
    let created = active;
    if (!created) {
      const receipt = await deploy(await factoryDeployment(settings, optimistic?.dispute));
      if (!receipt.contractAddress) throw Error('The transaction receipt has no factory address.');
      // A retry after an RPC failure must recheck the mined deployment, not pay for another.
      created = { key, factory: receipt.contractAddress, block: receipt.blockNumber };
      setCandidate(created);
    }
    const { base, controller, packed, dispute } = await readFactory(client, created.factory, created.block);
    if (!controller || !sameSettings(packed, settings)) {
      throw Error('The deployed factory does not match the selected voting source, electorate, verifier and program.');
    }
    if (!sameDispute(dispute, optimistic?.dispute)) throw Error('The deployed factory does not match the selected dispute policy.');
    setCandidate({ ...created, base, controller });
  }
  return { account, task, active, prepareFactory, reset: () => setCandidate(undefined) };
}

function OptimisticFactorySetup({ source, verifier, imageId, allowComplete }: { source?: Address; verifier: Address; imageId: Hex; allowComplete: boolean }) {
  const [whole, setWhole] = useState(false);
  const { account, task, active, prepareFactory, reset } = usePreparedFactory({ source, verifier, imageId, enrolled: !whole });
  async function prepare(data: FormData) {
    if (whole && (!allowComplete || !field(data, 'confirmedConservation'))) throw Error('Confirm that all holder balances sum to supply.');
    await prepareFactory({ dispute: parseDisputePolicy(data), tabulationDelay: uint(field(data, 'tabulationDelay'), 'tabulation period').toString() });
  }
  return <fieldset disabled={task.busy} onChange={reset}><legend>Optimistic tally policy</legend>
    <p>After review, an unchallenged tally can determine the outcome. Challenging it requires posting collateral.</p>
    <label>Optimistic electorate<select name="optimisticElectorate" value={whole ? 'whole' : 'enrolled'} onChange={e => setWhole(e.target.value === 'whole')}>
      <option value="enrolled">Enrolled holders</option>{allowComplete && <option value="whole">Complete token electorate</option>}</select></label>
    {whole && <label><input type="checkbox" name="confirmedConservation" required />I reviewed this voting source. All holder balances sum to the reported supply.</label>}
    <label>Dispute collateral (ERC-20 address, blank for native currency)<input name="collateral" spellCheck={false} /></label>
    <label>Assertion bond (base units)<input name="assertionBond" inputMode="numeric" required /></label>
    <label>Challenge bond (base units)<input name="challengeBond" inputMode="numeric" required /></label>
    <label>Challenge window (blocks)<input name="reviewBlocks" inputMode="numeric" required /></label>
    <label>Response window (blocks)<input name="responseBlocks" inputMode="numeric" required /></label>
    <label>Dispute treasury address<input name="treasury" spellCheck={false} required /></label>
    <input type="hidden" name="receiptFactory" value={active?.base ? active.factory : ''} />
    <input type="hidden" name="receiptModel" value={active?.base ?? ''} />
    {active && <p>Proposal factory <code>{active.factory}</code></p>}
    <WalletPrompt />
    <button type="button" disabled={!account || !source || !!active?.base} onClick={e => {
      const data = new FormData(e.currentTarget.form!);
      void task.run(() => prepare(data));
    }}>{active && !active.base ? 'Verify deployed factory' : 'Deploy optimistic factory'}</button>{task.notice}
  </fieldset>;
}

function ReceiptFactorySetup({ source, verifier, imageId, enrolled, privatePolicy }: FactorySelection) {
  const { account, task, active, prepareFactory } = usePreparedFactory({ source, verifier, imageId, enrolled, privatePolicy });
  const [confirmedSource, setConfirmedSource] = useState<Address>();
  const confirmed = enrolled || (!!source && confirmedSource === source);
  async function prepare() {
    if (!source || !confirmed) throw Error('Select and confirm the voting source first.');
    await prepareFactory();
  }
  return <fieldset disabled={task.busy}><legend>{privatePolicy ? 'Private proposal factory' : enrolled ? 'Enrolled tally with validity proofs' : 'Complete token electorate'}</legend>
    <p>Deploy a proposal factory for this voting source. Its controller can select the implementation for future proposals.</p>
    {!enrolled && <label><input type="checkbox" name="confirmedConservation" required checked={confirmed}
      onChange={e => setConfirmedSource(e.target.checked ? source : undefined)} />I reviewed this token and adapter. The sum of all holder balances equals the reported supply at each closing block.</label>}
    <dl><dt>Voting weight source</dt><dd>{source ?? 'Choose the voting asset first'}</dd>
      {verifier !== zeroAddress ? <><dt>Receipt verifier</dt><dd>{verifier}</dd><dt>Tally program</dt><dd>{imageId}</dd></> :
        <><dt>Tally method</dt><dd>On-chain recount</dd></>}
      {privatePolicy && <><dt>Admission program</dt><dd>{privatePolicy.admissionImageId}</dd></>}
      <dt>Factory controller</dt><dd>{active?.controller ?? account ?? 'Connect the deploying wallet'}</dd></dl>
    <input type="hidden" name="receiptFactory" value={active?.base && confirmed ? active.factory : ''} />
    <input type="hidden" name="receiptModel" value={active?.base ?? ''} />
    {active && <p>Proposal factory <code>{active.factory}</code></p>}
    <WalletPrompt />
    {!active?.base && <button type="button" disabled={!account || !source || !confirmed} onClick={() => void task.run(prepare)}>
      {active ? 'Verify deployed factory' : privatePolicy ? 'Deploy private factory' : enrolled ? 'Deploy enrolled receipt factory' : 'Deploy complete-electorate factory'}
    </button>}
    {task.notice}
  </fieldset>;
}

export function SpawnPolicyFields({ separateBond, setSeparateBond, tallyFactory, enrolledFactory, source, allowComplete, allowPrivateComplete }: {
  separateBond: boolean; setSeparateBond: (value: boolean) => void; tallyFactory?: Address; enrolledFactory?: Address; source?: Address; allowComplete: boolean; allowPrivateComplete: boolean
}) {
  const { addresses, tallyImageId, privateTallyImageId, privateAdmissionImageId, privateBatchImageId } = useGovernance();
  const [coordinator, setCoordinator] = useState('');
  const [electorate, setElectorate] = useState('enrolled');
  const [selection, setFactory] = useState('');
  const factory = selection === 'whole' && !allowComplete ? '' : selection;
  const enrolled = electorate === 'enrolled' || !allowPrivateComplete;
  let keyOwner: Address | undefined;
  if (coordinator.trim()) { try { keyOwner = address(coordinator.trim(), 'coordinator'); } catch { /* Show setup once an address is complete. */ } }
  const hasVerifier = addresses.TallyVerifier && tallyImageId;
  return <fieldset><legend>Proposal settings</legend>
    <label>Proposal bond asset<select value={separateBond ? 'separate' : 'default'} onChange={e => setSeparateBond(e.target.value === 'separate')}>
      <option value="default">Use the voting asset for any bond</option>
      <option value="separate">Use a separate ERC-20</option>
    </select></label>
    {separateBond && <label>ERC-20 bond token address<input name="bondAsset" required spellCheck={false} /></label>}
    <label>Ballot processing<select name="tallyFactory" value={factory} onChange={e => setFactory(e.target.value)}>
      <option value="">Default proposal factory</option>
      {tallyFactory && <option value={tallyFactory}>Packed ballots · complete token electorate</option>}
      {enrolledFactory && <option value={enrolledFactory}>Packed ballots · enrolled electorate with on-chain counting</option>}
      {addresses.TallyVerifier && tallyImageId && <option value="receipt">Packed ballots · enrolled electorate with validity proofs</option>}
      {hasVerifier && <option value="optimistic">Packed ballots · optimistic bonded tally</option>}
      {allowComplete && <option value="whole">Packed ballots · complete electorate for this ERC-20</option>}
      {privateTallyImageId && privateAdmissionImageId && addresses.TallyVerifier && <option value="private">Encrypted ballots · private tally proof</option>}
      <option value="custom">Choose a proposal factory</option>
    </select></label>
    {factory === 'private' && addresses.TallyVerifier && privateAdmissionImageId && privateTallyImageId && <>
      <p>The coordinator can read individual choices and must provide a proof after voting closes. Losing the decryption key can lead to cancellation.</p>
      <label>Private electorate<select name="privateElectorate" value={enrolled ? 'enrolled' : 'whole'} onChange={e => setElectorate(e.target.value)}>
        <option value="enrolled">Enrolled holders</option>{allowPrivateComplete && <option value="whole">Complete token electorate</option>}</select></label>
      <label>Key coordinator wallet<input name="keyCoordinator" value={coordinator} onChange={e => setCoordinator(e.target.value)} spellCheck={false} required /></label>
      {keyOwner && <ReceiptFactorySetup source={source} verifier={addresses.TallyVerifier} imageId={privateTallyImageId} enrolled={enrolled}
        privatePolicy={{ coordinator: keyOwner, batchImageId: privateBatchImageId, admissionImageId: privateAdmissionImageId }} />}
    </>}
    {factory === 'custom' && <label>Proposal factory address<input name="customTallyFactory" required spellCheck={false} /></label>}
    {factory === 'optimistic' && addresses.TallyVerifier && tallyImageId && <OptimisticFactorySetup
      key={[source, addresses.TallyVerifier, tallyImageId, allowComplete].join('/')} source={source} verifier={addresses.TallyVerifier} imageId={tallyImageId}
      allowComplete={allowComplete || source?.toLowerCase() === addresses.MiniMeToken.toLowerCase()} />}
    {factory === 'receipt' && addresses.TallyVerifier && tallyImageId && <ReceiptFactorySetup source={source} verifier={addresses.TallyVerifier} imageId={tallyImageId} enrolled />}
    {factory === 'whole' && <ReceiptFactorySetup source={source} verifier={hasVerifier ? addresses.TallyVerifier! : zeroAddress} imageId={hasVerifier ? tallyImageId : zeroHash} enrolled={false} />}
  </fieldset>;
}

export function readSpawnPolicy(data: FormData, addresses: Deployment['addresses']) {
  const bond = field(data, 'bondAsset');
  const factory = field(data, 'tallyFactory');
  if (factory === 'receipt' && !field(data, 'receiptFactory')) throw Error('Prepare the enrolled receipt factory before reviewing the democracy.');
  if (factory === 'optimistic' && !field(data, 'receiptFactory')) throw Error('Deploy the optimistic factory before reviewing the democracy.');
  if (factory === 'whole' && (!field(data, 'confirmedConservation') || !field(data, 'receiptFactory'))) throw Error('Confirm the token accounting and prepare its complete-electorate factory.');
  if (factory === 'private' && !field(data, 'receiptFactory')) throw Error('Enter a coordinator and deploy the private factory before reviewing the democracy.');
  const prepared = factory === 'receipt' || factory === 'whole' || factory === 'optimistic' || factory === 'private';
  // The deployment's default can differ from the immutable default of the clone factory.
  const selected = factory ? address(prepared ? field(data, 'receiptFactory') : factory === 'custom' ? field(data, 'customTallyFactory') : factory, 'proposal factory') : addresses.ProposalFactory;
  const instance = { bondAsset: bond ? address(bond, 'ERC-20 bond asset') : zeroAddress, proposalFactory: selected };
  const mode = prepared ? factory : !factory ? 'default' : factory === 'custom' ? 'custom'
    : selected === addresses.EnrolledProposalFactory ? 'enrolled' : selected === addresses.PackedProposalFactory ? 'complete' : 'custom';
  return { instance, mode, model: prepared ? address(field(data, 'receiptModel'), 'proposal implementation') : undefined } as const;
}
