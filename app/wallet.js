import { createClient, custom, isAddress, isAddressEqual, zeroAddress } from 'viem';
import {
  estimateContractGas, getAddresses, getChainId, getCode, readContract, requestAddresses,
  waitForTransactionReceipt, writeContract,
} from 'viem/actions';
import { foundry, mainnet } from 'viem/chains';

async function localFactory(client, signal) {
  const response = await fetch('./31337.json', { cache: 'no-store', signal });
  // Vite's HTML fallback also returns 200 when there is no deployment yet.
  const manifest = response.ok && await response.json().catch(() => null);
  const factory = manifest?.addresses?.DelegationFactory;
  if (manifest?.chainId !== foundry.id || !isAddress(factory) || factory === zeroAddress) {
    throw new Error('Missing or invalid deployments/31337.json. Run npm run deploy:local and refresh the app.');
  }
  if (!await getCode(client, { address: factory })) {
    throw new Error('DelegationFactory was not found. Check the deployment and your wallet RPC.');
  }
  return factory;
}

// A local Anvil fork may have ENS deployed. Never switch to a public RPC for names.
async function localEns(client) {
  const universalResolverAddress = mainnet.contracts.ensUniversalResolver.address;
  if (!await getCode(client, { address: universalResolverAddress }).catch(() => undefined)) return null;
  const { getEnsAddress, getEnsName, normalize } = await import('viem/ens');
  return {
    resolve: name => getEnsAddress(client, { name: normalize(name), universalResolverAddress }),
    lookup: address => getEnsName(client, { address, universalResolverAddress }),
  };
}

export async function connect(provider, requestAccess, signal) {
  if (!provider?.request) throw new Error('No Ethereum wallet found. Enable an EIP-1193 wallet and retry.');
  const transport = custom(provider, { retryCount: 0 });
  const client = createClient({ chain: foundry, transport, ccipRead: false }).extend(rpc => ({
    readContract: params => readContract(rpc, params),
  }));
  const [account] = requestAccess ? await requestAddresses(client) : await getAddresses(client);
  if (!account) return null;
  if (await getChainId(client) !== foundry.id) throw new Error('Switch your wallet to Anvil (chain 31337).');
  const [factory, ens] = await Promise.all([localFactory(client, signal), localEns(client)]);

  async function send({ onSend, ...contract }) {
    const gas = await estimateContractGas(client, contract);
    const [current] = await getAddresses(client);
    signal.throwIfAborted();
    if (!current || !isAddressEqual(current, account) || !isAddressEqual(contract.account, account)) {
      throw new Error('Wallet account changed. Check the sender and retry.');
    }
    const hash = await writeContract(client, { ...contract, gas });
    onSend?.(hash);
    const receipt = await waitForTransactionReceipt(client, { hash, signal });
    if (receipt.transactionHash !== hash || receipt.status !== 'success') {
      throw new Error('The transaction reverted or was replaced. Check your wallet.');
    }
    return receipt;
  }

  return { account, client, factory, ens, send };
}
