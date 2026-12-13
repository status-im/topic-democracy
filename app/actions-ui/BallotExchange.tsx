import { t } from '../locale.ts';
import { useState } from 'react';
import { keccak256, parseEventLogs } from 'viem';
import type { Address, Hex } from 'viem';
import { ballot } from '../../utils/signedVote.ts';
import { useGovernance } from '../governance.tsx';
import { track } from './contracts.ts';
import { uint, useAction } from './common.tsx';
import { downloadBallot, leafFor, makeFile, mergeBallots, readBallotFile, treeFor } from './ballotFiles.ts';
import type { SignedBallot } from './ballotFiles.ts';
import { findBallotReceipt, packedAbi, packBallots } from './packedInbox.ts';
import { PackedTally } from './PackedTally.tsx';
import { readRelayStatus, submitToRelay } from './ballotRelay.ts';

function RelayStatus({ url, proposal, id }: { url: string; proposal: Address; id: Hex }) {
  const task = useAction();
  return <div><p>{t('Relay receipt ID', 'Identificador do recibo de patrocínio')} <code>{id}</code></p>
    <button type="button" disabled={task.busy} onClick={() => void task.run(() => readRelayStatus(url, proposal, id))}>{t('Refresh relay status', 'Atualizar estado do patrocínio')}</button>
    {task.notice}</div>;
}

export function BallotExchange({ proposal, voting, tabulating, verified, mode, canCount }: {
  proposal: Address; voting: boolean; tabulating: boolean; verified: boolean;
  mode?: { enrollmentRequired: boolean; proofEnabled: boolean }; canCount: boolean
}) {
  const { account, chainId, client, sign, transact, relayerUrl, assertSession } = useGovernance();
  const [votes, setVotes] = useState<SignedBallot[]>([]);
  const [choice, setChoice] = useState<1 | 2>(2);
  const [position, setPosition] = useState('');
  const [selected, setSelected] = useState(0);
  const task = useAction();
  const tree = votes.length ? treeFor(chainId, proposal, votes) : undefined;
  const prefix = 'ballots-' + chainId + '-' + proposal;
  const locked = !verified || !account || task.busy;
  const relay = mode ? relayerUrl : undefined;
  const selectedId = relay && votes[selected] ? leafFor(chainId, proposal, votes[selected]) : undefined;
  async function signVote(sponsored = false) {
    if (!account || !verified || !voting) throw Error(t('A verified proposal and an open voting period are required.', 'É necessário que a proposta esteja verificada e a votação esteja aberta.'));
    const signature = await sign(ballot(chainId, proposal, choice));
    const file = makeFile(chainId, proposal, [{ choice, voter: account, signature }]);
    const { votes: checked } = await readBallotFile(JSON.stringify(file), chainId, proposal);
    assertSession();
    const merged = mergeBallots(chainId, proposal, [...votes, ...checked]);
    setVotes(merged); if (merged.length !== votes.length) setPosition('');
    downloadBallot(prefix + '-' + account + '.json', file);
    if (sponsored && relay) {
      setSelected(merged.findIndex(v => v.signature === checked[0].signature && v.voter === checked[0].voter));
      return submitToRelay(relay, chainId, proposal, checked);
    }
    return t('Ballot signed and exported. Publish it in a batch before voting closes.', 'Cédula assinada e exportada. Publique-a em um lote antes de encerrar a votação.');
  }
  async function load(files: File[]) {
    if (!files.length) return;
    if (files.length > 128 || files.reduce((n, f) => n + f.size, 0) > 512 * 1024) throw Error(t('Import up to 128 files and 512 KiB at a time.', 'Importe até 128 arquivos e 512 KiB por vez.'));
    let merged = votes;
    let suggested = position;
    for (const file of files) {
      const batch = await readBallotFile(await file.text(), chainId, proposal);
      const next = mergeBallots(chainId, proposal, [...merged, ...batch.votes]);
      if (next.length !== merged.length) suggested = '';
      if (batch.position !== undefined && treeFor(chainId, proposal, next).root === treeFor(chainId, proposal, batch.votes).root) suggested = batch.position;
      merged = next;
    }
    setVotes(merged); setPosition(suggested);
    return t(`${merged.length} verified ballot${merged.length === 1 ? '' : 's'} in this batch.`, `Cédulas verificadas no lote · ${merged.length}`);
  }
  async function publish(items = votes) {
    if (!tree || !verified || !voting) throw Error(t('Import ballots during voting.', 'Importe as cédulas durante a votação.'));
    if (mode) {
      const records = packBallots(items);
      const receipt = await transact({ address: proposal, abi: packedAbi, functionName: 'submitBallots', args: [records], blockTag: 'pending' });
      const event = parseEventLogs({ logs: receipt.logs, abi: packedAbi, eventName: 'BallotBatch' })
        .find(e => e.address.toLowerCase() === proposal.toLowerCase() && e.args.bodyHash === keccak256(records) && e.args.records === records);
      if (!event) throw Error(t('The receipt did not contain the expected ballots.', 'O recibo não contém as cédulas esperadas.'));
      const pos = event.args.batch.toString();
      setPosition(items.length === votes.length ? pos : ''); downloadBallot(prefix + '-inbox-' + pos + '.json', makeFile(chainId, proposal, items, pos));
      return t(`Published ${items.length} ${items.length === 1 ? 'ballot' : 'ballots'} in inbox batch ${pos}.`, `Lote ${pos} publicado com ${items.length} cédula(s).`);
    }
    const receipt = await transact({ address: proposal, abi: track, functionName: 'voteSigned', args: [tree.root], blockTag: 'pending' });
    const event = parseEventLogs({ logs: receipt.logs, abi: track, eventName: 'VoteSignatures' }).find(e => e.address.toLowerCase() === proposal.toLowerCase() && e.args.merkleTree === tree.root);
    if (!event) throw Error(t('Transaction confirmed. Resolve its root position from the receipt.', 'Transação confirmada. Confira a posição da raiz no recibo.'));
    const pos = event.args.position.toString();
    setPosition(pos); downloadBallot(prefix + '-batch-' + pos + '.json', makeFile(chainId, proposal, votes, pos));
    return t(`Ballot root published at position ${pos}. The downloaded batch contains all proof inputs.`, `Raiz publicada na posição ${pos}. O lote baixado contém todos os dados necessários para a prova.`);
  }
  async function checkReceipt() {
    const index = position.trim() === '' ? undefined : uint(position, t('inbox batch', 'o lote da caixa de entrada'));
    const { match, asOf } = await findBallotReceipt(client, proposal, votes[selected], index);
    if (match) return t(`Ballot confirmed in batch ${match.batch}, record ${match.record}, at block ${match.blockNumber}.`, `Cédula confirmada no lote ${match.batch}, registro ${match.record}, bloco ${match.blockNumber}.`);
    return t(`Ballot absent from ${index === undefined ? 'the published inbox' : 'batch ' + index} through block ${asOf}.`, `Cédula ausente ${index === undefined ? 'dos lotes publicados' : 'do lote ' + index} até o bloco ${asOf}.`) +
      (voting ? t(' Anyone can publish this signed ballot before voting closes.', ' Qualquer pessoa pode publicar a cédula assinada antes do encerramento da votação.') : '');
  }
  async function reveal() {
    if (!tree || !verified || !tabulating || !votes[selected]) throw Error(t('Choose a committed ballot during tabulation.', 'Selecione uma cédula publicada durante a apuração.'));
    const pos = uint(position, t('root position', 'a posição da raiz'));
    const committed = await client.readContract({ address: proposal, abi: track, functionName: 'signatures', args: [pos] });
    if (committed.toLowerCase() !== tree.root) throw Error(t('The batch does not match the on-chain root at this position. Import the complete published batch.', 'O lote não corresponde à raiz registrada nessa posição. Importe o lote publicado completo.'));
    const vote = votes[selected];
    await transact({ address: proposal, abi: track, functionName: 'tabulateSigned', args: [vote.choice, pos, tree.proof(leafFor(chainId, proposal, vote)), vote.signature], blockTag: 'pending' });
    return t('Signed ballot revealed and tabulated.', 'Cédula assinada revelada e apurada.');
  }
  return <details className="ballot-exchange"><summary>{t('Portable signed ballots', 'Cédulas assinadas e lotes')}</summary>
    <p>{t('A signature alone does not publish your ballot. Include it in a batch before voting closes.', 'Assinar não publica seu voto. Inclua a cédula em um lote antes de encerrar a votação.')}</p>
    <fieldset disabled={task.busy}><legend>{t('Sign a ballot', 'Assinar cédula para publicação posterior')}</legend>
      <label>{t('Ballot choice', 'Escolha de voto')}<select value={choice} onChange={e => setChoice(e.target.value === '2' ? 2 : 1)}><option value="2">{t('Approve', 'A favor')}</option><option value="1">{t('Reject', 'Contra')}</option></select></label>
      <button type="button" className="primary" disabled={locked || !voting} onClick={() => void task.run(() => signVote())}>{t('Sign ballot file', 'Assinar e exportar cédula')}</button>
      {relay && <><button type="button" disabled={locked || !voting} onClick={() => void task.run(() => signVote(true))}>{t('Sign and send to relayer', 'Assinar e enviar com patrocínio')}</button>
        <small>{t('Request gas sponsorship from ', 'Solicitar patrocínio da taxa de rede a ')}{new URL(relay).host}.</small></>}
    </fieldset>
    <fieldset disabled={task.busy}><legend>{t('Collect and publish', 'Coletar e publicar')}</legend>
      <label>{t('Import ballot files', 'Importar cédulas')}<input type="file" multiple accept=".json,application/json" onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void task.run(() => load(files)); }} /></label>
      <small>{t('JSON · Up to 128 files and 512 KiB in total', 'JSON · Até 128 arquivos e 512 KiB no total')}</small>
      {tree && <><p>{votes.length} {t('distinct ballots', 'cédulas distintas')}</p><p>{mode ? t('Inbox batch hash', 'Hash do lote') : t('Batch root', 'Raiz do lote')} <code>{mode ? keccak256(packBallots(votes)) : tree.root}</code></p>
        <button type="button" onClick={() => downloadBallot(prefix + '-batch.json', makeFile(chainId, proposal, votes, position))}>{t('Export batch', 'Exportar lote')}</button>
        <button type="button" onClick={() => { setVotes([]); setPosition(''); setSelected(0); task.clearNotice(); }}>{t('Clear batch', 'Limpar lote')}</button></>}
      {relay && <button type="button" disabled={!verified || !voting || !tree} onClick={() => void task.run(() => submitToRelay(relay, chainId, proposal, votes))}>{t('Send ballots to relayer', 'Enviar cédulas com patrocínio')}</button>}
      <button type="button" disabled={locked || !voting || !tree} onClick={() => void task.run(publish)}>{mode ? t('Publish ballots to inbox', 'Publicar lote de cédulas') : t('Publish ballot root', 'Publicar raiz do lote')}</button>
    </fieldset>
    {tree && <fieldset disabled={task.busy} onChange={task.clearNotice}><legend>{mode ? t('Check inbox receipt', 'Verificar recibo de inclusão') : t('Reveal a committed ballot', 'Revelar uma cédula publicada')}</legend>
      <label>{mode ? t('Inbox batch position (optional)', 'Posição do lote (opcional)') : t('On-chain root position', 'Posição da raiz na rede')}<input value={position} onChange={e => setPosition(e.target.value)} inputMode="numeric" placeholder={mode ? t('Search all published batches', 'Pesquisar em todos os lotes publicados') : undefined} /></label>
      <label>{mode ? t('Signed ballot', 'Cédula assinada') : t('Ballot to reveal', 'Cédula para revelar')}<select value={selected} onChange={e => setSelected(Number(e.target.value))}>{votes.map((v, i) => <option key={v.signature + v.voter} value={i}>{v.voter} · {v.choice === 2 ? t('Approve', 'A favor') : t('Reject', 'Contra')}</option>)}</select></label>
      {relay && selectedId && <RelayStatus key={relay + selectedId} url={relay} proposal={proposal} id={selectedId} />}
      {mode ? <><button type="button" onClick={() => void task.run(checkReceipt)}>{t('Check ballot inclusion', 'Verificar inclusão')}</button>
        {votes.length > 1 && <button type="button" disabled={locked || !voting} onClick={() => void task.run(() => publish([votes[selected]]))}>{t('Publish selected ballot', 'Publicar cédula selecionada')}</button>}</> :
        <button type="button" disabled={locked || !tabulating || position === ''} onClick={() => void task.run(reveal)}>{t('Reveal selected ballot', 'Revelar cédula selecionada')}</button>}
    </fieldset>}
    {task.notice}
    {mode && <PackedTally proposal={proposal} voting={voting} verified={verified} canCount={canCount}
      enrollment={mode.enrollmentRequired} proofEnabled={mode.proofEnabled} />}
  </details>;
}
