import type { TestContext } from 'node:test';
import { createPublicClient, custom, toFunctionSelector, zeroHash, type Address, type Client, type Hex } from 'viem';

const voteHashSelector = toFunctionSelector('getVoteHash(uint8)');

function isVoteHashCall(method: string, params: { to?: Address; data?: Hex }[], target?: Address) {
  return method === 'eth_call' && params[0]?.data?.startsWith(voteHashSelector) &&
    (!target || params[0].to?.toLowerCase() === target.toLowerCase());
}

// A two-choice implementation can return a digest that does not match a blank vote.
export function legacyReader(client: Pick<Client, 'transport'>, target?: Address) {
  return createPublicClient({ transport: custom({ request: async ({ method, params }) => {
    if (isVoteHashCall(method, params, target)) return zeroHash;
    return client.transport.request({ method, params });
  } }) });
}

// The relayer creates its own HTTP client. Simulate a missing getter and record the probed blocks.
export function useLegacyTrack(t: TestContext) {
  const realFetch = globalThis.fetch;
  const probes: string[] = [];
  const mock = t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === 'string') {
      const request = JSON.parse(init.body);
      if (isVoteHashCall(request.method, request.params)) {
        probes.push(request.params[1]);
        return Response.json({ jsonrpc: '2.0', id: request.id, result: '0x' });
      }
    }
    return realFetch(url, init);
  });
  return { probes, restore: () => mock.mock.restore() };
}
