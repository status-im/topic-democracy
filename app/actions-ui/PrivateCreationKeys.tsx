import { useEffect, useState, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { t } from '../locale.ts';
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodePacked, getAddress, keccak256, parseAbi, zeroHash, type Address, type Hex, type PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { address, explain, hex, uint, useAction } from './common.tsx';
import { downloadBallot } from './ballotFiles.ts';
import { privateAbi, readPrivateImage } from './privateInbox.ts';

const baseAbi = parseAbi(['function base() view returns(address)']);
const keysAbi = parseAbi([
  'function keyPairRegistry() view returns(address)',
  'function keyPairScope((address democracy,address proposer,address factory,bytes32 action,uint256 start,uint256 approvalEnd,uint256 vetoEnd,uint256 tabulationDelay,address approveDelegation,address vetoDelegation,uint8 quorum) request) view returns(bytes32)',
  'function provisionKeyPair(bytes32 scope,bytes32 approvalKey,bytes32 vetoKey)',
  'function provisionedKeyPairs(bytes32 scope) view returns(bytes32 approvalKey,bytes32 vetoKey)'
]);
type Policy = { base: Address; registry: Address; coordinator: Address };
type KeyRequest = { format: 'private-proposal-keys'; version: 1; chainId: number; democracy: Address; topic: Hex;
  proposer: Address; destination: Address; calldata: Hex; start: string; scope: Hex };
export type PrivateCreation = { policy: Policy; request: KeyRequest };

export async function privatePolicy(client: PublicClient, factory: Address, blockNumber?: bigint) {
  const height = blockNumber ?? await client.getBlockNumber({ cacheTime: 0 });
  let base: Address;
  try { base = await client.readContract({ address: factory, abi: baseAbi, blockNumber: height, functionName: 'base' }); }
  catch (e) {
    if (e instanceof BaseError && e.walk(err => err instanceof ContractFunctionZeroDataError ||
        err instanceof ContractFunctionRevertedError && (!err.raw || err.raw === '0x'))) return;
    throw e;
  }
  if (!await readPrivateImage(client, base, height)) return;
  const [registry, coordinator] = await Promise.all([
    client.readContract({ address: base, abi: keysAbi, blockNumber: height, functionName: 'keyPairRegistry' }),
    client.readContract({ address: base, abi: privateAbi, blockNumber: height, functionName: 'coordinator' })
  ]);
  return { base, registry, coordinator };
}

export async function creationKeys(client: PublicClient, chainId: number, topic: TopicItem, policy: Policy,
    proposer: Address, destination: Address, calldata: Hex, start: bigint): Promise<PrivateCreation> {
  const action = keccak256(encodePacked(['bytes32','address','bytes'], [topic.id, destination, calldata]));
  const approvalEnd = start + topic.votingDelay;
  const scope = await client.readContract({ address: policy.registry, abi: keysAbi, functionName: 'keyPairScope', args: [{
    democracy: topic.democracy, proposer, factory: topic.proposalFactory, action, start, approvalEnd,
    vetoEnd: approvalEnd + topic.startDelay, tabulationDelay: topic.tabulationDelay,
    approveDelegation: topic.approveDelegation, vetoDelegation: topic.vetoDelegation, quorum: topic.quorum
  }] });
  return { policy, request: { format: 'private-proposal-keys', version: 1, chainId, democracy: topic.democracy, topic: topic.id,
    proposer, destination, calldata, start: String(start), scope } };
}

export function reservedKeys(client: PublicClient, plan: PrivateCreation) {
  return client.readContract({ address: plan.policy.registry, abi: keysAbi, functionName: 'provisionedKeyPairs', args: [plan.request.scope] });
}

export function PrivateCreationKeys({ plan, topic, children }: { plan: PrivateCreation; topic: TopicItem; children?: (keys: readonly [Hex, Hex]) => ReactNode }) {
  const { account, currentBlock, currentBlockHash, client, transact } = useGovernance();
  const task = useAction();
  const [keys, setKeys] = useState<readonly [Hex, Hex]>(), [failure, setFailure] = useState('');
  const [approval, setApproval] = useState(''), [veto, setVeto] = useState('');
  const { policy, request } = plan;
  useEffect(() => {
    let active = true;
    void reservedKeys(client, plan).then(pair => { if (active) { setKeys(pair); setFailure(''); } },
      e => { if (active) { setKeys(undefined); setFailure(explain(e)); } });
    return () => { active = false; };
  }, [client, plan, currentBlockHash]);
  const ready = keys && keys[0] !== zeroHash && keys[1] !== zeroHash;
  const deadline = BigInt(request.start) - topic.startDelay - 1n;
  const expired = currentBlock > deadline;
  const canProvision = keys && !ready && !expired && account === policy.coordinator;
  return <section className="creation-keys" aria-label={t('Private track keys', 'Chaves da votação privada')}>
    <h3>{t('Private track keys', 'Chaves da votação privada')}</h3>
    <p role="status" className={expired ? 'creation-warning' : ready ? 'creation-success' : 'creation-origin'}>
      {expired ? t('Request expired', 'Pedido expirado') : ready ? t('Keys reserved', 'Chaves reservadas')
        : failure ? t('Reservation unavailable', 'Reserva indisponível')
        : keys ? t('Waiting for the coordinator', 'Aguardando o coordenador') : t('Checking reservation…', 'Consultando reserva…')}
    </p>
    <p>{t('Approval and veto each use a different X25519 public key. The coordinator reserves both keys for this proposal before the proposer creates it.', 'Aprovação e veto usam chaves públicas X25519 distintas. O coordenador deve reservar as duas antes de criar a proposta.')}</p>
    <dl><dt>{t('Coordinator', 'Coordenador')}</dt><dd>{policy.coordinator}</dd><dt>{t('Proposer', 'Proponente')}</dt><dd>{request.proposer}</dd>
      <dt>{t('Voting start block', 'Bloco inicial da votação')}</dt><dd>{request.start}</dd>
      <dt>{t('Latest submission block', 'Último bloco para envio')}</dt><dd>{String(deadline)}</dd>
      <dt>{t('Current block', 'Bloco atual')}</dt><dd>{String(currentBlock)}</dd>
      <dt>{t('Key request', 'Identificador do pedido')}</dt><dd>{request.scope}</dd>
    </dl>
    {!expired && <button type="button" onClick={() => downloadBallot('private-proposal-keys.json', request)}>
      <Download size={16}/>{t('Export public key request', 'Exportar pedido de chaves públicas')}
    </button>}
    {failure && <p role="alert">{failure}</p>}
    {ready && <dl><dt>{t('Approval public key', 'Chave pública de aprovação')}</dt><dd>{keys[0]}</dd><dt>{t('Veto public key', 'Chave pública de veto')}</dt><dd>{keys[1]}</dd></dl>}
    {expired && <p>{t('Choose a later start block and review a new key request.', 'Escolha um bloco inicial posterior e revise um novo pedido de chaves.')}</p>}
    {keys && !ready && !expired && !canProvision && <p>{t('Send the public key request to the coordinator. They can import it on this topic’s New proposal page.', 'Envie o pedido de chaves públicas ao coordenador. Ele poderá importá-lo em Nova proposta neste tópico.')}</p>}
    {canProvision && <fieldset disabled={task.busy}><legend>{t('Reserve encryption keys', 'Reservar chaves de criptografia')}</legend>
      <p className="creation-warning">{t('Generate two fresh key pairs locally with', 'Gere dois pares de chaves inéditos localmente com')} <code>private-prover keygen NEW_SECRET_FILE</code>.
        {' '}{t('Enter only the public keys printed by the command.', 'Informe apenas as chaves públicas exibidas pelo comando.')}</p>
      <label>{t('Approval X25519 public key', 'Chave pública X25519 de aprovação')}<input value={approval} onChange={e => setApproval(e.target.value)} spellCheck={false} /></label>
      <label>{t('Veto X25519 public key', 'Chave pública X25519 de veto')}<input value={veto} onChange={e => setVeto(e.target.value)} spellCheck={false} /></label>
      <button type="button" onClick={() => void task.run(async () => {
        const a = hex(approval.trim(), t('approval public key', 'a chave pública de aprovação'), 32), v = hex(veto.trim(), t('veto public key', 'a chave pública de veto'), 32);
        if (a === zeroHash || v === zeroHash || a.toLowerCase() === v.toLowerCase()) throw Error(t('Use two different, nonzero public keys.', 'Use duas chaves públicas distintas e não nulas.'));
        const current = await privatePolicy(client, topic.proposalFactory);
        if (current?.base !== policy.base || current.registry !== policy.registry) throw Error(t('The factory changed. Review a new key request.', 'A fábrica mudou. Revise um novo pedido de chaves.'));
        await transact({ address: policy.registry, abi: keysAbi, functionName: 'provisionKeyPair', args: [request.scope, a, v] });
        setKeys(await reservedKeys(client, plan)); return t('Both public keys reserved for this proposal.', 'As duas chaves públicas foram reservadas para esta proposta.');
      })}>{t('Reserve track keys', 'Reservar chaves das votações')}</button></fieldset>}
    {task.notice}
    {ready && !expired && children?.(keys)}
  </section>;
}

export function ImportedKeyRequest({ topic, policy }: { topic: TopicItem; policy: Policy }) {
  const { chainId, client, account } = useGovernance();
  const [imported, setImported] = useState<PrivateCreation>();
  const task = useAction();
  if (account !== policy.coordinator) return null;
  return <details><summary>{t('Provision keys for another proposer', 'Reservar chaves para outro proponente')}</summary>
    <label>{t('Import public key request', 'Importar pedido de chaves públicas')}<input type="file" accept=".json,application/json" onChange={e => {
      const file = e.target.files?.[0]; e.target.value = ''; setImported(undefined);
      if (file) void task.run(async () => {
        if (file.size > 128 * 1024) throw Error(t('Key request exceeds 128 KiB.', 'O pedido de chaves ultrapassa 128 KiB.'));
        const r = JSON.parse(await file.text());
        if (r?.format !== 'private-proposal-keys' || r.version !== 1 || r.chainId !== chainId || getAddress(r.democracy) !== getAddress(topic.democracy) || r.topic !== topic.id)
          throw Error(t('Open the original network, democracy and topic to import this request.', 'Abra a rede, a democracia e o tópico de origem para importar este pedido.'));
        const plan = await creationKeys(client, chainId, topic, policy, address(r.proposer, t('proposer', 'do proponente')), address(r.destination, t('destination', 'de destino')),
          hex(r.calldata, t('calldata', 'os dados da chamada')), uint(r.start, t('start block', 'o bloco inicial'), 1n));
        if (plan.request.scope !== r.scope) throw Error(t('The requested keys do not match the current proposal, factory and voting schedule.', 'As chaves solicitadas não correspondem à proposta, à fábrica e ao cronograma atual.'));
        setImported(plan); return '';
      });
    }} /></label>
    {task.notice}{imported && <><p>{t('Destination', 'Destino')} <code>{imported.request.destination}</code></p><details><summary>{t('Exact calldata', 'Dados exatos da chamada')}</summary><code>{imported.request.calldata}</code></details>
      <PrivateCreationKeys key={imported.request.scope} plan={imported} topic={topic} /></>}
  </details>;
}
