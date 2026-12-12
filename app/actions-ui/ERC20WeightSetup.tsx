import { useRef, useState } from 'react';
import { keccak256, type Address, type PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import { address, hex, uint, useAction, WalletPrompt } from './common.tsx';
import { mainnetWETH9CodeHash, prepareERC20Adapter, prepareWETH9Adapter, readERC20Source } from './erc20Proof.ts';
import { prepareViewAdapter } from './viewWeight.ts';
import { tokenAbi, unsupportedRead } from './contracts.ts';

// Check against one height. A failed RPC must leave the check retryable, while adapters
// without a suitable supply getter can still be used with the enrolled electorate.
async function inspectAdapter(client: PublicClient, adapter: Address) {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const layout = await readERC20Source(client, adapter, blockNumber);
  let allowComplete = false;
  if (!('totalSupplySlot' in layout) || layout.totalSupplySlot !== undefined) {
    const [code, supply] = await Promise.all([
      client.getCode({ address: layout.asset, blockNumber }),
      client.readContract({ address: adapter, abi: tokenAbi, functionName: 'totalSupplyAt', args: [blockNumber], blockNumber }).catch(unsupportedRead)
    ]);
    allowComplete = !!code && code !== '0x' && keccak256(code) !== mainnetWETH9CodeHash && supply !== undefined;
  }
  return { adapter, layout, allowComplete };
}
export type PreparedAdapter = Awaited<ReturnType<typeof inspectAdapter>>;

export function ERC20WeightSetup({ factory, onSelect }: { factory: Address; onSelect: (adapter?: PreparedAdapter) => void }) {
  const { account, addresses, client, transact, viewWeightImageId } = useGovernance();
  const [asset, setAsset] = useState('');
  const [balances, setBalances] = useState('');
  const [supply, setSupply] = useState('');
  const [holder, setHolder] = useState('');
  const [accounting, setAccounting] = useState('stored');
  const [verifier, setVerifier] = useState<string>(addresses.TallyVerifier ?? '');
  const [image, setImage] = useState<string>(viewWeightImageId ?? '');
  const [reviewedHash, setReviewedHash] = useState<string>(mainnetWETH9CodeHash);
  const task = useAction();
  const fields = useRef<HTMLFieldSetElement>(null);
  async function prepare() {
    if (!account) throw Error('Connect a wallet to prepare an adapter.');
    const token = address(asset.trim(), 'ERC-20 token');
    let adapter: Address;
    if (accounting === 'view') {
      adapter = await prepareViewAdapter(client, transact, factory, { asset: token, verifier: address(verifier.trim(), 'receipt verifier'), imageId: hex(image.trim(), 'ERC-20 view program ID', 32) });
    } else if (accounting === 'weth9') {
      adapter = await prepareWETH9Adapter(client, transact, factory, token, hex(reviewedHash.trim(), 'reviewed WETH9 runtime hash', 32));
    } else {
      adapter = await prepareERC20Adapter(client, transact, factory, {
        asset: token, balancesSlot: uint(balances.trim(), 'balances mapping slot'), totalSupplySlot: uint(supply.trim(), 'total supply slot')
      }, address(holder.trim() || account, 'sample holder'));
    }
    try {
      const prepared = await inspectAdapter(client, adapter);
      // Switching voting assets can unmount this form while its RPC calls are in flight.
      if (fields.current) onSelect(prepared);
    } catch (cause) {
      throw Error('Could not check the ERC-20 electorate. Select “Find or deploy ERC-20 adapter” again to retry with the existing adapter.', { cause });
    }
    return `ERC-20 voting adapter ready at ${adapter}.`;
  }
  return <fieldset ref={fields} disabled={task.busy} onChange={() => onSelect(undefined)}><legend>ERC-20 voting adapter</legend>
    <label>Token accounting<select value={accounting} onChange={e => setAccounting(e.target.value)}>
      <option value="stored">Stored balances and supply</option><option value="weth9">Canonical WETH9 accounting</option>
      <option value="view">Proven ERC-20 contract calls</option>
    </select></label>
    <label>ERC-20 token address<input value={asset} onChange={e => setAsset(e.target.value)} spellCheck={false} required /></label>
    {accounting === 'view' ? <>
      <label>Receipt verifier address<input value={verifier} onChange={e => setVerifier(e.target.value)} required spellCheck={false} /></label>
      <label>ERC-20 view program ID<input value={image} onChange={e => setImage(e.target.value)} required spellCheck={false} /></label>
      <small>Use the deployed verifier and reviewed program that authenticates balanceOf and totalSupply against the closing block. This policy supports proxies and computed balances.</small>
    </> : accounting === 'weth9' ? <>
      <label>Reviewed runtime code hash<input value={reviewedHash} onChange={e => setReviewedHash(e.target.value)} required spellCheck={false} /></label>
      <small>The default hash matches Ethereum mainnet WETH9. For another reviewed deployment, confirm its balance mapping occupies slot 3 and totalSupply() returns the contract’s ETH balance. Only holder ledger balances contribute votes.</small>
    </> : <><p>Use a non-upgradeable token with a full-width balance mapping and supply word. Enter their slots from its verified storage layout.</p>
    <label>Balances mapping slot<input value={balances} onChange={e => setBalances(e.target.value)} inputMode="numeric" required /></label>
    <label>Total supply slot<input value={supply} onChange={e => setSupply(e.target.value)} inputMode="numeric" required /></label>
    <label>Sample holder address<input value={holder} onChange={e => setHolder(e.target.value)} placeholder={account} spellCheck={false} /></label>
    <small>A positive sample balance is required to check the mapping slot. Leave the address blank to use your connected wallet.</small></>}
    <WalletPrompt /><button type="button" disabled={!account} onClick={() => void task.run(prepare)}>Find or deploy ERC-20 adapter</button>
    {task.notice}
  </fieldset>;
}
