import { useState } from 'react';
import { zeroAddress, zeroHash, type Address } from 'viem';
import type { Deployment } from '../config.ts';
import { useGovernance } from '../governance.tsx';
import { address, field, useAction, WalletPrompt } from './common.tsx';
import { factoryAbi, readFactory, sameSettings, type Settings } from './spawnFactory.ts';

function ReceiptFactorySetup({ source, verifier, imageId, enrolled }: Omit<Settings, 'source'> & { source?: Address }) {
  const { account, client, chainId, deploy } = useGovernance();
  const task = useAction();
  const [confirmedSource, setConfirmedSource] = useState<Address>();
  const confirmed = enrolled || (!!source && confirmedSource === source);
  const [candidate, setCandidate] = useState<{ key: string; factory: Address; block: bigint; base?: Address; controller?: Address }>();
  const key = [chainId, source, verifier, imageId, enrolled].join('/').toLowerCase();
  const active = candidate?.key === key ? candidate : undefined;
  async function prepare() {
    if (!source || !confirmed) throw Error('Select and confirm the voting source first.');
    let created = active;
    if (!created) {
      const { default: bytecode } = enrolled
        ? await import('virtual:verified-enrolled-factory-bytecode')
        : await import('virtual:complete-token-factory-bytecode');
      const receipt = await deploy({ abi: factoryAbi, bytecode, args: [source, verifier, imageId] });
      if (!receipt.contractAddress) throw Error('The transaction receipt has no factory address.');
      created = { key, factory: receipt.contractAddress, block: receipt.blockNumber };
      setCandidate(created);
    }
    const { base, controller, packed } = await readFactory(client, created.factory, created.block);
    if (!controller || !sameSettings(packed, { source, verifier, imageId, enrolled })) {
      throw Error('The deployed factory does not match the selected voting source, electorate, verifier and program.');
    }
    setCandidate({ ...created, base, controller });
  }
  return <fieldset disabled={task.busy}><legend>{enrolled ? 'Enrolled tally with validity proofs' : 'Complete token electorate'}</legend>
    <p>Deploy a proposal factory for this voting source. Its controller can select the implementation for future proposals.</p>
    {!enrolled && <label><input type="checkbox" name="confirmedConservation" required checked={confirmed}
      onChange={e => setConfirmedSource(e.target.checked ? source : undefined)} />I reviewed this token and adapter. The sum of all holder balances equals the reported supply at each closing block.</label>}
    <dl><dt>Voting weight source</dt><dd>{source ?? 'Choose the voting asset first'}</dd>
      {verifier !== zeroAddress ? <><dt>Receipt verifier</dt><dd>{verifier}</dd><dt>Tally program</dt><dd>{imageId}</dd></> :
        <><dt>Tally method</dt><dd>On-chain recount</dd></>}
      <dt>Factory controller</dt><dd>{active?.controller ?? account ?? 'Connect the deploying wallet'}</dd></dl>
    <input type="hidden" name="receiptFactory" value={active?.base && confirmed ? active.factory : ''} />
    <input type="hidden" name="receiptModel" value={active?.base ?? ''} />
    {active && <p>Proposal factory <code>{active.factory}</code></p>}
    <WalletPrompt />
    {!active?.base && <button type="button" disabled={!account || !source || !confirmed} onClick={() => void task.run(prepare)}>
      {active ? 'Verify deployed factory' : enrolled ? 'Deploy enrolled receipt factory' : 'Deploy complete-electorate factory'}
    </button>}
    {task.notice}
  </fieldset>;
}

export function SpawnPolicyFields({ separateBond, setSeparateBond, tallyFactory, enrolledFactory, source, allowComplete }: {
  separateBond: boolean; setSeparateBond: (value: boolean) => void; tallyFactory?: Address; enrolledFactory?: Address; source?: Address; allowComplete: boolean
}) {
  const { addresses, tallyImageId } = useGovernance();
  const [selection, setFactory] = useState('');
  const factory = selection === 'whole' && !allowComplete ? '' : selection;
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
      <option value="custom">Choose a proposal factory</option>
    </select></label>
    {factory === 'custom' && <label>Proposal factory address<input name="customTallyFactory" required spellCheck={false} /></label>}
    {factory === 'receipt' && addresses.TallyVerifier && tallyImageId && <ReceiptFactorySetup source={source} verifier={addresses.TallyVerifier} imageId={tallyImageId} enrolled />}
    {factory === 'whole' && <ReceiptFactorySetup source={source} verifier={hasVerifier ? addresses.TallyVerifier! : zeroAddress} imageId={hasVerifier ? tallyImageId : zeroHash} enrolled={false} />}
  </fieldset>;
}

export function readSpawnPolicy(data: FormData, addresses: Deployment['addresses']) {
  const bond = field(data, 'bondAsset');
  const factory = field(data, 'tallyFactory');
  if (factory === 'receipt' && !field(data, 'receiptFactory')) throw Error('Prepare the enrolled receipt factory before reviewing the democracy.');
  if (factory === 'whole' && (!field(data, 'confirmedConservation') || !field(data, 'receiptFactory'))) throw Error('Confirm the token accounting and prepare its complete-electorate factory.');
  const prepared = factory === 'receipt' || factory === 'whole';
  const instance = {
    bondAsset: bond ? address(bond, 'ERC-20 bond asset') : zeroAddress,
    proposalFactory: factory ? address(prepared ? field(data, 'receiptFactory') : factory === 'custom' ? field(data, 'customTallyFactory') : factory, 'proposal factory') : zeroAddress
  };
  const selected = instance.proposalFactory === zeroAddress ? addresses.ProposalFactory : instance.proposalFactory;
  const mode = prepared ? factory : !factory ? 'default' : factory === 'custom' ? 'custom'
    : selected === addresses.EnrolledProposalFactory ? 'enrolled' : selected === addresses.PackedProposalFactory ? 'complete' : 'custom';
  return { instance, selected, mode, model: prepared ? address(field(data, 'receiptModel'), 'proposal implementation') : undefined } as const;
}
