import { useState } from 'react';
import { parseAbi, zeroAddress, zeroHash, type Address, type Hex, type PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import { privateAbi } from './privateInbox.ts';
import { address, field, useAction, WalletPrompt } from './common.tsx';

const factoryAbi = parseAbi(['constructor(address source,address verifier,bytes32 imageId)', 'function base() view returns (address)', 'function controller() view returns (address)']);
const modelAbi = parseAbi(['function pinnedSource() view returns (address)', 'function enrollmentRequired() view returns (bool)',
  'function verifier() view returns (address)', 'function imageId() view returns (bytes32)']);
type PrivatePolicy = { batchImageId?: Hex; admissionImageId: Hex; coordinator: Address };
const batchConstructor = parseAbi(['constructor(address,bool,address,bytes32,bytes32,address,bytes32)']);
const privateConstructor = parseAbi(['constructor(address,bool,address,bytes32,bytes32,address)']);
type Settings = { privatePolicy?: PrivatePolicy; source: Address; verifier: Address; imageId: Hex; enrolled: boolean };

export async function checkReceiptFactory(client: PublicClient, factory: Address, settings: Settings, expectedModel?: Address, blockNumber?: bigint) {
  const height = blockNumber ?? await client.getBlockNumber({ cacheTime: 0 });
  const query = { address: factory, abi: factoryAbi, blockNumber: height };
  const [base, controller] = await Promise.all([client.readContract({ ...query, functionName: 'base' }), client.readContract({ ...query, functionName: 'controller' })]);
  if (expectedModel && base.toLowerCase() !== expectedModel.toLowerCase()) throw Error('The factory controller changed its implementation. Prepare a new factory.');
  const model = { address: base, abi: modelAbi, blockNumber: height };
  const [source, enrollment, verifier, imageId] = await Promise.all([
    client.readContract({ ...model, functionName: 'pinnedSource' }), client.readContract({ ...model, functionName: 'enrollmentRequired' }),
    client.readContract({ ...model, functionName: 'verifier' }), client.readContract({ ...model, functionName: 'imageId' })
  ]);
  if (enrollment !== settings.enrolled || source.toLowerCase() !== settings.source.toLowerCase() || verifier.toLowerCase() !== settings.verifier.toLowerCase() || imageId !== settings.imageId.toLowerCase()) {
    throw Error('The deployed factory does not match the selected voting source, electorate, verifier and program.');
  }
  if (settings.privatePolicy) {
    const q = { ...model, abi: privateAbi };
    const [admission, coordinator] = await Promise.all([client.readContract({ ...q, functionName: 'admissionImageId' }), client.readContract({ ...q, functionName: 'coordinator' })]);
    if (settings.privatePolicy.batchImageId && settings.privatePolicy.batchImageId.toLowerCase() !== await client.readContract({ ...q,
      abi: parseAbi(['function batchImageId() view returns(bytes32)']), functionName: 'batchImageId' })) throw Error('Unexpected encrypted batch program.');
    if (admission !== settings.privatePolicy.admissionImageId.toLowerCase() || coordinator !== settings.privatePolicy.coordinator) {
      throw Error('The factory admission program or coordinator differs from the selected private policy.');
    }
  }
  return { base, controller };
}

function ReceiptFactorySetup({ source, verifier, imageId, enrolled, privatePolicy }: Omit<Settings, 'source'> & { source?: Address }) {
  const { account, client, chainId, deploy } = useGovernance();
  const task = useAction();
  const [confirmedSource, setConfirmedSource] = useState<Address>();
  const confirmed = enrolled || (!!source && confirmedSource === source);
  const [candidate, setCandidate] = useState<{ key: string; factory: Address; block: bigint; base?: Address; controller?: Address }>();
  const key = [chainId, source, verifier, imageId, enrolled, privatePolicy?.admissionImageId, privatePolicy?.batchImageId, privatePolicy?.coordinator].join('/').toLowerCase();
  const active = candidate?.key === key ? candidate : undefined;
  async function prepare() {
    if (!source || !confirmed) throw Error('Select and confirm the voting source first.');
    let created = active;
    if (!created) {
      const { default: bytecode } = privatePolicy?.batchImageId ? await import('virtual:batch-private-factory-bytecode') : privatePolicy ? await import('virtual:private-factory-bytecode') : enrolled
        ? await import('virtual:verified-enrolled-factory-bytecode')
        : await import('virtual:complete-token-factory-bytecode');
      const receipt = await deploy(privatePolicy?.batchImageId ? { abi: batchConstructor, bytecode,
        args: [source, enrolled, verifier, privatePolicy.admissionImageId, imageId, privatePolicy.coordinator, privatePolicy.batchImageId] } :
        privatePolicy ? { abi: privateConstructor, bytecode, args: [source, enrolled, verifier, privatePolicy.admissionImageId, imageId, privatePolicy.coordinator] } :
        { abi: factoryAbi, bytecode, args: [source, verifier, imageId] });
      if (!receipt.contractAddress) throw Error('The transaction receipt has no factory address.');
      created = { key, factory: receipt.contractAddress, block: receipt.blockNumber };
      setCandidate(created);
    }
    const checked = await checkReceiptFactory(client, created.factory, { source, verifier, imageId, enrolled, privatePolicy }, undefined, created.block);
    setCandidate({ ...created, ...checked });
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
    {factory === 'receipt' && addresses.TallyVerifier && tallyImageId && <ReceiptFactorySetup source={source} verifier={addresses.TallyVerifier} imageId={tallyImageId} enrolled />}
    {factory === 'whole' && <ReceiptFactorySetup source={source} verifier={hasVerifier ? addresses.TallyVerifier! : zeroAddress} imageId={hasVerifier ? tallyImageId : zeroHash} enrolled={false} />}
  </fieldset>;
}

export function readSpawnPolicy(data: FormData) {
  const bond = field(data, 'bondAsset');
  const factory = field(data, 'tallyFactory');
  if (factory === 'receipt' && !field(data, 'receiptFactory')) throw Error('Prepare the enrolled receipt factory before reviewing the democracy.');
  if (factory === 'whole' && (!field(data, 'confirmedConservation') || !field(data, 'receiptFactory'))) throw Error('Confirm the token accounting and prepare its complete-electorate factory.');
  if (factory === 'private' && !field(data, 'receiptFactory')) throw Error('Enter a coordinator and deploy the private factory before reviewing the democracy.');
  const prepared = factory === 'receipt' || factory === 'whole' || factory === 'private';
  return {
    bondAsset: bond ? address(bond, 'ERC-20 bond asset') : zeroAddress,
    proposalFactory: factory ? address(prepared ? field(data, 'receiptFactory') : factory === 'custom' ? field(data, 'customTallyFactory') : factory, 'proposal factory') : zeroAddress
  };
}
