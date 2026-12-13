import { title as recordTitle, topicPath } from '../records.tsx';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CircleCheck } from 'lucide-react';
import { t } from '../locale.ts';
import './creation.css';
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeAbiParameters, encodeFunctionData, encodePacked, keccak256, parseAbiParameters, parseEventLogs, sha256, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { encodeManifest, digestForCid } from '../../storage/manifest.ts';
import type { Manifest } from '../../storage/manifest.ts';
import { useGovernance } from '../governance.tsx';
import { address, field, hex, MetadataFields, PeriodFields, publishOrImport, readPolicy, uint, useAction, useVotingToken, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';
import { governance, tokenAbi } from './contracts.ts';
import { creationKeys, ImportedKeyRequest, PrivateCreationKeys, privatePolicy, reservedKeys, type PrivateCreation } from './PrivateCreationKeys.tsx';
import { privateAbi } from './privateInbox.ts';
import { simulateAction } from './actionSimulation.ts';
import { useERC20Weight } from './useERC20Weight.ts';
import { checkClaimWindow } from './proofSnapshot.ts';

type Review = { manifest: Manifest; cid: string; topicManifest?: Manifest; topicCid: string; bond: Address; guarded: boolean;
  privateKeys?: PrivateCreation; destination: Address; data: Hex; start?: bigint; needsAllowance: boolean; allowance: bigint; account?: Address };

async function readBond(client: PublicClient, democracy: Address, blockNumber?: bigint) {
  const contract = { abi: governance, address: democracy, blockNumber };
  try {
    return { bond: await client.readContract({ ...contract, functionName: 'bondAsset' }), guarded: true };
  } catch (e) {
    const missing = e instanceof BaseError && e.walk(cause => cause instanceof ContractFunctionZeroDataError
      || cause instanceof ContractFunctionRevertedError && (!cause.raw || cause.raw === '0x'));
    if (!missing) throw e;
    return { bond: await client.readContract({ ...contract, functionName: 'token' }), guarded: false };
  }
}

export function ProposalForm({ democracy, topic }: TopicProps) {
  const { account, addresses, client, chainId, currentBlockHash, storage, topics, transact } = useGovernance();
  const { token: votingToken } = useVotingToken(democracy.address);
  const nativeETH = !!votingToken && votingToken.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  const erc20Layout = useERC20Weight(votingToken);
  const [bondConfig, setBondConfig] = useState<Awaited<ReturnType<typeof readBond>>>();
  useEffect(() => { setBondConfig(undefined); }, [client, democracy.address]);
  useEffect(() => {
    let active = true;
    void readBond(client, democracy.address).then(result => { if (active) setBondConfig(result); }, () => {});
    return () => { active = false; };
  }, [client, democracy.address, currentBlockHash]);
  const [privateFactory, setPrivateFactory] = useState<Awaited<ReturnType<typeof privatePolicy>>>();
  useEffect(() => {
    let active = true;
    void privatePolicy(client, topic.proposalFactory).then(policy => { if (active) setPrivateFactory(policy); }, () => { if (active) setPrivateFactory(undefined); });
    return () => { active = false; };
  }, [client, topic.proposalFactory, currentBlockHash]);
  const [mode, setMode] = useState('topic');
  const [review, setReview] = useState<Review>();
  const [created, setCreated] = useState<{ address: Address; block: bigint; transaction: Hex; review: Review }>();
  const actionChoice = useRef<HTMLSelectElement>(null);
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (review || created) result.current?.focus();
  }, [review, created]);
  const task = useAction({ focusError: true });
  const children = topics.filter(t => t.democracy.toLowerCase() === democracy.address.toLowerCase());
  async function checkedStart(start?: bigint) {
    const earliest = await client.getBlockNumber({ cacheTime: 0 }) + topic.startDelay + 1n;
    if (start !== undefined && start < earliest) throw Error(t('Choose a later voting start block.', 'Escolha um bloco inicial de votação posterior.'));
    return start ?? earliest + 3n;
  }
  async function prepare(form: FormData) {
    setReview(undefined); setCreated(undefined);
    let destination = democracy.address;
    let data: Hex;
    let topicManifest: Manifest | undefined;
    const topicCid = field(form, 'topicCid');
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    if (mode === 'advanced') {
      destination = address(field(form, 'destination'), t('destination', 'de destino'));
      data = hex(field(form, 'calldata'), t('calldata', 'os dados da chamada'));
    } else if (mode === 'bond') {
      data = encodeFunctionData({ abi: governance, functionName: 'setBondAsset', args: [address(field(form, 'bondAsset') || zeroAddress, t('bond asset', 'do ativo de garantia'), true)] });
    } else if (mode === 'allowance') {
      data = encodeFunctionData({ abi: governance, functionName: 'changeTopicAllowance', args: [
        hex(field(form, 'targetTopic'), t('topic', 'o tópico'), 32), [address(field(form, 'destination'), t('permission destination', 'de destino da permissão'), true)],
        [hex(field(form, 'selector'), t('selector', 'o seletor de função'), 4)], [field(form, 'allowed') === 'true']
      ] });
    } else {
      const label = field(form, 'topicTitle');
      const parent = hex(field(form, 'parent'), t('parent topic', 'o tópico de origem'), 32);
      const id = keccak256(encodePacked(['bytes32','string'], [parent, label]));
      const policy = readPolicy(form);
      const proposalFactory = address(field(form, 'proposalFactory') || topic.proposalFactory, t('proposal factory', 'da fábrica de propostas'));
      const source = await client.readContract({ address: democracy.address, abi: governance, functionName: 'token', blockNumber });
      await checkClaimWindow(client, source, proposalFactory, policy.tabulationDelay, blockNumber);
      const dests: Address[] = [], sigs: Hex[] = [];
      if (field(form, 'destination') || field(form, 'selector')) {
        dests.push(address(field(form, 'destination'), t('permission destination', 'de destino da permissão'), true));
        sigs.push(hex(field(form, 'selector'), t('selector', 'o seletor de função'), 4));
      }
      topicManifest = { version: 1, kind: 'topic', chainId, title: label, description: field(form, 'topicDescription'),
        context: { democracy: democracy.address, topic: id, parent, proposalFactory, policy, destinations: dests, selectors: sigs } };
      const digest = topicCid ? digestForCid(topicCid) : sha256(encodeManifest(topicManifest));
      data = encodeFunctionData({ abi: governance, functionName: 'addTopicWithManifest', args: [
        id, proposalFactory, parent, BigInt(policy.stake), policy.quorum,
        [BigInt(policy.startDelay), BigInt(policy.votingDelay), BigInt(policy.tabulationDelay)], dests, sigs, digest
      ] });
    }
    const [allowed, { bond, guarded }, policy] = await Promise.all([
      client.readContract({ abi: governance, address: democracy.address, functionName: 'isTopicAllowed', args: [topic.id, destination, data], blockNumber }),
      readBond(client, democracy.address, blockNumber), privatePolicy(client, topic.proposalFactory, blockNumber)
    ]);
    if (!allowed) throw Error(t('This topic does not have permission to call that destination and selector.', 'O tópico não tem permissão para chamar esse destino e seletor.'));
    await simulateAction(client, { democracy: democracy.address, destination, data, bond, blockNumber });
    const allowance = topic.stake && account ? await client.readContract({ abi: tokenAbi, address: bond, functionName: 'allowance', args: [account, democracy.address], blockNumber }) : 0n;
    const fixedStart = field(form, 'start');
    const start = fixedStart ? uint(fixedStart, t('voting start', 'o bloco inicial da votação'), 1n) : policy ? blockNumber + topic.startDelay + 16n : undefined;
    if (start !== undefined) await checkedStart(start);
    if (policy && !account) throw Error(t('Connect the proposer wallet to prepare a private key request.', 'Conecte a carteira do proponente para solicitar chaves para a votação privada.'));
    const privateKeys = policy ? await creationKeys(client, chainId, topic, policy, account!, destination, data, start!) : undefined;
    setReview({ manifest: { version: 1, kind: 'proposal', chainId, title: field(form, 'title'), description: field(form, 'description'),
      context: { democracy: democracy.address }, action: { topic: topic.id, destination, data } },
      privateKeys, cid: field(form, 'cid'), topicManifest, topicCid, bond, guarded, destination, data, start, needsAllowance: allowance < topic.stake, allowance, account });
  }
  async function approveStake(r: Review) {
    if (!account || r.account !== account) throw Error(t('Review again with the connected wallet.', 'Revise novamente com a carteira conectada.'));
    const desired = r.allowance > 0n ? 0n : topic.stake;
    if ((await readBond(client, democracy.address)).bond !== r.bond) throw Error(t('The proposal bond asset changed. Review the proposal again.', 'O ativo de garantia mudou. Revise a proposta novamente.'));
    await transact({ address: r.bond, abi: tokenAbi, functionName: 'approve', args: [democracy.address, desired], optionalApprovalReturn: true });
    const allowance = await client.readContract({ address: r.bond, abi: tokenAbi, functionName: 'allowance', args: [account, democracy.address] });
    if (allowance !== desired) throw Error(t('The bond token did not set the requested allowance. Review the proposal again.', 'A autorização de garantia não corresponde ao solicitado. Revise a proposta novamente.'));
    setReview({ ...r, allowance, needsAllowance: allowance < topic.stake });
    return desired ? t('Stake allowance confirmed.', 'Garantia autorizada.') : t('Previous allowance cleared.', 'Autorização anterior zerada.');
  }
  async function submit(r: Review, reviewedKeys?: readonly [Hex, Hex]) {
    const policy = await privatePolicy(client, topic.proposalFactory);
    if (policy?.base !== r.privateKeys?.policy.base || policy?.registry !== r.privateKeys?.policy.registry) throw Error(t('The proposal factory changed. Review the proposal again.', 'A fábrica de propostas mudou. Revise a proposta novamente.'));
    const pair = r.privateKeys ? await reservedKeys(client, r.privateKeys) : undefined;
    if (pair && (!reviewedKeys || pair[0] !== reviewedKeys[0] || pair[1] !== reviewedKeys[1])) throw Error(t('The reserved keys changed. Review this proposal again.', 'As chaves reservadas mudaram. Revise a proposta novamente.'));
    if (r.topicManifest) await publishOrImport(storage, r.topicManifest, r.topicCid);
    const ref = await publishOrImport(storage, r.manifest, r.cid);
    const start = await checkedStart(r.start);
    const call = { address: democracy.address, abi: governance, blockTag: 'pending' as const };
    const args = [topic.id, r.destination, r.data, start, ref.digest] as const;
    const pairDigest = r.privateKeys && reviewedKeys && keccak256(encodeAbiParameters(parseAbiParameters('bytes32,bytes32,bytes32'),
      [r.privateKeys.request.scope, ...reviewedKeys]));
    const receipt = r.privateKeys && pairDigest ? await transact({ ...call, functionName: 'newPrivateProposalWithBond', args: [
      ...args, r.bond, keccak256(encodeAbiParameters(parseAbiParameters('address,address,bytes32'), [topic.proposalFactory, r.privateKeys.policy.base, pairDigest]))
    ] }) : r.guarded && topic.stake > 0n
      ? await transact({ ...call, functionName: 'newProposalWithBond', args: [...args, r.bond] })
      : await transact({ ...call, functionName: 'newProposalWithManifest', args });
    const event = parseEventLogs({ abi: governance, logs: receipt.logs, eventName: 'ProposalCreated' }).find(e => e.address.toLowerCase() === democracy.address.toLowerCase());
    if (pair) {
      if (!event) throw Error(t('Could not identify both created private tracks in the receipt.', 'Não foi possível identificar as duas votações privadas no recibo.'));
      const actual = await Promise.all([event.args.approval, event.args.veto].map(track => client.readContract({
        address: track, abi: privateAbi, functionName: 'encryptionKey', blockNumber: receipt.blockNumber
      })));
      if (actual[0] !== pair[0] || actual[1] !== pair[1]) throw Error(t('The created tracks differ from the reviewed key reservation.', 'As votações criadas divergem da reserva de chaves revisada.'));
    }
    if (event) setCreated({ address: event.args.approval, block: receipt.blockNumber, transaction: receipt.transactionHash, review: { ...r, start } });
    setReview(undefined);
    return t('Proposal created.', 'Proposta criada.');
  }
  function submission(r: Review, keys?: readonly [Hex, Hex]) {
    return r.needsAllowance ? <button type="button" className="primary" disabled={task.busy || !account || account !== r.account} onClick={() => void task.run(() => approveStake(r))}>{r.allowance ? t('Clear previous stake allowance', 'Zerar autorização anterior') : t('Approve stake allowance', 'Autorizar garantia')}</button> :
      <button type="button" className="primary" disabled={task.busy || !account || account !== r.account} onClick={() => void task.run(() => submit(r, keys))}>{t('Submit proposal', 'Enviar proposta')}</button>;
  }
  const actions = [
    { id: 'topic', label: t('Add topic', 'Adicionar tópico'), heading: t('New topic settings', 'Parâmetros do novo tópico') },
    { id: 'allowance', label: t('Change topic permission', 'Alterar permissão'), heading: t('Permission settings', 'Parâmetros da permissão'), disabled: !children.some(t => t.id !== zeroHash) },
    ...(bondConfig?.guarded ? [{ id: 'bond', label: t('Change proposal bond asset', 'Alterar garantia'), heading: t('New bond asset', 'Novo ativo de garantia') }] : []),
    { id: 'advanced', label: t('Advanced calldata', 'Chamada avançada'), heading: t('Advanced call settings', 'Parâmetros da chamada avançada') }
  ];
  function chooseAction(action: string) {
    setReview(undefined); setCreated(undefined); setMode(action);
    actionChoice.current?.focus();
  }
  const summary = review ?? created?.review;
  return <section className="action-panel creation-flow">
    {privateFactory && <ImportedKeyRequest key={privateFactory.registry + topic.id} topic={topic} policy={privateFactory} />}
    <form id="proposal-form" onChange={() => { setReview(undefined); setCreated(undefined); }}
      onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset className="creation-body" disabled={task.busy}>
        <div className="creation-switch" role="group" aria-label={t('Proposal action', 'Ação da proposta')}>
          {actions.map(action => mode === action.id
            ? <select key="current" ref={actionChoice} aria-label={t('Action', 'Ação')} value={mode} onChange={e => chooseAction(e.target.value)}>
                {actions.map(option => <option key={option.id} value={option.id} disabled={option.disabled}>{option.label}</option>)}
              </select>
            : <button key={action.id} type="button" disabled={action.disabled} onClick={() => chooseAction(action.id)}>{action.label}</button>)}
        </div>
        <div className="creation-columns">
          <div className="creation-card">
            <h3>{t('Proposal details', 'Dados gerais da proposta')}</h3>
            <MetadataFields noun="Proposal" />
            <label>{t('Voting start block (optional)', 'Bloco inicial da votação (opcional)')}<input name="start" placeholder={t('Schedule automatically', 'Agendar automaticamente')} inputMode="numeric" /></label>
            {privateFactory && <small>{t('Private proposals reserve two keys against a fixed start block. Choose a later block if the coordinator needs time to respond.', 'Propostas privadas reservam duas chaves para um bloco inicial fixo. Escolha um bloco mais distante se o coordenador precisar de tempo.')}</small>}
            <div className="creation-origin">{recordTitle(democracy)} · {recordTitle(topic)}</div>
          </div>
          <div className="creation-card" key={mode}>
            <h3>{actions.find(action => action.id === mode)?.heading}</h3>
            {mode === 'topic' && <>
              <label>{t('New topic name', 'Nome do novo tópico')}<input name="topicTitle" required maxLength={160} /></label>
              <label>{t('Topic description', 'Descrição do tópico')}<textarea name="topicDescription" rows={2} /></label>
              <label>{t('Parent topic', 'Tópico de origem')}<select name="parent" defaultValue={topic.id}>{children.map(t => <option key={t.id} value={t.id}>{recordTitle(t)}</option>)}</select></label>
              <PeriodFields topic={topic} nativeETH={nativeETH} proofWeight={!!erc20Layout} separateBond={!!bondConfig && bondConfig.bond !== votingToken} />
              <details><summary>{t('Initial permission and pinned topic manifest', 'Permissão inicial e manifesto fixado do tópico')}</summary><PermissionFields />
                <label>{t('Proposal factory address', 'Endereço da fábrica de propostas')}<input name="proposalFactory" defaultValue={topic.proposalFactory} required spellCheck={false} /></label>
                <label>{t('Pinned topic CID', 'CID do tópico já publicado')}<input name="topicCid" spellCheck={false} /></label>
              </details>
            </>}
            {mode === 'bond' && <label>{t('New ERC-20 proposal bond address', 'Endereço do novo token ERC-20 de garantia')}<input name="bondAsset" spellCheck={false} placeholder={t('Leave empty to use the voting asset', 'Deixe em branco para usar o ativo de voto')} /></label>}
            {mode === 'allowance' && <>
              <label>{t('Target topic', 'Tópico de destino')}<select name="targetTopic" required>{children.filter(t => t.id !== zeroHash).map(t => <option key={t.id} value={t.id}>{recordTitle(t)}</option>)}</select></label>
              <PermissionFields required /><label>{t('Permission', 'Permissão')}<select aria-label={t('Permission', 'Permissão')} name="allowed"><option value="true">{t('Allow', 'Permitir')}</option><option value="false">{t('Revoke', 'Revogar')}</option></select></label>
            </>}
            {mode === 'advanced' && <><label>{t('Destination contract', 'Contrato de destino')}<input name="destination" required spellCheck={false} /></label>
              <label>{t('Calldata', 'Dados da chamada (calldata)')}<textarea name="calldata" required placeholder="0x…" spellCheck={false} /></label></>}
            {mode === 'topic' && <small>{t('This topic is only created if the proposal passes and executes.', 'O tópico só será criado se a proposta for aprovada e executada.')}</small>}
            {mode === 'advanced' && <small>{t('Review checks permission and simulates this call from the democracy address.', 'A revisão verifica a permissão e simula a chamada a partir do endereço da democracia.')}</small>}
          </div>
        </div>
        <div className="creation-actions">
          <a href={topicPath(topic)}>{t('Cancel', 'Cancelar')}</a>
          <button className="primary" type="submit">{t('Review proposal', 'Revisar proposta')} <ArrowRight size={16}/></button>
        </div>
      </fieldset>
    </form>
    {summary && <div className="creation-columns creation-summary" tabIndex={-1} ref={result}>
      <div className="review creation-card">
        <h3>{t('Proposal review', 'Revisar proposta')}</h3>
        <dl>
          <dt>{t('Proposal', 'Proposta')}</dt><dd>{summary.manifest.title}</dd>
          <dt>{t('Community and topic', 'Comunidade e tópico')}</dt><dd>{recordTitle(democracy)} · {recordTitle(topic)}</dd>
          <dt>{t('Destination', 'Destino')}</dt><dd>{summary.destination}</dd>
          <dt>{t('Function selector', 'Seletor de função')}</dt><dd>{summary.data.length >= 10 ? summary.data.slice(0, 10) : t('No selector', 'Sem seletor')}</dd>
          <dt>{t('Permission', 'Permissão')}</dt><dd>{t('Allowed by', 'Permitida por')} {recordTitle(topic)}</dd>
          <dt>{t('Stake', 'Garantia')}</dt><dd>{String(topic.stake)} {t('base units of', 'unidades mínimas de')} {summary.bond}</dd>
          <dt>{t('Voting starts', 'Início da votação')}</dt><dd>{summary.start?.toString() ?? t(`Current block + ${topic.startDelay + 4n} at submission`, `Bloco atual + ${topic.startDelay + 4n} no envio`)}</dd>
        </dl>
        <p className="creation-success"><CircleCheck size={16}/><strong>{t('Action simulation', 'Simulação da ação')}</strong>
          <span>{t('Successful from the democracy address', 'Bem-sucedida a partir do endereço da democracia')}</span>
        </p>
        <details><summary>{t('Exact calldata', 'Dados exatos da chamada')}</summary><code>{summary.data}</code></details>
      </div>
      {review && <div className="creation-card">
        <h3>{t('Authorization and submission', 'Autorização e envio')}</h3>
        <WalletPrompt />
        {account && account !== review.account && <>
          <p className="creation-warning" role="alert">{t('Review again with the connected account.', 'Revise novamente com a conta conectada.')}</p>
          <dl>
            {review.account && <><dt>{t('Previous account', 'Conta anterior')}</dt><dd>{review.account}</dd></>}
            <dt>{t('Current account', 'Conta atual')}</dt><dd>{account}</dd>
          </dl>
          <button type="submit" form="proposal-form" disabled={task.busy}>{t('Repeat simulation', 'Repetir simulação')}</button>
        </>}
        {review.needsAllowance && <p className="creation-warning">
          {t('Authorized stake', 'Garantia autorizada')} · {String(review.allowance)} / {String(topic.stake)} {t('base units', 'unidades mínimas')}.
          {' '}{review.allowance > 0n ? t('Clear the previous allowance before approving the full stake.', 'Zere a autorização anterior antes de autorizar o valor integral.') :
            t('Approve the full stake to enable submission.', 'Autorize a garantia integral para liberar o envio.')}
        </p>}
        {review.privateKeys ? <PrivateCreationKeys key={review.privateKeys.request.scope} plan={review.privateKeys} topic={topic}>{keys => submission(review, keys)}</PrivateCreationKeys> : submission(review)}
      </div>}
      {created && <div className="creation-card">
        <h3>{t('Confirmed on the network', 'Confirmação na rede')}</h3>
        <dl>
          <dt>{t('Transaction', 'Transação')}</dt><dd>{created.transaction}</dd>
          <dt>{t('Block', 'Bloco')}</dt><dd>{String(created.block)}</dd>
          <dt>{t('Proposer', 'Proponente')}</dt><dd>{summary.account}</dd>
        </dl>
        {summary.topicManifest && <p>{t('The topic still depends on approval, no veto and successful execution.', 'A criação do tópico ainda depende da aprovação, da ausência de veto e da execução.')}</p>}
        <a className="button primary" href={'#/democracy/' + democracy.address + '/proposal/' + created.address}>{t('Open proposal', 'Abrir proposta')}</a>
      </div>}
    </div>}
    {task.notice}
  </section>;
}

function PermissionFields({ required = false }: { required?: boolean }) {
  return <><label>{t('Permission destination', 'Destino da permissão')}<input name="destination" required={required} spellCheck={false} /></label>
    <label>{t('Allowed function selector', 'Seletor de função permitido')}<input name="selector" required={required} spellCheck={false} placeholder="0x12345678" /></label>
    <small>{t('The zero address applies to all destinations. A zero selector allows every function.', 'O endereço zero inclui todos os destinos. Um seletor zero permite todas as funções.')}</small></>;
}
