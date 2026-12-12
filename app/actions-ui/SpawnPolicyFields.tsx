import { useState } from 'react';
import { t } from '../locale.ts';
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
  if (expectedModel && base.toLowerCase() !== expectedModel.toLowerCase()) throw Error(t('The factory controller changed its implementation. Prepare a new factory.', 'O controlador alterou a implementação. Prepare outra fábrica.'));
  const model = { address: base, abi: modelAbi, blockNumber: height };
  const [source, enrollment, verifier, imageId] = await Promise.all([
    client.readContract({ ...model, functionName: 'pinnedSource' }), client.readContract({ ...model, functionName: 'enrollmentRequired' }),
    client.readContract({ ...model, functionName: 'verifier' }), client.readContract({ ...model, functionName: 'imageId' })
  ]);
  if (enrollment !== settings.enrolled || source.toLowerCase() !== settings.source.toLowerCase() || verifier.toLowerCase() !== settings.verifier.toLowerCase() || imageId !== settings.imageId.toLowerCase()) {
    throw Error(t('The deployed factory does not match the selected voting source, electorate, verifier and program.', 'A fábrica implantada diverge da fonte de voto, eleitorado, verificador ou programa.'));
  }
  if (settings.privatePolicy) {
    const q = { ...model, abi: privateAbi };
    const [admission, coordinator] = await Promise.all([client.readContract({ ...q, functionName: 'admissionImageId' }), client.readContract({ ...q, functionName: 'coordinator' })]);
    if (settings.privatePolicy.batchImageId && settings.privatePolicy.batchImageId.toLowerCase() !== await client.readContract({ ...q,
      abi: parseAbi(['function batchImageId() view returns(bytes32)']), functionName: 'batchImageId' })) throw Error(t('Unexpected encrypted batch program.', 'Programa de lotes criptografados inesperado.'));
    if (admission !== settings.privatePolicy.admissionImageId.toLowerCase() || coordinator !== settings.privatePolicy.coordinator) {
      throw Error(t('The factory admission program or coordinator differs from the selected private policy.', 'O programa de admissão ou o coordenador diverge da política privada escolhida.'));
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
    if (!source || !confirmed) throw Error(t('Select and confirm the voting source first.', 'Selecione e confirme a fonte de voto.'));
    let created = active;
    if (!created) {
      const { default: bytecode } = privatePolicy?.batchImageId ? await import('virtual:batch-private-factory-bytecode') : privatePolicy ? await import('virtual:private-factory-bytecode') : enrolled
        ? await import('virtual:verified-enrolled-factory-bytecode')
        : await import('virtual:complete-token-factory-bytecode');
      const receipt = await deploy(privatePolicy?.batchImageId ? { abi: batchConstructor, bytecode,
        args: [source, enrolled, verifier, privatePolicy.admissionImageId, imageId, privatePolicy.coordinator, privatePolicy.batchImageId] } :
        privatePolicy ? { abi: privateConstructor, bytecode, args: [source, enrolled, verifier, privatePolicy.admissionImageId, imageId, privatePolicy.coordinator] } :
        { abi: factoryAbi, bytecode, args: [source, verifier, imageId] });
      if (!receipt.contractAddress) throw Error(t('The transaction receipt has no factory address.', 'O recibo da transação não informa o endereço da fábrica.'));
      created = { key, factory: receipt.contractAddress, block: receipt.blockNumber };
      setCandidate(created);
    }
    const checked = await checkReceiptFactory(client, created.factory, { source, verifier, imageId, enrolled, privatePolicy }, undefined, created.block);
    setCandidate({ ...created, ...checked });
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
    {factory === 'receipt' && addresses.TallyVerifier && tallyImageId && <ReceiptFactorySetup source={source} verifier={addresses.TallyVerifier} imageId={tallyImageId} enrolled />}
    {factory === 'whole' && <ReceiptFactorySetup source={source} verifier={hasVerifier ? addresses.TallyVerifier! : zeroAddress} imageId={hasVerifier ? tallyImageId : zeroHash} enrolled={false} />}
  </fieldset>;
}

export function readSpawnPolicy(data: FormData) {
  const bond = field(data, 'bondAsset');
  const factory = field(data, 'tallyFactory');
  if (factory === 'receipt' && !field(data, 'receiptFactory')) throw Error(t('Prepare the enrolled receipt factory before reviewing the democracy.', 'Prepare a fábrica para inscritos antes de revisar a democracia.'));
  if (factory === 'whole' && (!field(data, 'confirmedConservation') || !field(data, 'receiptFactory'))) throw Error(t('Confirm the token accounting and prepare its complete-electorate factory.', 'Confirme a contabilidade do token e prepare a fábrica de todo o eleitorado.'));
  if (factory === 'private' && !field(data, 'receiptFactory')) throw Error(t('Enter a coordinator and deploy the private factory before reviewing the democracy.', 'Informe o coordenador e implante a fábrica privada antes da revisão.'));
  const prepared = factory === 'receipt' || factory === 'whole' || factory === 'private';
  return {
    bondAsset: bond ? address(bond, t('ERC-20 bond asset', 'do ativo de garantia ERC-20')) : zeroAddress,
    proposalFactory: factory ? address(prepared ? field(data, 'receiptFactory') : factory === 'custom' ? field(data, 'customTallyFactory') : factory, t('proposal factory', 'da fábrica de propostas')) : zeroAddress
  };
}
