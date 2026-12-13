import { t } from '../locale.ts';
import { useState } from 'react';
import { bytesToHex, getAddress, parseEventLogs, recoverTypedDataAddress, sha256, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import { privateRelayId } from '../../utils/privateEnvelope.ts';
import { address, hex, uint, useAction } from './common.tsx';
import { downloadBallot } from './ballotFiles.ts';
import { findPrivateReceipt, privateAbi, privateCommand, readProvenEnvelope, walletPairing, type PrivateEnvelope } from './privateInbox.ts';
import { readRelayStatus } from './ballotRelay.ts';
import { packedAbi } from './packedInbox.ts';
import { needsSupply, type TrackState } from './TrackSummary.tsx';
import { proveERC20Weight } from './erc20Proof.ts';
import { pinWeightBlock } from './proofSnapshot.ts';
import { ViewWeightReceipt } from './ViewWeightReceipt.tsx';

export function PrivateBallots({ state, data, admissionImageId, verified, settled }: {
  state: TrackState; data: NonNullable<TrackState['privateTrack']>; admissionImageId: Hex; verified: boolean; settled: boolean
}) {
  const { account, chainId, client, currentBlock, privateRelayerUrl, sign, transact, assertSession, privateFormSignal } = useGovernance();
  const [key, setKey] = useState(''), [holder, setHolder] = useState('');
  const [pairing, setPairing] = useState(''), [choice, setChoice] = useState<1 | 2>(2), [kind, setKind] = useState<0 | 1>(0);
  const [ballot, setBallot] = useState<PrivateEnvelope>(), [id, setId] = useState(''), [position, setPosition] = useState('');
  const [relayId, setRelayId] = useState<Hex>();
  // Keep local input separate from the envelope exported or sent to a relayer.
  const [preparedChoice, setPreparedChoice] = useState<1 | 2>();
  const changed = currentBlock < state.end && !settled && preparedChoice !== undefined && (choice !== preparedChoice || ballot?.kind !== kind);
  const [proving, setProving] = useState(false);
  const task = useAction({ signal: privateFormSignal });
  const track = state.address;
  const beforeClose = currentBlock < state.end;
  const voting = currentBlock + 1n >= state.start && beforeClose;
  const writable = verified && !settled && !task.busy;
  const canSubmit = writable && voting && data.key !== zeroHash && !changed;
  const call = { address: track, abi: privateAbi, blockTag: 'pending' as const };
  function load(next: PrivateEnvelope, localChoice?: 1 | 2) {
    setPreparedChoice(localChoice);
    setBallot(next); setId(sha256(next.envelope)); setPosition(''); setRelayId(undefined);
  }
  async function prove() {
    if (!account || !verified || !beforeClose || data.key === zeroHash) throw Error(t('Select an active private track with a pinned encryption key.', 'Selecione uma votação privada ativa com chave de cifragem registrada.'));
    const { url, bearer } = walletPairing(pairing);
    const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const typed = privateCommand(chainId, track, data.config, choice, salt);
    const signature = kind === 0 ? await sign(typed) : '0x';
    if (kind === 0 && getAddress(await recoverTypedDataAddress({ ...typed, signature })) !== getAddress(account)) throw Error(t('The signing account changed.', 'A conta usada para assinar mudou.'));
    assertSession();
    setPairing(''); setProving(true);
    try {
      const reply = await fetch(url, { method: 'POST', signal: privateFormSignal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
        body: JSON.stringify({ chainId, track, action: data.action, encryptionKey: data.key, admissionImageId,
          tallyImageId: data.image, kind, account, choice, salt, signature }) });
      if (!reply.ok) throw Error(t('Local proving failed. Start a fresh one-use prover and try again.', 'Falha ao gerar a prova local. Inicie uma nova sessão de uso único e tente novamente.'));
      const result = readProvenEnvelope(await reply.json(), chainId, track);
      if (kind !== result.kind || getAddress(result.caller) !== (kind === 0 ? zeroAddress : getAddress(account))) throw Error(t('The prover returned a different authorization mode.', 'O gerador de provas retornou outro modo de autorização.'));
      load(result, choice);
      return t('Encrypted ballot ready to publish. Keep the inclusion receipt to check it later.', 'Cédula cifrada pronta para publicação. Guarde o recibo de inclusão para conferir depois.');
    } finally { setProving(false); }
  }
  async function publish() {
    if (!ballot || !account || !canSubmit) throw Error(t('A proven encrypted ballot and open voting period are required.', 'É necessário ter uma cédula cifrada comprovada e uma votação aberta.'));
    const direct = ballot.kind === 1;
    if (direct && getAddress(account) !== ballot.caller) throw Error(t('Connect the wallet authorized for this direct command.', 'Conecte a carteira autorizada para este comando direto.'));
    const receipt = direct ? await transact({ ...call, functionName: 'voteEncrypted', args: [ballot.envelope, ballot.seal] }) :
      await transact({ ...call, functionName: 'submitEncrypted', args: [[ballot.envelope], [ballot.seal]] });
    const event = parseEventLogs({ logs: receipt.logs, abi: privateAbi,
      eventName: ['EncryptedBallot', 'SponsoredBallotAlreadyIncluded'] }).find(e =>
      getAddress(e.address) === getAddress(track) && e.args.envelopeHash === sha256(ballot.envelope) &&
      (e.eventName === 'EncryptedBallot' ? e.args.envelope === ballot.envelope && e.args.caller === ballot.caller : !direct));
    if (!event) throw Error(t('Missing the matching ciphertext in the transaction receipt.', 'O recibo da transação não contém o conteúdo cifrado correspondente.'));
    setId(event.args.envelopeHash); setPosition(String(event.args.index));
    if (event.eventName === 'SponsoredBallotAlreadyIncluded') return t('Encrypted ballot already included at position ', 'Cédula cifrada já incluída na posição ') + event.args.index + '.';
    return t('Encrypted ballot included at position ', 'Cédula cifrada incluída na posição ') + event.args.index + '.';
  }
  async function relay() {
    if (!ballot || ballot.kind !== 0 || !privateRelayerUrl || !canSubmit) throw Error(t('Choose a sponsored envelope during the voting period.', 'Escolha uma cédula com patrocínio durante a votação.'));
    const payload = { version: 1, chainId, proposal: track, envelope: ballot.envelope, seal: ballot.seal };
    const res = await fetch(privateRelayerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit',
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000), body: JSON.stringify(payload) });
    const receipt = await res.json();
    const expected = privateRelayId(chainId, track, ballot.envelope);
    if (res.status !== 202 || receipt.ids?.length !== 1 || receipt.ids[0] !== expected) throw Error(t('The relayer did not acknowledge this envelope.', 'O serviço de patrocínio não confirmou o recebimento da cédula.'));
    setRelayId(expected); return t('Relayer acknowledged the encrypted ballot. Check its on-chain inclusion before closing.', 'O serviço de patrocínio recebeu a cédula cifrada. Verifique a inclusão na rede antes do encerramento.');
  }
  async function tally(file: File) {
    if (file.size > 32 * 1024) throw Error(t('Private tally receipt exceeds 32 KiB.', 'O recibo da apuração privada excede 32 KiB.'));
    const proof = JSON.parse(await file.text());
    if (proof.imageId !== data.image || !Array.isArray(proof.totals) || proof.totals.length !== 5) throw Error(t('Choose a receipt for the pinned private tally program.', 'Escolha o recibo gerado pelo programa de apuração privada registrado.'));
    const totals = proof.totals.map((value: string) => uint(value, t('tally total', 'o total da apuração'))) as [bigint,bigint,bigint,bigint,bigint];
    const journal = hex(proof.journal, t('private tally journal', 'o registro da apuração privada'), 17 * 32);
    const digest = await client.readContract({ address: track, abi: packedAbi, functionName: 'journalDigest', args: [totals] });
    if (sha256(journal) !== digest) throw Error(t('The private receipt does not match the pinned snapshot, key and inbox.', 'O recibo privado não corresponde à referência, à chave e às cédulas registradas.'));
    await transact({ address: track, abi: packedAbi, functionName: 'submitTallyProof', args: [hex(proof.seal, t('tally seal', 'o selo da apuração'), 260), ...totals] });
    return t('Private tally proof accepted.', 'Prova de apuração privada aceita.');
  }
  const closed = currentBlock > state.end;
  const needsWeight = !!state.asset && needsSupply(state) && state.total === undefined;
  return <section className="private-panel" aria-label={t('Private voting', 'Voto privado')}><h3>{t('Encrypted ballots', 'Cédulas cifradas')}</h3>
    <div className="privacy-note private-grid">
      <p><strong>{t('Who can read your choice?', 'Quem pode conhecer sua escolha?')}</strong><br/>{t('Only the coordinator can decrypt the ballots. Its wallet address is ', 'Somente o coordenador pode decifrar as cédulas. Endereço da carteira ')}<code>{data.coordinator}</code>.</p>
      <p><strong>{t('What is public?', 'O que permanece público na rede?')}</strong><br/>{t('Aggregate results and direct voters’ addresses are public.', 'Os resultados agregados e os endereços de quem vota diretamente são públicos.')}</p>
    </div>
    {data.key === zeroHash ? <fieldset><legend>{t('Track encryption key', 'Chave de cifragem da votação')}</legend>
      <p>{t('Waiting for the coordinator to pin this track’s public key.', 'Aguardando o registro da chave pública da votação pelo coordenador.')}</p>
      {account && getAddress(account) === data.coordinator && beforeClose && <><label>{t('X25519 public key', 'Chave pública X25519')}<input spellCheck={false} value={key} onChange={e => setKey(e.target.value)} /></label>
        <button type="button" disabled={!writable} onClick={() => void task.run(async () => {
          await transact({ ...call, functionName: 'setEncryptionKey', args: [hex(key, t('public key', 'a chave pública'), 32)] }); return t('Track encryption key pinned.', 'Chave de cifragem da votação registrada.');
        })}>{t('Pin track encryption key', 'Registrar chave de cifragem')}</button></>}</fieldset> : <p>{t('Encryption key', 'Chave de cifragem')} <code>{data.key}</code></p>}
    {state.enrollment && !closed && <fieldset><legend>{t('Enrolled electorate', 'Inscrição de titular')}</legend>
      <label>{t('Holder to enroll', 'Titular a inscrever')}<input spellCheck={false} placeholder={account} value={holder} onChange={e => setHolder(e.target.value)} /></label>
      <button type="button" disabled={!account || !writable || !voting} onClick={() => void task.run(async () => {
        await transact({ address: track, abi: packedAbi, blockTag: 'pending', functionName: 'enroll', args: [[address(holder.trim() || account || '', t('holder', 'do titular'), true)]] });
        return t('Holder enrolled on this track.', 'Titular inscrito nesta votação.');
      })}>{t('Enroll holder', 'Inscrever titular')}</button></fieldset>}
    <div className={!settled && beforeClose && data.key !== zeroHash ? 'private-grid' : undefined}>
    {!settled && beforeClose && data.key !== zeroHash && <fieldset disabled={!verified || task.busy}><legend>{t('Prepare on this device', 'Preparação neste dispositivo')}</legend>
      <p>{t('Start the wallet prover on this computer with ', 'Inicie o gerador de provas da carteira neste computador com ')}<code>{'node scripts/private-wallet-prover.ts ' + window.location.origin}</code>. {t('You can prepare a ballot before voting opens.', 'É possível preparar a cédula antes da abertura da votação.')}</p>
      <label>{t('One-use local prover connection', 'Conexão de uso único com o programa local')}<input type="password" autoComplete="off" value={pairing} onChange={e => setPairing(e.target.value)} /></label>
      <label>{t('Authorization', 'Autorização')}<select value={kind} onChange={e => { setKind(e.target.value === '1' ? 1 : 0); task.clearNotice(); }}><option value="0">{t('Wallet signature · anyone can publish', 'Assinatura pela carteira · qualquer pessoa pode publicar')}</option><option value="1">{t('Direct override · publish from your wallet', 'Substituição direta · publicar pela sua carteira')}</option></select></label>
      <label>{t('Private choice', 'Escolha do voto privado')}<select value={choice} onChange={e => { setChoice(e.target.value === '1' ? 1 : 2); task.clearNotice(); }}><option value="2">{t('Approve', 'A favor')}</option><option value="1">{t('Reject', 'Contra')}</option></select></label>
      <p>{t('Your wallet sees the choice when signing. The local prover uses it to encrypt and prove the command. A new direct command replaces your earlier choices on this track.', 'Sua carteira vê a escolha ao assinar. O programa local usa essa escolha para cifrar e comprovar o comando. Um novo comando direto substitui suas escolhas anteriores nesta votação.')}</p>
      <button type="button" className="primary" disabled={!account || !pairing} onClick={() => void task.run(prove)}>{t('Generate encrypted ballot locally', 'Gerar cédula cifrada neste dispositivo')}</button></fieldset>}
    <fieldset disabled={task.busy}><legend>{t('Publish or check a ballot', 'Publicar ou conferir uma cédula')}</legend>
      <label>{t('Import encrypted ballot or inclusion receipt', 'Importar cédula cifrada ou recibo de inclusão')}<input type="file" accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
        void task.run(async () => {
          if (file.size > 16 * 1024) throw Error(t('Encrypted ballot file exceeds 16 KiB.', 'O arquivo da cédula cifrada excede 16 KiB.'));
          const v = JSON.parse(await file.text());
          if (v.format === 'private-inclusion' && v.version === 1 && v.chainId === chainId && getAddress(v.track) === getAddress(track)) {
            const hash = hex(v.envelopeHash, t('ciphertext hash', 'o hash do conteúdo cifrado'), 32);
            const index = v.index === undefined ? '' : String(uint(v.index, t('inbox position', 'a posição na caixa de entrada')));
            setId(hash); setPosition(index); setPreparedChoice(undefined);
            setBallot(undefined); setRelayId(undefined); return t('Inclusion receipt loaded.', 'Recibo de inclusão carregado.');
          }
          load(readProvenEnvelope(v, chainId, track)); return t('Encrypted ballot loaded.', 'Cédula cifrada carregada.');
        });
      }} /></label>
      <small>{t('JSON · Up to 16 KiB', 'JSON · Até 16 KiB')}</small>
      {ballot && <><p>{ballot.kind === 1 ? t('Direct override · Publish with the authorized wallet.', 'Substituição direta · Publique com a carteira autorizada.') : t('Signed ballot · Anyone can publish.', 'Cédula assinada · Qualquer pessoa pode publicar.')}</p>
        {changed && <p role="alert" className="notice">{t('The choice or authorization changed. Generate a new ballot or restore the previous settings before publishing.',
          'A escolha ou autorização mudou. Gere uma nova cédula ou restaure as opções anteriores antes de publicar.')}</p>}
      <button type="button" disabled={changed} onClick={() => downloadBallot('encrypted-ballot.json', ballot)}>{t('Export encrypted ballot', 'Exportar cédula cifrada')}</button>
        <button type="button" className="primary" disabled={!canSubmit || !account || (ballot.kind === 1 && ballot.caller !== account)} onClick={() => void task.run(publish)}>{ballot.kind === 1 ? t('Publish direct encrypted override', 'Publicar substituição direta cifrada') : t('Publish encrypted ballot', 'Publicar cédula cifrada')}</button>
        {privateRelayerUrl && ballot.kind === 0 && <button type="button" disabled={!canSubmit} onClick={() => void task.run(relay)}>{t('Send ciphertext to relayer', 'Enviar com patrocínio')}</button>}</>}
      {relayId && privateRelayerUrl && <button type="button" onClick={() => void task.run(() => readRelayStatus(privateRelayerUrl, track, relayId, true))}>{t('Refresh private relay status', 'Atualizar estado do envio patrocinado')}</button>}
      <label>{t('Ciphertext hash', 'Hash da cédula cifrada')}<input value={id} onChange={e => { setId(e.target.value); setPosition(''); task.clearNotice(); }} spellCheck={false} /></label>
      <label>{t('Inbox position (optional)', 'Posição na lista de cédulas (opcional)')}<input value={position} onChange={e => { setPosition(e.target.value); task.clearNotice(); }} inputMode="numeric" /></label>
      <button type="button" disabled={!id} onClick={() => void task.run(async () => {
        const r = await findPrivateReceipt(client, track, hex(id.trim(), t('ciphertext hash', 'o hash do conteúdo cifrado'), 32), state.start, state.end, position === '' ? undefined : uint(position, t('inbox position', 'a posição na caixa de entrada')));
        if (r.match === undefined) return position === ''
          ? t('Inclusion could not be verified from this RPC through block ', 'Não foi possível verificar a inclusão neste RPC até o bloco ') + r.asOf + t('. Enter the inbox position from your receipt or try another RPC.', '. Informe a posição indicada no recibo ou tente outro RPC.')
          : t('The ciphertext does not match that inbox position through block ', 'A cédula cifrada não corresponde à posição informada até o bloco ') + r.asOf + '.';
        setPosition(String(r.match)); return t('Ciphertext confirmed at position ', 'Cédula cifrada confirmada na posição ') + r.match + t(' through block ', ' até o bloco ') + r.asOf + '.';
      })}>{t('Check ciphertext inclusion', 'Verificar inclusão da cédula cifrada')}</button>
      {id && <button type="button" onClick={() => void task.run(async () => {
        downloadBallot('private-inclusion.json', { format: 'private-inclusion', version: 1, chainId, track, envelopeHash: hex(id.trim(), t('ciphertext hash', 'o hash do conteúdo cifrado'), 32),
          ...(position !== '' && { index: String(uint(position, t('inbox position', 'a posição na caixa de entrada'))) }) });
      })}>{t('Save inclusion receipt', 'Salvar recibo de inclusão')}</button>}
    </fieldset>
    </div>
    {closed && !settled && (!data.proven || needsWeight) && <fieldset disabled={!account || !verified || task.busy}><legend>{t('Private tally proof', 'Prova de apuração privada')}</legend>
      {needsWeight && state.view && <ViewWeightReceipt adapter={state.token} policy={state.view} close={state.end} allowSupply allowBalance={false} requireSupply selectHolder={() => {}} />}
      {needsWeight && <button type="button" onClick={() => void task.run(() => pinWeightBlock(client, transact, state.token, state.end))}>{t('Pin voting supply snapshot', 'Registrar referência da oferta de voto')}</button>}
      {needsWeight && !state.view && <button type="button" onClick={() => void task.run(() => proveERC20Weight(client, transact, state.token, state.end))}>{t('Prove closing ERC-20 supply', 'Comprovar oferta ERC-20 no encerramento')}</button>}
      {!data.proven && data.snapshotHash === zeroHash && <button type="button" disabled={currentBlock >= state.end + 256n} onClick={() => void task.run(async () => {
        await transact({ address: track, abi: packedAbi, functionName: 'pinSnapshot' }); return t('Closing block pinned.', 'Bloco de encerramento registrado.');
      })}>{t('Pin closing block', 'Registrar bloco de encerramento')}</button>}
      {!data.proven && <p>{t('When the closing block and key are pinned, choose the matching JSON receipt (32 KiB maximum) to submit the proof with your wallet.', 'Após o registro da chave e do bloco de encerramento, escolha o recibo JSON compatível (até 32 KiB) para enviar a prova pela carteira.')}</p>}
      {!data.proven && <label>{t('Submit private tally receipt', 'Enviar recibo de apuração privada')}<input type="file" accept=".json,application/json" disabled={data.snapshotHash === zeroHash || data.key === zeroHash || (state.enrollment === false && needsWeight)} onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''; if (file) void task.run(() => tally(file));
      }} /></label>}</fieldset>}
    {proving && <p role="status">{t('Proving your encrypted ballot on this device. Keep this tab open until the ballot is ready.', 'Gerando a prova da cédula cifrada neste dispositivo. Mantenha esta aba aberta até que a cédula esteja pronta.')}</p>}
    {!proving && task.notice}
  </section>;
}
