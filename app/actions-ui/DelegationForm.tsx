import { Representative, title as recordTitle } from '../records.tsx';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CircleCheck, Info, Plus, Search, UserRound, UsersRound } from 'lucide-react';
import { isAddress, parseEventLogs, zeroAddress, type Address, type Hash } from 'viem';
import { useGovernance } from '../governance.tsx';
import { t } from '../locale.ts';
import { same, shorten, type TopicItem } from '../model.ts';
import { delegation } from './contracts.ts';
import { address, field, uint, useAction, WalletPrompt, type TopicProps } from './common.tsx';
import { delegationLimit, traceDelegation, type DelegationPath } from './delegationPath.ts';
import { useDelegations } from './useDelegations.ts';
import './delegation.css';

type Role = 'approval' | 'veto' | 'custom';
type Mode = 'delegate' | 'reset' | 'self';

function focusButton(button: HTMLButtonElement | null) {
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: 'center' });
}

function validAddress(value: string) {
  return isAddress(value) && value !== zeroAddress;
}

function CurrentChoices({ topic }: { topic: TopicItem }) {
  const { account, currentBlock } = useGovernance();
  const { choices } = useDelegations([topic]);
  if (!account) return null;
  function display(contract: Address) {
    if (!choices.has(contract)) return '…';
    return <Representative address={choices.get(contract)} owner={account}/>;
  }
  return <div className="delegation-current">
    <h3>{t('Current choices at block', 'Escolhas no bloco')} #{String(currentBlock)}</h3>
    <dl><dt>{t('Approval', 'Aprovação')}</dt><dd>{display(topic.approveDelegation)}</dd>
      <dt>Veto</dt><dd>{display(topic.vetoDelegation)}</dd></dl>
  </div>;
}

function ChainResult({ path }: { path: DelegationPath & { block: bigint } }) {
  const { end, hops, block } = path;
  const endings = {
    self: t('Self-delegation ends this chain.', 'A delegação termina na própria conta do último participante.'),
    unset: t('No default delegate.', 'Não há representante padrão.'),
    cycle: t('This delegation chain contains a cycle. A participant must change their choice to break it.',
      'Ciclo detectado. Um participante precisa alterar sua escolha para encerrar o ciclo.'),
    limit: t(`Reached the display limit of ${delegationLimit} steps. The last address may delegate further.`,
      `Limite de ${delegationLimit} passos atingido. O último endereço ainda pode delegar a outra conta.`),
  };
  return <div className="delegation-result" data-end={end}>
    <h3>{t('Chain at block', 'Percurso no bloco')} {String(block)}</h3>
    <ol>{hops.map((hop, index) => <li key={index}>
      {index > 0 && <ArrowRight size={17} aria-hidden="true"/>}
      <div>
        <small><UserRound size={14} aria-hidden="true"/>{index} · {index === 0 ? t('Holder', 'Titular') :
          index === hops.length - 1 && end === 'cycle' ? t('Repeated address', 'Endereço repetido') :
          hop === zeroAddress ? t('Default', 'Padrão') : t('Delegate', 'Representante')}</small>
        <code>{hop}</code>
      </div>
    </li>)}</ol>
    <p role="status">{endings[end]}</p>
  </div>;
}

function Standalone({ onClose, onCreated }: {
  onClose: () => void; onCreated: (instance: Address, block: bigint, hash: Hash, owner: Address) => void;
}) {
  const { account, addresses, client, transact } = useGovernance();
  const [parent, setParent] = useState('');
  const [controller, setController] = useState('');
  const [fallback, setFallback] = useState('');
  const task = useAction();
  async function create() {
    if (!account) throw Error(t('Connect a wallet to create a delegation.', 'Conecte uma carteira para criar uma delegação.'));
    const source = address(parent.trim() || zeroAddress, t('parent', 'do contrato pai'), true);
    const owner = address(controller.trim() || account, t('controller', 'do controlador'));
    const delegate = address(fallback.trim() || zeroAddress, t('default delegate', 'do representante padrão'), true);
    if (source !== zeroAddress) {
      const snapshot = await client.getBlockNumber();
      await client.readContract({ address: source, abi: delegation, functionName: 'delegatedToAt', args: [account, snapshot] });
    }
    const receipt = await transact({ address: addresses.DelegationFactory, abi: delegation, functionName: 'createDelegation', args: [source, owner, delegate] });
    const logs = parseEventLogs({ abi: delegation, logs: receipt.logs, eventName: 'InstanceCreated' });
    const instance = logs.find(e => same(e.address, addresses.DelegationFactory))?.args.instance;
    if (!instance) throw Error(t('Transaction confirmed, but no contract address was returned. Check the receipt before retrying.',
      'Transação confirmada sem endereço do contrato. Confira o comprovante antes de tentar novamente.') + ' ' + receipt.transactionHash);
    onCreated(instance, receipt.blockNumber, receipt.transactionHash, account);
  }
  return <>
    <button type="button" ref={focusButton} onClick={onClose} disabled={task.busy}><ArrowLeft size={15}/>{t('Back to choices', 'Voltar às escolhas')}</button>
    <h2>{t('Create a standalone delegation', 'Criar delegação independente')}</h2>
    <form className="delegation-columns" onSubmit={e => { e.preventDefault(); void task.run(create); }}>
      <fieldset className="panel" disabled={task.busy}>
        <label>{t('Parent delegation (optional)', 'Contrato pai (opcional)')}
          <input value={parent} onChange={e => setParent(e.target.value)} spellCheck={false} placeholder="0x…"/></label>
        <small>{t('Inherit unset choices from this contract. Leave blank for no parent.', 'Herde as escolhas deste contrato. Deixe em branco para começar sem pai.')}</small>
        <label>{t('Controller', 'Controlador')}
          <input value={controller} onChange={e => setController(e.target.value)} placeholder={account || t('Connected wallet', 'Carteira conectada')} spellCheck={false}/></label>
        <small>{t('This account can change the default delegate.', 'Esta conta pode alterar o representante padrão.')}</small>
        <label>{t('Default delegate (optional)', 'Representante padrão (opcional)')}
          <input value={fallback} onChange={e => setFallback(e.target.value)} spellCheck={false} placeholder="0x…"/></label>
      </fieldset>
      <div className="panel delegation-review">
        <h2>{t('Creation summary', 'Resumo da criação')}</h2>
        <p>{t('Review the controller and inheritance before signing.', 'Revise o controlador e as regras de herança antes de assinar.')}</p>
        <dl>
          <dt>{t('Parent', 'Contrato pai')}</dt><dd>{parent.trim() || t('None', 'Nenhum')}</dd>
          <dt>{t('Controller', 'Controlador')}</dt><dd>{controller.trim() || account || '—'}</dd>
          <dt>{t('Default delegate', 'Representante padrão')}</dt><dd>{fallback.trim() || t('None specified', 'Não definido')}</dd>
          <dt>{t('Network', 'Rede')}</dt><dd>{client.chain?.name}</dd>
        </dl>
        <WalletPrompt/>
        <button type="submit" className="primary" disabled={!account || task.busy}>
          {task.busy ? t('Creating…', 'Criando…') : t('Create delegation', 'Assinar e criar delegação')}</button>
        {task.notice}
      </div>
    </form>
  </>;
}

export function DelegationForm({ democracy, topic }: TopicProps) {
  const { account, client, transact } = useGovernance();
  const [role, setRole] = useState<Role>('approval');
  const [custom, setCustom] = useState('');
  const [mode, setMode] = useState<Mode>('delegate');
  const [delegate, setDelegate] = useState('');
  const [path, setPath] = useState<DelegationPath & { block: bigint }>();
  const [creating, setCreating] = useState(false);
  const [confirmation, setConfirmation] = useState<{ block: bigint; hash: Hash; message: string; owner: Address }>();
  const [operation, setOperation] = useState<'trace' | 'update'>();
  const holder = useRef<HTMLInputElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (creating || !restoreFocus.current) return;
    restoreFocus.current = false;
    focusButton(launcher.current);
  }, [creating]);
  const task = useAction();
  const selected = role === 'approval' ? topic.approveDelegation : role === 'veto' ? topic.vetoDelegation : custom.trim();
  const validContract = validAddress(selected);
  const validDelegate = validAddress(delegate.trim());
  const invalidAddress = t('Enter a valid nonzero address.', 'Informe um endereço válido diferente de zero.');
  const scopes = {
    approval: t('Approval', 'Aprovação'), veto: 'Veto', custom: t('Custom contract', 'Personalizado'),
  };
  const settings = {
    delegate: t('Delegate to an address', 'Delegar a um endereço'),
    reset: t('Inherit from parent', 'Herdar do pai'),
    self: t('End delegation at my address', 'Encerrar em mim'),
  };
  const defaults = {
    delegate: t('Choose a representative for this vote type.', 'Escolha um representante para este tipo de votação.'),
    reset: t('Clear your local choice. Inherit the parent’s choice where available.', 'Remova a escolha local para herdar a do contrato pai, se houver.'),
    self: t('End the chain at your account and vote directly.', 'Encerre o percurso na sua conta e vote diretamente.'),
  };
  function clearResult() {
    setPath(undefined);
    setOperation(undefined);
    setConfirmation(undefined);
  }
  function customField(id: string, label: string) {
    if (role !== 'custom') return null;
    const invalid = !!custom && !validContract;
    return <label>
      <span id={id + '-label'}>{label}</span>
      <input value={custom} onChange={e => { setCustom(e.target.value); clearResult(); }} required spellCheck={false}
        aria-labelledby={id + '-label'} aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}/>
      {invalid && <small className="delegation-invalid" id={id + '-error'}>{invalidAddress}</small>}
    </label>;
  }
  function select(next: Role) {
    if (role === next) return;
    setRole(next);
    setMode('delegate');
    setDelegate('');
    clearResult();
  }
  async function update() {
    if (!account) throw Error(t('Connect a wallet to change delegation.', 'Conecte uma carteira para alterar a delegação.'));
    const target = mode === 'self' ? account : mode === 'reset' ? zeroAddress : address(delegate.trim(), t('delegate', 'do representante'));
    const contract = address(selected, t('delegation contract', 'do contrato de delegação'));
    await client.readContract({ abi: delegation, address: contract, functionName: 'delegatedTo', args: [account] });
    const receipt = await transact({ abi: delegation, address: contract, functionName: 'delegate', args: [target] });
    setConfirmation({ owner: account, block: receipt.blockNumber, hash: receipt.transactionHash,
      message: mode === 'reset' ? t('Local choice cleared.', 'Escolha local removida.') : t('Delegation updated.', 'Delegação atualizada.') });
  }
  async function lookup(form: FormData) {
    const contract = address(selected, t('delegation contract', 'do contrato de delegação'));
    const owner = address(field(form, 'holder') || account || '', t('holder', 'do titular'), true);
    const when = field(form, 'snapshot');
    const latest = await client.getBlockNumber();
    const block = when ? uint(when, t('snapshot block', 'bloco histórico')) : latest;
    if (block > latest) throw Error(t('Choose a block that has already been mined.', 'Escolha um bloco que já tenha sido minerado.'));
    const result = await traceDelegation(owner, from => client.readContract({
      abi: delegation, address: contract, functionName: 'delegatedToAt', args: [from, block],
    }));
    setPath({ block, ...result });
  }
  if (creating) return <div className="delegation-editor"><Standalone onClose={() => { restoreFocus.current = true; setCreating(false); }}
    onCreated={(instance, block, hash, owner) => {
      setCreating(false);
      select('custom');
      setCustom(instance);
      setDelegate('');
      setMode('delegate');
      setConfirmation({ block, hash, owner, message: t('Standalone delegation created.', 'Delegação independente criada.') });
    }}/></div>;
  return <div className="delegation-editor">
    {confirmation && confirmation.owner === account && <div role="status" className="delegation-confirmed">
      <strong><CircleCheck size={18}/>{confirmation.message} {t('Block', 'Bloco')} #{String(confirmation.block)}</strong>
      <details><summary>{t('Transaction hash', 'Identificador da transação')}</summary><code>{confirmation.hash}</code></details>
    </div>}
    <form className="delegation-columns" onSubmit={e => {
      e.preventDefault(); clearResult(); setOperation('update'); void task.run(update);
    }}>
      <fieldset className="panel delegation-choices" disabled={task.busy}>
        <div className="delegation-scopes" role="group" aria-label={t('Scope', 'Escopo')}>
          {(Object.keys(scopes) as Role[]).map(key => <button type="button" key={key} aria-pressed={role === key}
            onClick={() => select(key)}>{scopes[key]}</button>)}
        </div>
        {customField('custom-delegation', t('Contract address', 'Endereço do contrato'))}
        <p>{t('Choose how to exercise your voting power.', 'Escolha como exercer seu poder de voto.')}</p>
        {(Object.keys(settings) as Mode[]).map(key => <div className="delegation-option" key={key} data-active={mode === key}>
          <label>
            <input type="radio" name="choice" checked={mode === key} onChange={() => { setMode(key); setConfirmation(undefined); }}/>
            <span>{settings[key]}<small>{defaults[key]}</small></span>
          </label>
          {key === 'delegate' && mode === key && <label className="delegation-address">{t('Delegate address', 'Endereço do representante')}
            <input required value={delegate} onChange={e => { setDelegate(e.target.value); setConfirmation(undefined); }}
              placeholder="0x…" spellCheck={false} autoComplete="off" aria-invalid={!!delegate.trim() && !validDelegate}
              aria-describedby={delegate.trim() ? 'delegate-validation' : undefined}/>
          </label>}
          {key === 'delegate' && mode === key && delegate.trim() && <small id="delegate-validation" className={validDelegate ? 'delegation-valid' : 'delegation-invalid'}>
            {validDelegate ? t('Valid address', 'Endereço válido') : invalidAddress}
          </small>}
        </div>)}
        <div className="delegation-tools">
          <button type="button" ref={launcher} onClick={() => { clearResult(); setCreating(true); }}><Plus size={15}/>{t('Create a standalone delegation', 'Criar delegação independente')}</button>
          <button type="button" onClick={() => holder.current?.focus()}><UsersRound size={15}/>{t('Inspect representation', 'Consultar representação')}</button>
        </div>
      </fieldset>
      <div className="panel delegation-review">
        <h2>{t('Confirm change', 'Confirmar alteração')}</h2>
        <p>{t('Review the details before signing the transaction.', 'Revise os dados antes de assinar a transação.')}</p>
        <dl>
          <dt>{t('Community', 'Comunidade')}</dt><dd>{recordTitle(democracy)}</dd>
          <dt>{t('Topic', 'Tópico')}</dt><dd>{recordTitle(topic)}</dd>
          <dt>{scopes[role]}</dt><dd><code>{selected || '—'}</code></dd>
          <dt>{t('Holder', 'Conta titular')}</dt><dd>{account || '—'}</dd>
          <dt><label htmlFor="delegation-mode">{t('Delegation setting', 'Escolha')}</label></dt>
          <dd><select id="delegation-mode" value={mode} disabled={task.busy}
            onChange={e => { setMode(e.target.value as Mode); setConfirmation(undefined); }}>
            {(Object.keys(settings) as Mode[]).map(key => <option key={key} value={key}>{settings[key]}</option>)}
          </select></dd>
          {mode === 'delegate' && <><dt>{t('New delegate', 'Novo representante')}</dt>
            <dd>{delegate.trim() || '—'}</dd></>}
        </dl>
        {same(topic.approveDelegation, topic.vetoDelegation) && same(selected, topic.approveDelegation) &&
          <p className="notice">{t('Approval and veto share this contract. This change affects both.', 'Aprovação e veto usam o mesmo contrato. A alteração afeta ambos.')}</p>}
        <p className="delegation-hint"><Info size={17}/>{account
          ? t('Sign with ', 'Assine com ') + shorten(account) + t(' on ', ' na rede ') + client.chain?.name
          : t('Connect your wallet to sign this change.', 'Conecte sua carteira para assinar a alteração.')}</p>
        <WalletPrompt/>
        <button type="submit" className="primary"
          disabled={!account || task.busy || (mode === 'delegate' && !validDelegate) || !validContract}>
          {task.busy && operation === 'update' ? t('Confirming…', 'Confirmando…') : t('Update delegation', 'Confirmar e assinar alteração')}</button>
        {operation === 'update' && task.notice}
        <CurrentChoices topic={topic}/>
      </div>
    </form>
    <section className="panel delegation-trace">
      <h2>{t('Inspect delegation chain', 'Consultar representação')}</h2>
      <p>{t('Inspect choices at a specific block. A proposal may count an earlier vote along this path.',
        'Consulte as escolhas em um bloco específico. Uma proposta pode contar o voto de um participante anterior no percurso.')}</p>
      <form onSubmit={e => {
        e.preventDefault(); const data = new FormData(e.currentTarget);
        setPath(undefined); setOperation('trace'); void task.run(() => lookup(data));
      }} onChange={() => setPath(undefined)}>
        <fieldset disabled={task.busy}>
          <label>{t('Delegation contract', 'Contrato de delegação')}
            <select value={role} onChange={e => select(e.target.value as Role)}>
              <option value="approval">{t('Topic approval', 'Aprovação do tópico')}</option>
              <option value="veto">{t('Topic veto', 'Veto do tópico')}</option>
              <option value="custom">{t('Custom address', 'Endereço personalizado')}</option>
            </select>
          </label>
          {customField('inspect-delegation', t('Contract to inspect', 'Contrato para consulta'))}
          <label>{t('Token holder', 'Endereço do titular')}<input ref={holder} name="holder" spellCheck={false} placeholder={account || '0x…'} required={!account}/></label>
          <label>{t('Snapshot block', 'Bloco histórico (opcional)')}<input name="snapshot" inputMode="numeric" placeholder={t('Latest block', 'Último bloco')}/></label>
          <button type="submit" className="primary" disabled={role === 'custom' && !validContract}><Search size={16}/>{task.busy && operation === 'trace' ?
            t('Tracing…', 'Consultando…') : t('Trace delegation', 'Consultar percurso')}</button>
        </fieldset>
      </form>
      {operation === 'trace' && task.notice}
      {path && <ChainResult path={path}/>}
    </section>
  </div>;
}
