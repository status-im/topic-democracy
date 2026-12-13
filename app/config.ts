import { getAddress, isAddress, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';

const names = ['DemocracyFactory', 'Democracy', 'DelegationFactory', 'ProposalFactory', 'MiniMeToken'] as const;
export interface Network { name: string; manifest: string }
export interface Deployment {
  chainId: number;
  rpcUrl: string;
  deploymentBlock: number;
  addresses: Record<typeof names[number], Address> & {
    NativeETHWeight?: Address; ERC20StorageWeightFactory?: Address; PackedProposalFactory?: Address; EnrolledProposalFactory?: Address; TallyVerifier?: Address
  };
  viewWeightImageId?: Hex;
  tallyImageId?: Hex;
  privateBatchImageId?: Hex;
  privateAdmissionImageId?: Hex;
  privateTallyImageId?: Hex;
  privateRelayerUrl?: string;
  gateways: string[];
  publishUrl?: string;
  relayerUrl?: string;
}
export const local: Network = { name: 'Local Anvil', manifest: './31337.json' };

function httpUrl(value: unknown, base?: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('A URL is missing from the deployment configuration.');
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected an HTTP or HTTPS URL.');
  return url.href;
}
export function relayEndpoint(value: unknown) {
  const url = new URL(httpUrl(value));
  if (url.search || url.hash) throw Error('The public relayer URL must be a ballot endpoint without a query or fragment.');
  return url.href.replace(/\/+$/, '');
}
export async function listNetworks(): Promise<Network[]> {
  const response = await fetch('./networks.json', { cache: 'no-store' });
  if (response.status === 404 || response.headers.get('content-type')?.includes('text/html')) return [local];
  if (!response.ok) throw new Error('Could not read networks.json.');
  const list: unknown = await response.json();
  if (!Array.isArray(list) || !list.length) throw new Error('networks.json needs at least one network.');
  return list.map(entry => {
    if (typeof entry?.name !== 'string' || !entry.name.trim()) throw new Error('Network name missing.');
    return { name: entry.name, manifest: httpUrl(entry.manifest, response.url) };
  });
}
export async function loadDeployment(network: Network): Promise<Deployment> {
  const response = await fetch(network.manifest, { cache: 'no-store' });
  if (!response.ok || response.headers.get('content-type')?.includes('text/html')) {
    throw new Error(network.manifest === local.manifest ? 'Start Anvil and run npm run deploy:local to connect this dashboard.' : 'The deployment manifest is unavailable.');
  }
  const data = await response.json();
  if (!Number.isSafeInteger(data.chainId) || data.chainId < 1 || !Number.isSafeInteger(data.deploymentBlock) || data.deploymentBlock < 0) throw new Error('Invalid chain ID or deployment block.');
  const addresses = {} as Deployment['addresses'];
  for (const name of names) {
    if (!isAddress(data.addresses?.[name] ?? '') || data.addresses[name] === zeroAddress) throw new Error('Missing contract address for ' + name);
    addresses[name] = getAddress(data.addresses[name]);
  }
  for (const name of ['NativeETHWeight', 'ERC20StorageWeightFactory', 'PackedProposalFactory', 'EnrolledProposalFactory', 'TallyVerifier'] as const) {
    const value = data.addresses?.[name];
    if (value === undefined) continue;
    if (!isAddress(value) || value === zeroAddress) throw Error(`Invalid ${name} address.`);
    addresses[name] = getAddress(value);
  }
  const dev = data.chainId === 31337;
  for (const [label, id] of [['ERC-20 view', data.viewWeightImageId], ['tally', data.tallyImageId],
    ['private batch', data.privateBatchImageId], ['private admission', data.privateAdmissionImageId], ['private tally', data.privateTallyImageId]]) {
    if (id !== undefined && (typeof id !== 'string' || !/^0x[\da-f]{64}$/i.test(id) || id === zeroHash)) {
      throw Error(`Invalid ${label} program ID.`);
    }
  }
  const gateways = data.gateways ?? (dev ? ['http://127.0.0.1:8080'] : []);
  if (!Array.isArray(gateways) || !gateways.length) throw new Error('Configure at least one IPFS read gateway.');
  const publisher = data.publishUrl === undefined && dev ? 'http://127.0.0.1:8787/manifests' : data.publishUrl;
  return { chainId: data.chainId, rpcUrl: httpUrl(data.rpcUrl, response.url), deploymentBlock: data.deploymentBlock, addresses,
    viewWeightImageId: data.viewWeightImageId, tallyImageId: data.tallyImageId,
    privateBatchImageId: data.privateBatchImageId, privateAdmissionImageId: data.privateAdmissionImageId, privateTallyImageId: data.privateTallyImageId,
    privateRelayerUrl: data.privateRelayerUrl === undefined ? undefined : relayEndpoint(data.privateRelayerUrl),
    relayerUrl: data.relayerUrl === undefined ? undefined : relayEndpoint(data.relayerUrl),
    gateways: gateways.map(value => httpUrl(value, response.url)), publishUrl: publisher ? httpUrl(publisher, response.url) : undefined };
}
