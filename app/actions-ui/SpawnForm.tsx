import { title as recordTitle, topicPath } from '../records.tsx';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CircleCheck, Landmark } from 'lucide-react';
import { t, votingWindow } from '../locale.ts';
import './creation.css';
import { isAddress, keccak256, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { delegation, factory, governance, tokenAbi, unsupportedRead } from './contracts.ts';
import { ERC20WeightSetup, type PreparedAdapter } from './ERC20WeightSetup.tsx';
import { mainnetWETH9CodeHash, readERC20Source } from './erc20Proof.ts';
import { useERC20Weight } from './useERC20Weight.ts';
import { checkClaimWindow } from './proofSnapshot.ts';
import { SpawnPolicyFields, parseDisputePolicy, readSpawnPolicy } from './SpawnPolicyFields.tsx';
import { readFactory, sameDispute, sameSettings } from './spawnFactory.ts';
import { address, field, MetadataFields, PeriodFields, publishOrImport, readPolicy, useAction, useVotingToken, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';

function TrustSelector({ role, topic, topics }: { role: 'approval' | 'veto'; topic: TopicItem; topics: TopicItem[] | readonly TopicItem[] }) {
  const { democracies } = useGovernance();
  const [mode, setMode] = useState('reuse');
  const [source, setSource] = useState(topic.democracy + '/' + topic.id + '/' + role);
  const options = topics.flatMap(item => {
    const community = democracies.find(d => d.address.toLowerCase() === item.democracy.toLowerCase());
    const label = `${community ? recordTitle(community) : item.democracy} / ${recordTitle(item)}`;
    const id = item.democracy + '/' + item.id + '/';
    return [
      { id: id + 'approval', value: item.approveDelegation, title: `${label} · ${t('approval', 'aprovação')}` },
      { id: id + 'veto', value: item.vetoDelegation, title: `${label} · veto` }
    ];
  });
  const selected = options.find(item => item.id === source)?.value ?? source;
  return <fieldset><legend>{role === 'approval' ? t('Approval delegation', 'Delegação de aprovação') : t('Veto delegation', 'Delegação de veto')}</legend>
    <label>{t('Trust relationship', 'Relação de confiança')}<select name={role + 'Mode'} value={mode} onChange={e => { setMode(e.target.value); if (source === 'fresh') setSource('custom'); }}>
      <option value="reuse">{t('Reuse the selected delegation', 'Reutilizar a delegação selecionada')}</option><option value="specialize">{t('Create a specialized delegation', 'Criar uma delegação especializada')}</option>
    </select></label>
    <input type="hidden" name={role + 'Source'} value={selected} />
    <label>{t('Delegation source', 'Origem da delegação')}<select value={source} onChange={e => setSource(e.target.value)}>
      {options.map(o => <option key={o.id} value={o.id}>{o.title} · {o.value.slice(0, 10)}</option>)}
      <option value="custom">{t('Enter contract address', 'Informar endereço do contrato')}</option>
      {mode === 'specialize' && <option value="fresh">{t('Start without a parent delegation', 'Começar sem delegação de origem')}</option>}
    </select></label>
    {source === 'custom' && <label>{t('Source contract address', 'Endereço do contrato de origem')}<input name={role + 'Custom'} required spellCheck={false} /></label>}
    {mode === 'specialize' && <label>{t('Default delegate (optional)', 'Representante padrão (opcional)')}<input name={role + 'Default'} spellCheck={false} placeholder={t('Inherit the parent’s default', 'Herdar o padrão de origem')} /></label>}
  </fieldset>;
}
function readTrust(data: FormData, role: string) {
  const source = field(data, role + 'Source');
  return {
    source: source === 'fresh' ? zeroAddress : address(source === 'custom' ? field(data, role + 'Custom') : source, t('delegation', 'do contrato de delegação')),
    specialize: field(data, role + 'Mode') === 'specialize',
    defaultDelegate: address(field(data, role + 'Default') || zeroAddress, t('default delegate', 'do representante padrão'), true)
  };
}
type Launch = { approval: ReturnType<typeof readTrust>; veto: ReturnType<typeof readTrust>; policy: ReturnType<typeof readPolicy>; token: Address;
  inherited: boolean; layout?: ReturnType<typeof useERC20Weight>;
  instance: ReturnType<typeof readSpawnPolicy>['instance']; title: string; description: string; cid: string };
const coverageAbi = parseAbi(['function parentToken() view returns(address)']);
const controllerAbi = parseAbi(['function controller() view returns (address)']);
async function readControllers(client: PublicClient, launch: Launch, blockNumber?: bigint) {
  const reused = [launch.approval, launch.veto].filter(role => !role.specialize).map(role => role.source);
  return new Map(await Promise.all([...new Set(reused)].map(async source => {
    const controller = await client.readContract({ address: source, abi: controllerAbi, functionName: 'controller', blockNumber }).catch(unsupportedRead);
    return [source, controller] as const;
  })));
}
type Review = Launch & { controllers: Awaited<ReturnType<typeof readControllers>>; ballot: Awaited<ReturnType<typeof readFactory>> };
function relationship(role: Launch['approval'], controllers: Review['controllers']) {
  if (!role.specialize) {
    const controller = controllers.get(role.source);
    const authority = !controller ? t('Controller unavailable.', 'Controlador indisponível.')
      : controller === zeroAddress ? t('No controller is set.', 'Nenhum controlador definido.')
      : t(`Current controller: ${controller}.`, `Controlador atual: ${controller}.`);
    return t(`Reuse ${role.source} directly.`, `Reutilizar ${role.source} diretamente.`) + ' ' + authority;
  }
  const source = role.source === zeroAddress ? t('Start a new trust network.', 'Criar uma nova rede de confiança.') : t(`Inherit from ${role.source}.`, `Herdar de ${role.source}.`);
  const fallback = role.defaultDelegate === zeroAddress ? '' : ' · ' + role.defaultDelegate;
  return source + ' ' + t('The new democracy controls the local default', 'A nova democracia controla o representante padrão local') + fallback + '.';
}
export function SpawnForm({ democracy, topic }: TopicProps) {
  const { account, addresses, chainId, client, storage, tallyImageId, privateAdmissionImageId, privateTallyImageId, privateBatchImageId, topics, transact } = useGovernance();
  const task = useAction({ focusError: true });
  const { token: parentToken, error: tokenError } = useVotingToken(democracy.address);
  const [assetMode, setAssetMode] = useState('parent');
  const [separateBond, setSeparateBond] = useState(false);
  const [customToken, setCustomToken] = useState('');
  const [erc20Adapter, setERC20Adapter] = useState<PreparedAdapter>();
  const weightSource = assetMode === 'erc20' ? erc20Adapter?.adapter : assetMode === 'native' ? addresses.NativeETHWeight : assetMode === 'parent' ? parentToken : customToken;
  const nativeETH = !!addresses.NativeETHWeight && weightSource?.toLowerCase() === addresses.NativeETHWeight.toLowerCase();
  const source = weightSource && isAddress(weightSource) && weightSource.toLowerCase() !== zeroAddress ? weightSource : undefined;
  const inheritedLayout = useERC20Weight(assetMode === 'erc20' ? undefined : source);
  const layout = assetMode === 'erc20' ? erc20Adapter?.layout : inheritedLayout;
  const allowComplete = assetMode === 'erc20' && !!erc20Adapter?.allowComplete;
  const [completeSource, setCompleteSource] = useState<Address>();
  useEffect(() => {
    let active = true;
    setCompleteSource(undefined);
    if (assetMode !== 'erc20' && source && (!layout || !('totalSupplySlot' in layout) || layout.totalSupplySlot !== undefined)) {
      const adapter = source;
      void (async () => {
        const at = await client.getBlockNumber({ cacheTime: 0 });
        // MiniMe clones expose their parent even when their parent is the zero address.
        if (!layout) await client.readContract({ address: adapter, abi: coverageAbi, functionName: 'parentToken', blockNumber: at });
        const [code] = await Promise.all([client.getCode({ address: layout?.asset ?? adapter, blockNumber: at }),
          client.readContract({ address: adapter, abi: tokenAbi, functionName: 'totalSupplyAt', args: [at], blockNumber: at })]);
        if (active && code && code !== '0x' && keccak256(code) !== mainnetWETH9CodeHash) setCompleteSource(adapter);
      })().catch(() => {});
    }
    return () => { active = false; };
  }, [assetMode, client, layout, source]);
  const allowPrivateComplete = assetMode === 'erc20' ? allowComplete : !!source && source === completeSource;
  const [prepared, setReview] = useState<Review | 'changed'>();
  const changed = t('The parent democracy’s voting asset changed. Review the settings again.', 'O ativo de voto da democracia de origem mudou. Revise as configurações novamente.');
  const review = prepared === 'changed' ? undefined : prepared;
  useEffect(() => {
    if (review?.inherited && review.token !== parentToken) setReview('changed');
  }, [review, parentToken]);
  const [created, setCreated] = useState<{ address: Address; block: bigint; transaction: Hex; launch: Review }>();
  const [step, setStep] = useState(0);
  const result = useRef<HTMLDivElement>(null);
  const sections = [t('Identity and asset', 'Identidade e ativo'), t('Governance', 'Governança'),
    t('Processing', 'Processamento dos votos'), t('Review and create', 'Revisar e criar')];
  useEffect(() => {
    if (review || created) {
      setStep(3);
      result.current?.focus();
    }
  }, [review, created]);
  async function checkParent(launch: Launch, blockNumber?: bigint) {
    if (!launch.inherited) return;
    const current = await client.readContract({ address: democracy.address, abi: governance, functionName: 'token', blockNumber });
    if (current !== launch.token) {
      setReview(undefined);
      throw Error(changed);
    }
  }
  async function prepare(data: FormData) {
    setReview(undefined); setCreated(undefined);
    if (assetMode === 'erc20' && !erc20Adapter) throw Error(t('Find or deploy the ERC-20 adapter before reviewing the democracy.', 'Localize ou implante o adaptador ERC-20 antes da revisão.'));
    const { instance, mode, model } = readSpawnPolicy(data, addresses);
    const launch: Launch = { inherited: assetMode === 'parent', approval: readTrust(data, 'approval'), veto: readTrust(data, 'veto'), policy: readPolicy(data),
      token: address(weightSource ?? '', t('voting weight source', 'da fonte de peso de voto')), instance, title: field(data, 'title'), description: field(data, 'description'), cid: field(data, 'cid') };
    const at = await client.getBlockNumber({ cacheTime: 0 });
    if (!nativeETH) launch.layout = layout ?? await readERC20Source(client, launch.token, at).catch(unsupportedRead);
    const ballot = await readFactory(client, instance.proposalFactory, at);
    const { packed } = ballot;
    if ((mode === 'enrolled' && (!packed?.enrolled || packed.verifier !== zeroAddress)) ||
        (mode === 'complete' && packed?.enrolled !== false)) {
      throw Error(t('The configured factory does not match the selected electorate. Choose another ballot processing option.', 'A fábrica configurada diverge do eleitorado selecionado. Escolha outra opção de processamento.'));
    }
    if (packed && packed.source !== launch.token && !(packed.enrolled && packed.source === zeroAddress)) {
      throw Error(t(`The tally factory covers voting source ${packed.source}. Choose a factory for the selected asset.`, `A fábrica de apuração cobre a fonte ${packed.source}. Escolha uma fábrica para o ativo selecionado.`));
    }
    if (model) {
      const selectedDispute = mode === 'optimistic' ? parseDisputePolicy(data) : undefined;
      const isPrivate = mode === 'private';
      const privatePolicy = isPrivate && privateAdmissionImageId ? { batchImageId: privateBatchImageId, admissionImageId: privateAdmissionImageId, coordinator: address(field(data, 'keyCoordinator'), t('coordinator', 'do coordenador')) } : undefined;
      if (isPrivate && (!privatePolicy || !addresses.TallyVerifier || !privateTallyImageId)) throw Error(t('Configure the private verifier and its programs in the network manifest.', 'Configure o verificador privado e os programas no manifesto da rede.'));
      const enrolled = mode === 'receipt' || (isPrivate && field(data, 'privateElectorate') === 'enrolled') || (mode === 'optimistic' && field(data, 'optimisticElectorate') === 'enrolled');
      if (!enrolled && !(isPrivate ? allowPrivateComplete : allowComplete) && !(selectedDispute && launch.token.toLowerCase() === addresses.MiniMeToken.toLowerCase())) {
        throw Error(t('Select a reviewed conserving voting source with snapshot supply.', 'Selecione uma fonte validada em que a soma dos saldos corresponda à oferta registrada.'));
      }
      const image = isPrivate ? privateTallyImageId : tallyImageId;
      const hasVerifier = addresses.TallyVerifier && image;
      if (enrolled && !hasVerifier) throw Error(t('The deployment manifest has no enrolled tally verifier or program.', 'Verificador ou programa de apuração de inscritos ausente no manifesto da rede.'));
      const settings = { source: launch.token, enrolled, verifier: hasVerifier ? addresses.TallyVerifier! : zeroAddress, imageId: hasVerifier ? image : zeroHash, privatePolicy };
      if (ballot.base !== model || !ballot.controller || !sameSettings(packed, settings) || !sameDispute(ballot.dispute, selectedDispute)) {
        throw Error(t('The prepared factory no longer matches the reviewed implementation and tally settings.', 'A fábrica preparada diverge da implementação e da apuração revisadas.'));
      }
    }
    await checkClaimWindow(client, launch.token, ballot, launch.policy.tabulationDelay, at);
    const trustReads = [...new Set([launch.approval.source, launch.veto.source])].filter(src => src !== zeroAddress).flatMap(src => [
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedTo', args: [account ?? zeroAddress], blockNumber: at }),
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedToAt', args: [account ?? zeroAddress, at], blockNumber: at })
    ]);
    const [controllers] = await Promise.all([readControllers(client, launch, at), ...trustReads, checkParent(launch, at),
      client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'balanceOfAt', args: [account ?? zeroAddress, at], blockNumber: at }),
      (launch.policy.quorum !== 2 || packed?.enrolled === false) && client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'totalSupplyAt', args: [at], blockNumber: at }),
      launch.policy.stake !== '0' && client.readContract({ address: launch.instance.bondAsset === zeroAddress ? launch.token : launch.instance.bondAsset, abi: tokenAbi, functionName: 'allowance', args: [account ?? zeroAddress, democracy.address], blockNumber: at })
    ]);
    setReview({ ...launch, controllers, ballot });
  }
  async function submit(r: Review) {
    await checkParent(r);
    const manifest = await publishOrImport(storage, { version: 1, kind: 'democracy', title: r.title, description: r.description, chainId,
      context: { parent: democracy.address, parentTopic: topic.id, token: r.token, approval: r.approval, veto: r.veto, policy: r.policy, ...r.instance } }, r.cid);
    const at = await client.getBlockNumber({ cacheTime: 0 });
    const [ballot, controllers] = await Promise.all([
      readFactory(client, r.ballot.address, at, r.ballot), readControllers(client, r, at), checkParent(r, at)
    ]);
    await checkClaimWindow(client, r.token, ballot, r.policy.tabulationDelay, at);
    for (const [source, controller] of r.controllers) {
      if (controllers.get(source) !== controller) throw Error(t('Delegation control changed. Review the updated launch before submitting.', 'O controle da delegação mudou. Revise a configuração antes do envio.'));
    }
    const p = r.policy;
    const args = [
      democracy.address, topic.id, r.token, r.approval, r.veto, BigInt(p.stake), p.quorum,
      [BigInt(p.startDelay), BigInt(p.votingDelay), BigInt(p.tabulationDelay)], manifest.digest, r.instance
    ];
    const receipt = await transact({ address: addresses.DemocracyFactory, abi: factory, functionName: 'spawnWithPolicy', args }, () => checkParent(r));
    const event = parseEventLogs({ abi: factory, logs: receipt.logs, eventName: 'DemocracySpawned' }).find(e => e.address.toLowerCase() === addresses.DemocracyFactory.toLowerCase());
    if (event) setCreated({ address: event.args.democracy, block: receipt.blockNumber, transaction: receipt.transactionHash, launch: r });
    setReview(undefined);
    return t('Sub-democracy created.', 'Subdemocracia criada.');
  }
  const summary = review ?? created?.launch;
  const summaryNative = summary && summary.token.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  const summaryLayout = summary?.layout;
  const packed = summary?.ballot.packed;
  const privacy = packed?.privatePolicy;
  const dispute = summary?.ballot.dispute;
  function goTo(index: number) {
    const target = document.getElementById('spawn-step-' + index);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'start' });
  }
  return <section className="action-panel creation-flow">
    <div className="creation-steps" role="group" aria-label={t('Launch steps', 'Etapas de criação')}>
      {sections.map((title, index) => <button key={index} type={index === 3 && !summary ? 'submit' : 'button'}
        form="spawn-form" disabled={task.busy} aria-current={index === step ? 'step' : undefined}
        onClick={() => goTo(index)}>
        <span>{created ? <CircleCheck size={16} /> : index + 1}</span>{title}
      </button>)}
    </div>
    <div className="creation-origin"><Landmark size={16}/><strong>{t('Origin', 'Origem')}</strong> {recordTitle(democracy)} · {recordTitle(topic)}</div>
    <form id="spawn-form" onChange={() => { setReview(undefined); setCreated(undefined); }}
      onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset className="creation-body" disabled={task.busy}>
        <div id="spawn-step-0" className="creation-columns" tabIndex={-1} onFocus={() => setStep(0)}>
          <div className="creation-card">
            <h3>{t('Sub-democracy identity', 'Identidade da subdemocracia')}</h3>
            <MetadataFields noun="Democracy" />
          </div>
          <div className="creation-card">
            <h3>{t('Voting weight', 'Peso de voto')}</h3>
            <label>{t('Voting asset', 'Ativo de voto')}<select value={assetMode} onChange={e => { setAssetMode(e.target.value); setERC20Adapter(undefined); }}>
              <option value="parent">{t('Use the parent democracy’s voting asset', 'Ativo da democracia de origem')}</option>
              {addresses.NativeETHWeight && <option value="native">{t('Native ETH', 'ETH nativo')}</option>}
              {addresses.ERC20StorageWeightFactory && <option value="erc20">{t('Regular ERC-20', 'Token ERC-20')}</option>}
              <option value="custom">{t('Use another snapshot contract', 'Usar outro contrato com histórico de saldos')}</option>
            </select></label>
            {assetMode === 'custom' && <label>{t('Snapshot voting token', 'Contrato com histórico de saldos')}<input value={customToken} onChange={e => setCustomToken(e.target.value)} required spellCheck={false} /></label>}
            {assetMode === 'erc20' && addresses.ERC20StorageWeightFactory && <ERC20WeightSetup factory={addresses.ERC20StorageWeightFactory} onSelect={adapter => { setERC20Adapter(adapter); setReview(undefined); setCreated(undefined); }} />}
            {nativeETH && <p>{t('Wallet ETH at each track’s closing block determines voting weight. Native ETH uses simple majority.', 'O saldo de ETH da carteira no bloco final de cada votação define o peso do voto. O ETH nativo usa maioria simples.')}</p>}
            {tokenError && <p role="alert">{tokenError}</p>}
          </div>
        </div>
        <div className="next-step"><button type="button" className="primary" onClick={() => goTo(1)}>
          {t('Continue to governance', 'Continuar para governança')}<ArrowRight size={16}/>
        </button></div>
        <div id="spawn-step-1" className="creation-body" tabIndex={-1} onFocus={() => setStep(1)}>
          <div className="creation-columns">
            <TrustSelector role="approval" topic={topic} topics={topics} />
            <TrustSelector role="veto" topic={topic} topics={topics} />
          </div>
          <div className="creation-card">
            <h3>{t('Bond, majority and deadlines', 'Garantia, maioria e prazos')}</h3>
            <PeriodFields topic={topic} nativeETH={nativeETH} proofWeight={assetMode === 'erc20' || !!layout} separateBond={separateBond} />
          </div>
        </div>
        <div className="next-step"><button type="button" className="primary" onClick={() => goTo(2)}>
          {t('Continue to ballot processing', 'Continuar para processamento dos votos')}<ArrowRight size={16}/>
        </button></div>
        <div id="spawn-step-2" tabIndex={-1} onFocus={() => setStep(2)}>
          <SpawnPolicyFields separateBond={separateBond} setSeparateBond={setSeparateBond} tallyFactory={addresses.PackedProposalFactory}
            enrolledFactory={addresses.EnrolledProposalFactory} source={source} allowComplete={allowComplete} allowPrivateComplete={allowPrivateComplete} />
        </div>
        <div className="creation-actions">
          <a href={topicPath(topic)}>{t('Cancel', 'Cancelar')}</a>
          <button className="primary" type="submit">{t('Review sub-democracy', 'Revisar subdemocracia')} <ArrowRight size={16}/></button>
        </div>
      </fieldset>
    </form>
    {prepared === 'changed' && <p role="alert" className="error">{changed}</p>}
    {summary && <div className="review creation-card" id="spawn-step-3" tabIndex={-1} ref={result} onFocus={() => setStep(3)}>
      <h3>{created ? t('Creation confirmed', 'Criação confirmada') : t('Launch review', 'Revisar subdemocracia')}</h3>
      {dispute && <p className="creation-warning"><strong>{t('An incorrect tally can authorize execution if nobody challenges it.', 'Uma apuração incorreta pode autorizar a execução se ninguém contestá-la.')}</strong>{' '}
        {t('Arrange independent monitoring for both approval and veto. Check that observers can fund each challenge and that a proof or recount can finish within the response window.',
          'Organize monitoramento independente da aprovação e do veto. Confirme que os observadores podem financiar cada contestação e que uma prova ou recontagem pode ser concluída no prazo de resposta.')}</p>}
      <dl>
        <dt>{t('Name', 'Nome')}</dt><dd>{summary.title}</dd>
        <dt>{t('Origin', 'Origem')}</dt><dd>{recordTitle(democracy)} · {recordTitle(topic)}</dd>
        <dt>{t('Majority', 'Maioria')}</dt><dd>{[t('Qualified', 'Qualificada'), t('Absolute', 'Absoluta'), t('Simple', 'Simples')][summary.policy.quorum]}</dd>
        <dt>{t('Periods in blocks', 'Prazos em blocos')}</dt>
        <dd>{t('Start delay', 'Atraso inicial')} {summary.policy.startDelay} · {t('Approval ends at', 'Fim da aprovação em')} +{summary.policy.votingDelay} · {t('Tabulation', 'Apuração')} {summary.policy.tabulationDelay}
          {summary.policy.tabulationDelay === '0' && t(' (the network applies a 1-block minimum)', ' (a rede aplica o mínimo de 1 bloco)')}</dd>
        <dt>{t('Voting windows', 'Janelas de votação')}</dt>
        <dd>{t('Approval', 'Aprovação')} {votingWindow(summary.policy.votingDelay)} · {t('Veto', 'Veto')} {votingWindow(summary.policy.startDelay)}.
          {' '}{t('Both include the block where approval ends and veto starts.', 'Ambas incluem o bloco em que termina a aprovação e começa o veto.')}</dd>
      <dt>{t('Voting asset', 'Ativo de voto')}</dt><dd>{summaryNative && t('Native ETH · ', 'ETH nativo · ')}{summary.token}</dd><dt>{t('Approval', 'Aprovação')}</dt><dd>{relationship(summary.approval, summary.controllers)}</dd><dt>{t('Veto', 'Veto')}</dt><dd>{relationship(summary.veto, summary.controllers)}</dd>
      {summaryLayout && <><dt>{t('Underlying ERC-20', 'Token ERC-20')}</dt><dd>{summaryLayout.asset}</dd></>}
      {summaryLayout && 'verifier' in summaryLayout && <><dt>{t('ERC-20 view verifier', 'Verificador de consulta ERC-20')}</dt><dd>{summaryLayout.verifier}</dd><dt>{t('ERC-20 view program', 'Programa de consulta ERC-20')}</dt><dd>{summaryLayout.imageId}</dd></>}
      {privacy && <><dt>{t('Ballot privacy', 'Privacidade dos votos')}</dt><dd>{t('Encrypted commands', 'Comandos criptografados')}</dd><dt>{t('Key coordinator', 'Coordenador de chaves')}</dt><dd>{privacy.coordinator}</dd>
        <dt>{t('Admission program', 'Programa de admissão')}</dt><dd>{privacy.admissionImageId}</dd>
        {privacy.batchImageId && <><dt>{t('Batch program', 'Programa de lotes')}</dt><dd>{privacy.batchImageId}</dd></>}</>}
      <dt>{t('Stake', 'Garantia')}</dt><dd>{summary.policy.stake} {t('base units', 'unidades mínimas')}{summary.instance.bondAsset !== zeroAddress && t(' of ', ' de ') + summary.instance.bondAsset}</dd>
      <dt>{t('Proposal factory', 'Fábrica de propostas')}</dt><dd>{summary.ballot.address}</dd>
      <dt>{t('Proposal implementation', 'Implementação das propostas')}</dt><dd>{summary.ballot.base}</dd>
      <dt>{t('Factory controller', 'Controlador da fábrica')}</dt><dd>{summary.ballot.controller ?? t('Controller unavailable.', 'Controlador indisponível.')}</dd>
      {packed ? <><dt>{t('Electorate', 'Eleitorado')}</dt><dd>{packed.enrolled ? t('Enrolled holders', 'Titulares inscritos') : t('All token holders at the closing block', 'Todos os titulares no bloco final')}</dd>
        {packed.verifier !== zeroAddress ? <><dt>{t('Tally verifier', 'Verificador da apuração')}</dt><dd>{packed.verifier}</dd><dt>{t('Tally program', 'Programa de apuração')}</dt><dd>{packed.imageId}</dd></> :
          <><dt>{t('Tally method', 'Método de apuração')}</dt><dd>{t('On-chain recount', 'Recontagem na rede')}</dd></>}</>
        : <><dt>{t('Tally method', 'Método de apuração')}</dt><dd>{t('Individual claims', 'Apuração individual')}</dd></>}
      {dispute && <>
        <dt>{t('Dispute collateral', 'Ativo de garantia da contestação')}</dt><dd>{dispute.collateral === zeroAddress ? t('Native currency', 'Moeda nativa') : dispute.collateral}</dd>
        <dt>{t('Assertion / challenge bonds (base units)', 'Garantias de declaração e contestação (unidades mínimas)')}</dt><dd>{String(dispute.assertionBond)} / {String(dispute.challengeBond)}</dd>
        <dt>{t('Challenge / response windows (blocks)', 'Prazos de contestação e resposta (blocos)')}</dt><dd>{String(dispute.reviewBlocks)} / {String(dispute.responseBlocks)}</dd>
        <dt>{t('Dispute treasury', 'Tesouraria de contestações')}</dt><dd>{dispute.treasury}</dd>
      </>}
      {created && <>
          <dt>{t('Contract', 'Contrato')}</dt><dd>{created.address}</dd>
          <dt>{t('Confirmed at block', 'Bloco de confirmação')}</dt><dd>{String(created.block)}</dd>
          <dt>{t('Transaction', 'Transação')}</dt><dd>{created.transaction}</dd>
        </>}
      </dl>
      {review && <><WalletPrompt /><button type="button" className="primary" disabled={task.busy || !account} onClick={() => void task.run(() => submit(review))}>{t('Create sub-democracy', 'Criar subdemocracia')}</button></>}
      {created && <a className="button primary" href={'#/democracy/' + created.address}>{t('Open sub-democracy', 'Abrir subdemocracia')}</a>}
    </div>}
    {task.notice}
  </section>;
}
