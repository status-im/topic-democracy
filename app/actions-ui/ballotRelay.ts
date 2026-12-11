import type { Address, Hex } from 'viem';
import { leafFor, makeFile, type SignedBallot } from './ballotFiles.ts';

async function request(url: string, init: RequestInit, expectedStatus: number) {
  const response = await fetch(url, { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  const data = await response.json().catch(() => undefined);
  if (response.status !== expectedStatus) throw Error(typeof data?.error === 'string' ? data.error : `Relayer returned HTTP ${response.status}.`);
  return data;
}

export async function submitToRelay(url: string, chainId: number, track: Address, votes: SignedBallot[]) {
  const reply = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeFile(chainId, track, votes)) }, 202);
  const ids = new Set(votes.map(vote => leafFor(chainId, track, vote)));
  if (!Array.isArray(reply?.ids) || reply.ids.length !== ids.size || !reply.ids.every((id: Hex) => ids.delete(id))) {
    throw Error('The relayer acknowledgment does not match the submitted ballots. Check relay status before retrying.');
  }
  return `Relayer accepted ${votes.length} signed ballot${votes.length === 1 ? '' : 's'}. Check ballot inclusion to verify publication on-chain.`;
}

export async function readRelayStatus(url: string, track: Address, id: Hex, encrypted = false) {
  const endpoint = new URL(url);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/' + id;
  const receipt = await request(endpoint.href, { method: 'GET' }, 200);
  if (receipt?.id !== id || typeof receipt.track !== 'string' || receipt.track.toLowerCase() !== track.toLowerCase()) {
    throw Error('The relayer returned a receipt for a different ballot or track.');
  }
  const transaction = receipt.transactionHash;
  if (transaction !== undefined && (typeof transaction !== 'string' || !/^0x[0-9a-f]{64}$/i.test(transaction))) throw Error('Invalid transaction hash in relay receipt.');
  switch (receipt.state) {
    case 'queued': return 'Queued at relayer. Awaiting publication.';
    case 'submitted': return 'Relayer signed the publication transaction' + (transaction ? ' ' + transaction : '') + '. Awaiting on-chain confirmation.';
    case 'confirmed': {
      if (encrypted) {
        if (typeof receipt.index !== 'string' || !/^\d{1,78}$/.test(receipt.index) || BigInt(receipt.index) >= 2n ** 256n) throw Error('Invalid encrypted inbox position in relay receipt.');
        return `Relayer reports confirmation at position ${receipt.index}. Use Check ciphertext inclusion to verify on-chain.`;
      }
      let location = '';
      if (receipt.batch !== undefined || receipt.record !== undefined) {
        if (typeof receipt.batch !== 'string' || !/^\d+$/.test(receipt.batch) || !Number.isSafeInteger(receipt.record) || receipt.record < 0) throw Error('Invalid batch position in relay receipt.');
        location = ` in batch ${receipt.batch}, record ${receipt.record}`;
      }
      return `Relayer reports confirmation${location}. Use Check ballot inclusion to verify on-chain.`;
    }
    case 'expired': return encrypted ? 'Relay request expired. Check ciphertext inclusion on-chain.' : 'Relay request expired. Check ballot inclusion to see whether the ballot was published.';
    case 'failed': return 'Relay request failed.' + (typeof receipt.error === 'string' ? ' ' + receipt.error : '');
    default: throw Error('Unknown state in relay receipt.');
  }
}
