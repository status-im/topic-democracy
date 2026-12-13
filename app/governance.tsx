import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPublicClient, createWalletClient, custom, defineChain, encodeDeployData, getAddress, http, zeroHash } from 'viem';
import type { Abi, Address, EIP1193Provider, Hex, PublicClient, TransactionReceipt, TypedData, WalletClient } from 'viem';
import type { privateCommand } from './actions-ui/privateInbox.ts';
import type { ballot } from '../utils/signedVote.ts';
import { createManifestStore } from '../storage/manifest.ts';
import type { Deployment } from './config.ts';
import { GovernanceIndex } from './directory.ts';
import { DirectoryMetadata } from './metadata.ts';
import { emptyDirectory, same } from './model.ts';
import type { Directory } from './model.ts';
import { simulateStakeApproval } from './actions-ui/stakeApproval.ts';

interface Write { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint; blockTag?: 'pending'; optionalApprovalReturn?: boolean }
interface CreateContract { abi: Abi; bytecode: Hex; args?: readonly unknown[] }
interface ProviderOption { id: string; name: string; provider: EIP1193Provider }
type TypedBallot = ReturnType<typeof ballot> | ReturnType<typeof privateCommand>;
interface Governance extends Directory {
  privateBatchImageId?: Hex; privateAdmissionImageId?: Hex; privateTallyImageId?: Hex; privateRelayerUrl?: string;
  client: PublicClient; addresses: Deployment['addresses']; viewWeightImageId?: Hex; tallyImageId?: Hex; chainId: number; currentBlock: bigint; currentBlockHash: Hex;
  storage: ReturnType<typeof createManifestStore>; relayerUrl?: string; wallet?: WalletClient; account?: Address;
  connect: (id?: string) => Promise<void>; providers: ProviderOption[]; walletError: string;
  transact: (call: Write) => Promise<TransactionReceipt>; sign: (data: TypedBallot) => Promise<Hex>;
  deploy: (contract: CreateContract) => Promise<TransactionReceipt>;
  refresh: () => void; loading: boolean; error: string;
}
const Context = createContext<Governance | null>(null);
export function useGovernance() {
  const ctx = useContext(Context);
  if (!ctx) throw new Error('Missing governance context.');
  return ctx;
}
export function errorMessage(e: unknown) {
  if (e && typeof e === 'object' && 'shortMessage' in e) return String(e.shortMessage);
  return e instanceof Error ? e.message : 'The request could not be completed.';
}
export function GovernanceProvider({ config, name, children }: { config: Deployment; name: string; children: ReactNode }) {
  const chain = useMemo(() => defineChain({ id: config.chainId, name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [config.rpcUrl] } } }), [config, name]);
  const client: PublicClient = useMemo(() => createPublicClient({ chain, transport: http(config.rpcUrl, { retryCount: 1 }), cacheTime: 0 }), [config, chain]);
  const storage = useMemo(() => createManifestStore({ gateways: config.gateways, publishUrl: config.publishUrl }), [config]);
  const index = useMemo(() => new GovernanceIndex(client, config, storage), [client, config, storage]);
  const [directory, setDirectory] = useState(emptyDirectory);
  const [currentBlock, setBlock] = useState(0n);
  const [currentBlockHash, setBlockHash] = useState<Hex>(zeroHash);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const syncNow = useRef<() => void>(() => {});
  const refresh = useCallback(() => syncNow.current(), []);
  useEffect(() => {
    let live = true, busy = false, queued = false;
    let lastHash = '';
    const metadata = new DirectoryMetadata(index, data => { if (live) setDirectory(data); });
    const sync = async (force = false) => {
      if (busy) { queued ||= force; return; }
      busy = true;
      try {
        if (await client.getChainId() !== config.chainId) throw new Error('The RPC serves a different chain than the deployment manifest.');
        const hash = (await client.getBlock({ blockTag: 'latest' })).hash;
        if (hash === lastHash) { if (live) { setError(''); metadata.retry(force); } return; }
        const snapshot = await index.scan();
        if (!live) return;
        lastHash = snapshot.hash; setBlock(snapshot.head); setBlockHash(snapshot.hash); setError('');
        metadata.update(snapshot.directory, snapshot.continued);
      } catch (e) { if (live) setError(errorMessage(e)); }
      finally { busy = false; if (live) { setLoading(false); if (queued) { queued = false; void sync(true); } } }
    };
    syncNow.current = () => { void sync(true); };
    void sync(); const timer = window.setInterval(sync, 4000);
    return () => { live = false; metadata.reset(); window.clearInterval(timer); };
  }, [index, client, config]);

  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [provider, setProvider] = useState<EIP1193Provider>();
  const [account, setAccount] = useState<Address>();
  const [walletError, setWalletError] = useState('');
  useEffect(() => {
    const add = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail?.provider?.request || typeof detail?.info?.uuid !== 'string') return;
      setProviders(list => [...list.filter(p => p.id !== detail.info.uuid && p.provider !== detail.provider), { id: detail.info.uuid, name: String(detail.info.name), provider: detail.provider }]);
    };
    window.addEventListener('eip6963:announceProvider', add);
    const injected = (window as Window & { ethereum?: EIP1193Provider }).ethereum;
    if (injected?.request) setProviders([{ id: 'injected', name: 'Browser wallet', provider: injected }]);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    return () => window.removeEventListener('eip6963:announceProvider', add);
  }, []);
  const connect = async (id?: string) => {
    const chosen = providers.find(p => p.id === id)?.provider ?? providers[0]?.provider;
    try {
      if (!chosen) throw new Error('Open the dashboard in a browser with an Ethereum wallet to sign.');
      await chosen.request({ method: 'eth_requestAccounts' });
      if (Number(await chosen.request({ method: 'eth_chainId' })) !== chain.id) {
        await chosen.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + chain.id.toString(16) as Hex }] });
      }
      if (Number(await chosen.request({ method: 'eth_chainId' })) !== chain.id) throw new Error('Switch your wallet to ' + name + '.');
      const [address] = await chosen.request({ method: 'eth_accounts' });
      if (!address) throw new Error('Wallet returned no account.');
      setProvider(chosen); setAccount(getAddress(address)); setWalletError('');
    } catch (e) { setWalletError(errorMessage(e)); throw e; }
  };
  useEffect(() => {
    if (!provider) return;
    let generation = 0;
    const update = async () => {
      const id = ++generation;
      setAccount(undefined);
      try {
        const [addresses, chainHex] = await Promise.all([provider.request({ method: 'eth_accounts' }), provider.request({ method: 'eth_chainId' })]);
        if (id !== generation) return;
        if (Number(chainHex) !== chain.id) { setWalletError('Switch your wallet to ' + name + '.'); return; }
        setAccount(addresses[0] ? getAddress(addresses[0]) : undefined); setWalletError('');
      } catch (e) { if (id === generation) setWalletError(errorMessage(e)); }
    };
    const disconnect = () => { ++generation; setAccount(undefined); setWalletError('Wallet disconnected.'); };
    provider.on('accountsChanged', update); provider.on('chainChanged', update); provider.on('disconnect', disconnect);
    void update();
    return () => { ++generation; provider.removeListener('accountsChanged', update); provider.removeListener('chainChanged', update); provider.removeListener('disconnect', disconnect); };
  }, [provider, chain, name]);
  const wallet: WalletClient | undefined = useMemo(() => provider && account ? createWalletClient({ chain, transport: custom(provider) }) : undefined, [provider, account, chain]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function checkedWallet() {
    if (error) throw new Error('Refresh the chain connection before signing.');
    if (!wallet || !account) throw new Error('Connect a wallet before signing.');
    const [id, accounts, canonical] = await Promise.all([wallet.getChainId(), wallet.getAddresses(), client.getBlock({ blockNumber: currentBlock })]);
    if (!alive.current || id !== chain.id || !accounts[0] || !same(accounts[0], account)) throw new Error('Wallet account or network changed. Review the action again.');
    if (canonical.hash !== currentBlockHash) { refresh(); throw new Error('The chain reorganized. Review the updated action before signing.'); }
    return { wallet, account };
  }
  const confirm = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error('Transaction reverted: ' + hash);
    if (alive.current) refresh();
    return receipt;
  };
  const transact = async ({ blockTag, optionalApprovalReturn, ...call }: Write) => {
    const { account } = await checkedWallet();
    if (optionalApprovalReturn && call.functionName === 'approve') await simulateStakeApproval(client, account, call);
    else await client.simulateContract({ ...call, account, blockTag });
    const gas = blockTag ? await client.estimateContractGas({ ...call, account, blockTag }) : undefined;
    const { wallet } = await checkedWallet();
    return confirm(await wallet.writeContract({ ...call, account, chain, gas }));
  };
  const deploy = async (contract: CreateContract) => {
    const { account } = await checkedWallet();
    await client.estimateGas({ account, data: encodeDeployData(contract) });
    const { wallet } = await checkedWallet();
    return confirm(await wallet.deployContract({ ...contract, account, chain }));
  };
  const sign = async (data: TypedBallot) => {
    const { wallet, account } = await checkedWallet();
    if (Number(data.domain.chainId) !== chain.id) throw new Error('Ballot belongs to another chain.');
    return wallet.signTypedData<TypedData, TypedBallot['primaryType']>({ ...data, account });
  };
  return <Context.Provider value={{ ...directory, client, storage, chainId: chain.id, currentBlock, currentBlockHash, addresses: config.addresses,
    privateBatchImageId: config.privateBatchImageId, privateAdmissionImageId: config.privateAdmissionImageId, privateTallyImageId: config.privateTallyImageId, privateRelayerUrl: config.privateRelayerUrl,
    viewWeightImageId: config.viewWeightImageId, tallyImageId: config.tallyImageId, relayerUrl: config.relayerUrl, account, wallet, connect,
    providers, walletError, transact, deploy, sign, refresh, loading, error }}>{children}</Context.Provider>;
}
