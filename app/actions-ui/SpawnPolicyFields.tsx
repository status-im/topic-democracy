import { useState } from 'react';
import { t } from '../locale.ts';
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
    if (!source) throw Error(t('Select a voting source first.', 'Selecione a fonte de voto.'));
    const settings = { source, verifier, imageId, enrolled, privatePolicy };
    if (optimistic) {
      await checkAssertionWindow(client, source, !enrolled, optimistic.dispute, optimistic.tabulationDelay, await client.getBlockNumber({ cacheTime: 0 }));
    }
    let created = active;
    if (!created) {
      const receipt = await deploy(await factoryDeployment(settings, optimistic?.dispute));
      if (!receipt.contractAddress) throw Error(t('The transaction receipt has no factory address.', 'O recibo da transação não informa o endereço da fábrica.'));
      // A retry after an RPC failure must recheck the mined deployment, not pay for another.
      created = { key, factory: receipt.contractAddress, block: receipt.blockNumber };
      setCandidate(created);
    }
    const { base, controller, packed, dispute } = await readFactory(client, created.factory, created.block);
    if (!controller || !sameSettings(packed, settings)) {
      throw Error(t('The deployed factory does not match the selected voting source, electorate, verifier and program.', 'A fábrica implantada diverge da fonte de voto, eleitorado, verificador ou programa.'));
    }
    if (!sameDispute(dispute, optimistic?.dispute)) throw Error(t('The deployed factory does not match the selected dispute policy.', 'A fábrica implantada diverge das regras de contestação selecionadas.'));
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
    if (!source || !confirmed) throw Error(t('Select and confirm the voting source first.', 'Selecione e confirme a fonte de voto.'));
    await prepareFactory();
  }
  return <fieldset disabled={task.busy}><legend>{privatePolicy ? t('Private proposal factory', 'Fábrica de propostas privadas') : enrolled ? t('Enrolled tally with validity proofs', 'Apuração de inscritos com provas de validade') : t('Complete token electorate', 'Todos os titulares do token')}</legend>
    <p>{t('Deploy a proposal factory for this voting source. Its controller can select the implementation for future proposals.', 'Implante uma fábrica de propostas para esta fonte de voto. O controlador pode escolher a implementação das propostas futuras.')}</p>
    {!enrolled && <label><input type="checkbox" name="confirmedConservation" required checked={confirmed}
      onChange={e => setConfirmedSource(e.target.checked ? source : undefined)} />{t('I reviewed this token and adapter. The sum of all holder balances equals the reported supply at each closing block.', 'Revisei o token e o adaptador. A soma de todos os saldos é igual à oferta informada em cada bloco de encerramento.')}</label>}
    {active?.base && <div className="creation-success"><strong>{t('Factory verified on this network', 'Fábrica verificada nesta rede')}</strong></div>}
    <dl><dt>{t('Voting weight source', 'Fonte de peso de voto')}</dt><dd>{source ?? t('Choose the voting asset first', 'Escolha o ativo de voto')}</dd>
      {verifier !== zeroAddress ? <><dt>{t('Receipt verifier', 'Verificador de recibos')}</dt><dd>{verifier}</dd><dt>{t('Tally program', 'Programa de apuração')}</dt><dd>{imageId}</dd></> :
        <><dt>{t('Tally method', 'Método de apuração')}</dt><dd>{t('On-chain recount', 'Recontagem na rede')}</dd></>}
      {privatePolicy && <><dt>{t('Admission program', 'Programa de admissão')}</dt><dd>{privatePolicy.admissionImageId}</dd></>}
      <dt>{t('Factory controller', 'Controlador da fábrica')}</dt><dd>{active?.controller ?? account ?? t('Connect the deploying wallet', 'Conecte a carteira que fará a implantação')}</dd></dl>
    <input type="hidden" name="receiptFactory" value={active?.base && confirmed ? active.factory : ''} />
    <input type="hidden" name="receiptModel" value={active?.base ?? ''} />
    {active && <p>{t('Proposal factory', 'Fábrica de propostas')} <code>{active.factory}</code></p>}
    <WalletPrompt />
    {!active?.base && <button type="button" disabled={!account || !source || !confirmed} onClick={() => void task.run(prepare)}>
      {active ? t('Verify deployed factory', 'Verificar fábrica implantada') : privatePolicy ? t('Deploy private factory', 'Implantar fábrica privada') : enrolled ? t('Deploy enrolled receipt factory', 'Implantar fábrica para inscritos com prova') : t('Deploy complete-electorate factory', 'Implantar fábrica para todo o eleitorado')}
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
  if (coordinator.trim()) { try { keyOwner = address(coordinator.trim(), t('coordinator', 'do coordenador')); } catch { /* Show setup once an address is complete. */ } }
  const hasVerifier = addresses.TallyVerifier && tallyImageId;
  return <fieldset className="creation-policy"><legend>{t('Proposal settings', 'Processamento dos votos')}</legend>
    <div className="creation-columns">
    <label>{t('Proposal bond asset', 'Ativo de garantia da proposta')}<select value={separateBond ? 'separate' : 'default'} onChange={e => setSeparateBond(e.target.value === 'separate')}>
      <option value="default">{t('Use the voting asset for any bond', 'Usar o ativo de voto como garantia')}</option>
      <option value="separate">{t('Use a separate ERC-20', 'Usar outro token ERC-20')}</option>
    </select></label>
    <label>{t('Ballot processing', 'Processamento das cédulas')}<select name="tallyFactory" value={factory} onChange={e => setFactory(e.target.value)}>
      <option value="">{t('Default proposal factory', 'Fábrica de propostas padrão')}</option>
      {tallyFactory && <option value={tallyFactory}>{t('Packed ballots · complete token electorate', 'Cédulas em lote · todos os titulares do token')}</option>}
      {enrolledFactory && <option value={enrolledFactory}>{t('Packed ballots · enrolled electorate with on-chain counting', 'Cédulas em lote · inscritos com apuração na rede')}</option>}
      {addresses.TallyVerifier && tallyImageId && <option value="receipt">{t('Packed ballots · enrolled electorate with validity proofs', 'Cédulas em lote · inscritos com provas de validade')}</option>}
      {hasVerifier && <option value="optimistic">{t('Packed ballots · optimistic bonded tally', 'Cédulas em lote · apuração otimista com garantia')}</option>}
      {allowComplete && <option value="whole">{t('Packed ballots · complete electorate for this ERC-20', 'Cédulas em lote · todos os titulares deste ERC-20')}</option>}
      {privateTallyImageId && privateAdmissionImageId && addresses.TallyVerifier && <option value="private">{t('Encrypted ballots · private tally proof', 'Cédulas criptografadas · prova de apuração privada')}</option>}
      <option value="custom">{t('Choose a proposal factory', 'Usar uma fábrica personalizada')}</option>
    </select></label>
    </div>
    {factory === 'custom' && <p className="creation-warning">{t('Review the factory implementation and controller before using a custom address.', 'Confira a implementação e o controlador antes de usar uma fábrica personalizada.')}</p>}
    {separateBond && <label>{t('ERC-20 bond token address', 'Endereço do token ERC-20 de garantia')}<input name="bondAsset" required spellCheck={false} /></label>}
    {factory === 'private' && addresses.TallyVerifier && privateAdmissionImageId && privateTallyImageId && <>
      <p className="creation-warning">{t('The coordinator can read individual choices and must provide a proof after voting closes. Losing the decryption key can lead to cancellation.', 'O coordenador pode ler os votos individuais e deve apresentar uma prova após o encerramento. A perda da chave de descriptografia pode levar ao cancelamento.')}</p>
      <label>{t('Private electorate', 'Eleitorado privado')}<select name="privateElectorate" value={enrolled ? 'enrolled' : 'whole'} onChange={e => setElectorate(e.target.value)}>
        <option value="enrolled">{t('Enrolled holders', 'Titulares inscritos')}</option>{allowPrivateComplete && <option value="whole">{t('Complete token electorate', 'Todos os titulares do token')}</option>}</select></label>
      <label>{t('Key coordinator wallet', 'Carteira do coordenador de chaves')}<input name="keyCoordinator" value={coordinator} onChange={e => setCoordinator(e.target.value)} spellCheck={false} required /></label>
      {keyOwner && <ReceiptFactorySetup source={source} verifier={addresses.TallyVerifier} imageId={privateTallyImageId} enrolled={enrolled}
        privatePolicy={{ coordinator: keyOwner, batchImageId: privateBatchImageId, admissionImageId: privateAdmissionImageId }} />}
    </>}
    {factory === 'custom' && <label>{t('Proposal factory address', 'Endereço da fábrica de propostas')}<input name="customTallyFactory" required spellCheck={false} /></label>}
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
  if (factory === 'receipt' && !field(data, 'receiptFactory')) throw Error(t('Prepare the enrolled receipt factory before reviewing the democracy.', 'Prepare a fábrica para inscritos antes de revisar a democracia.'));
  if (factory === 'optimistic' && !field(data, 'receiptFactory')) throw Error(t('Deploy the optimistic factory before reviewing the democracy.', 'Implante a fábrica otimista antes da revisão.'));
  if (factory === 'whole' && (!field(data, 'confirmedConservation') || !field(data, 'receiptFactory'))) throw Error(t('Confirm the token accounting and prepare its complete-electorate factory.', 'Confirme a contabilidade do token e prepare a fábrica de todo o eleitorado.'));
  if (factory === 'private' && !field(data, 'receiptFactory')) throw Error(t('Enter a coordinator and deploy the private factory before reviewing the democracy.', 'Informe o coordenador e implante a fábrica privada antes da revisão.'));
  const prepared = factory === 'receipt' || factory === 'whole' || factory === 'optimistic' || factory === 'private';
  // The deployment's default can differ from the immutable default of the clone factory.
  const selected = factory ? address(prepared ? field(data, 'receiptFactory') : factory === 'custom' ? field(data, 'customTallyFactory') : factory, t('proposal factory', 'da fábrica de propostas')) : addresses.ProposalFactory;
  const instance = { bondAsset: bond ? address(bond, t('ERC-20 bond asset', 'do ativo de garantia ERC-20')) : zeroAddress, proposalFactory: selected };
  const mode = prepared ? factory : !factory ? 'default' : factory === 'custom' ? 'custom'
    : selected === addresses.EnrolledProposalFactory ? 'enrolled' : selected === addresses.PackedProposalFactory ? 'complete' : 'custom';
  return { instance, mode, model: prepared ? address(field(data, 'receiptModel'), t('proposal implementation', 'da implementação da proposta')) : undefined } as const;
}
