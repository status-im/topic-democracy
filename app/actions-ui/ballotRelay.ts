import type { Address, Hex } from 'viem';
import { t } from '../locale.ts';
import { leafFor, makeFile, type SignedBallot } from './ballotFiles.ts';

async function request(url: string, init: RequestInit, expectedStatus: number) {
  const response = await fetch(url, { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  const data = await response.json().catch(() => undefined);
  if (response.status !== expectedStatus) throw Error(typeof data?.error === 'string' ? data.error :
    t(`Relayer returned HTTP ${response.status}.`, `O serviço de patrocínio retornou HTTP ${response.status}.`));
  return data;
}

export async function submitToRelay(url: string, chainId: number, track: Address, votes: SignedBallot[]) {
  const reply = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeFile(chainId, track, votes)) }, 202);
  const ids = new Set(votes.map(vote => leafFor(chainId, track, vote)));
  if (!Array.isArray(reply?.ids) || reply.ids.length !== ids.size || !reply.ids.every((id: Hex) => ids.delete(id))) {
    throw Error(t('The relayer acknowledgment does not match the submitted ballots. Check relay status before retrying.',
      'O recibo do serviço de patrocínio não corresponde às cédulas enviadas. Consulte o estado do envio antes de tentar novamente.'));
  }
  return t(`Relayer accepted ${votes.length} signed ballot${votes.length === 1 ? '' : 's'}. Check ballot inclusion to verify publication on-chain.`,
    `O serviço de patrocínio recebeu ${votes.length === 1 ? '1 cédula assinada' : votes.length + ' cédulas assinadas'}. Verifique a inclusão para confirmar a publicação na rede.`);
}

export async function readRelayStatus(url: string, track: Address, id: Hex, encrypted = false) {
  const endpoint = new URL(url);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/' + id;
  const receipt = await request(endpoint.href, { method: 'GET' }, 200);
  if (receipt?.id !== id || typeof receipt.track !== 'string' || receipt.track.toLowerCase() !== track.toLowerCase()) {
    throw Error(t('The relayer returned a receipt for a different ballot or track.', 'O recibo de patrocínio corresponde a outra cédula ou votação.'));
  }
  const transaction = receipt.transactionHash;
  if (transaction !== undefined && (typeof transaction !== 'string' || !/^0x[0-9a-f]{64}$/i.test(transaction))) {
    throw Error(t('Invalid transaction hash in relay receipt.', 'O identificador da transação no recibo de patrocínio é inválido.'));
  }
  switch (receipt.state) {
    case 'queued': return t('Queued at relayer. Awaiting publication.', 'Na fila do serviço de patrocínio. Aguardando publicação.');
    case 'submitted': {
      const hash = transaction ? ' ' + transaction : '';
      return t(`Relayer signed the publication transaction${hash}. Awaiting on-chain confirmation.`,
        `O serviço de patrocínio assinou a transação de publicação${hash}. Aguardando confirmação na rede.`);
    }
    case 'confirmed': {
      if (encrypted) {
        if (typeof receipt.index !== 'string' || !/^\d{1,78}$/.test(receipt.index) || BigInt(receipt.index) >= 2n ** 256n) {
          throw Error(t('Invalid encrypted inbox position in relay receipt.', 'A posição da cédula cifrada no recibo de patrocínio é inválida.'));
        }
        return t(`Relayer reports confirmation at position ${receipt.index}. Use Check ciphertext inclusion to verify on-chain.`,
          `O serviço de patrocínio informa a confirmação na posição ${receipt.index}. Use “Verificar inclusão da cédula cifrada” para conferir na rede.`);
      }
      let location = '';
      if (receipt.batch !== undefined || receipt.record !== undefined) {
        if (typeof receipt.batch !== 'string' || !/^\d+$/.test(receipt.batch) || !Number.isSafeInteger(receipt.record) || receipt.record < 0) {
          throw Error(t('Invalid batch position in relay receipt.', 'A posição do lote no recibo de patrocínio é inválida.'));
        }
        location = t(` in batch ${receipt.batch}, record ${receipt.record}`, ` no lote ${receipt.batch}, registro ${receipt.record}`);
      }
      return t(`Relayer reports confirmation${location}. Use Check ballot inclusion to verify on-chain.`,
        `O serviço de patrocínio informa a confirmação${location}. Use “Verificar inclusão” para conferir na rede.`);
    }
    case 'expired': return encrypted
      ? t('Relay request expired. Check ciphertext inclusion on-chain.', 'O pedido de patrocínio expirou. Verifique a inclusão da cédula cifrada na rede.')
      : t('Relay request expired. Check ballot inclusion to see whether the ballot was published.', 'O pedido de patrocínio expirou. Verifique a inclusão para saber se a cédula foi publicada.');
    case 'failed': return t('Relay request failed.', 'Falha no pedido de patrocínio.') + (typeof receipt.error === 'string' ? ' ' + receipt.error : '');
    default: throw Error(t('Unknown state in relay receipt.', 'Estado desconhecido no recibo de patrocínio.'));
  }
}
