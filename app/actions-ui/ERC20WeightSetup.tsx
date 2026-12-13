import { t } from '../locale.ts';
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
    if (!account) throw Error(t('Connect a wallet to prepare an adapter.', 'Conecte a carteira para preparar um adaptador.'));
    const token = address(asset.trim(), t('ERC-20 token', 'do token ERC-20'));
    let adapter: Address;
    if (accounting === 'view') {
      adapter = await prepareViewAdapter(client, transact, factory, { asset: token, verifier: address(verifier.trim(), t('receipt verifier', 'do verificador de recibos')), imageId: hex(image.trim(), t('ERC-20 view program ID', 'o identificador do programa de consulta ERC-20'), 32) });
    } else if (accounting === 'weth9') {
      adapter = await prepareWETH9Adapter(client, transact, factory, token, hex(reviewedHash.trim(), t('reviewed WETH9 runtime hash', 'o hash revisado do código WETH9'), 32));
    } else {
      adapter = await prepareERC20Adapter(client, transact, factory, {
        asset: token, balancesSlot: uint(balances.trim(), t('balances mapping slot', 'a posição do mapeamento de saldos')), totalSupplySlot: uint(supply.trim(), t('total supply slot', 'a posição da oferta total'))
      }, address(holder.trim() || account, t('sample holder', 'do titular de teste')));
    }
    try {
      const prepared = await inspectAdapter(client, adapter);
      // Switching voting assets can unmount this form while its RPC calls are in flight.
      if (fields.current) onSelect(prepared);
    } catch (cause) {
      throw Error(t('Could not check the ERC-20 electorate. Select “Find or deploy ERC-20 adapter” again to retry with the existing adapter.', 'Não foi possível verificar o eleitorado ERC-20. Selecione “Localizar ou implantar adaptador ERC-20” para tentar novamente com o adaptador existente.'), { cause });
    }
    return t(`ERC-20 voting adapter ready at ${adapter}.`, `Adaptador de voto ERC-20 disponível em ${adapter}.`);
  }
  return <fieldset ref={fields} disabled={task.busy} onChange={() => onSelect(undefined)}><legend>{t('ERC-20 voting adapter', 'Adaptador de voto ERC-20')}</legend>
    <label>{t('Token accounting', 'Contabilização do token')}<select value={accounting} onChange={e => setAccounting(e.target.value)}>
      <option value="stored">{t('Stored balances and supply', 'Saldo e oferta armazenados')}</option><option value="weth9">{t('Canonical WETH9 accounting', 'Contabilização padrão do WETH9')}</option>
      <option value="view">{t('Proven ERC-20 contract calls', 'Chamadas comprovadas ao contrato ERC-20')}</option>
    </select></label>
    <label>{t('ERC-20 token address', 'Endereço do token ERC-20')}<input value={asset} onChange={e => setAsset(e.target.value)} spellCheck={false} required /></label>
    {accounting === 'view' ? <>
      <label>{t('Receipt verifier address', 'Endereço do verificador de recibos')}<input value={verifier} onChange={e => setVerifier(e.target.value)} required spellCheck={false} /></label>
      <label>{t('ERC-20 view program ID', 'Identificador do programa de consulta ERC-20')}<input value={image} onChange={e => setImage(e.target.value)} required spellCheck={false} /></label>
      <small>{t('Use the deployed verifier and reviewed program that authenticates balanceOf and totalSupply against the closing block. This policy supports proxies and computed balances.', 'Use o verificador publicado e o programa revisado que autentica balanceOf e totalSupply no bloco de encerramento. Compatível com proxies e saldos calculados.')}</small>
    </> : accounting === 'weth9' ? <>
      <label>{t('Reviewed runtime code hash', 'Hash revisado do código em execução')}<input value={reviewedHash} onChange={e => setReviewedHash(e.target.value)} required spellCheck={false} /></label>
      <small>{t('The default hash matches Ethereum mainnet WETH9. For another reviewed deployment, confirm its balance mapping occupies slot 3 and totalSupply() returns the contract’s ETH balance. Only holder ledger balances contribute votes.', 'O hash padrão corresponde ao WETH9 na rede principal Ethereum. Para outro contrato revisado, confirme que o mapeamento dos saldos ocupa a posição 3 e totalSupply() retorna o saldo em ETH do contrato. Só os saldos registrados dos titulares têm peso de voto.')}</small>
    </> : <><p>{t('Use a non-upgradeable token with a full-width balance mapping and supply word. Enter their slots from its verified storage layout.', 'Use um token não atualizável em que cada saldo e a oferta ocupem uma posição inteira. Informe as posições conforme o layout de armazenamento verificado.')}</p>
    <label>{t('Balances mapping slot', 'Posição do mapeamento de saldos')}<input value={balances} onChange={e => setBalances(e.target.value)} inputMode="numeric" required /></label>
    <label>{t('Total supply slot', 'Posição da oferta total')}<input value={supply} onChange={e => setSupply(e.target.value)} inputMode="numeric" required /></label>
    <label>{t('Sample holder address', 'Endereço de titular para teste')}<input value={holder} onChange={e => setHolder(e.target.value)} placeholder={account} spellCheck={false} /></label>
    <small>{t('A positive sample balance is required to check the mapping slot. Leave the address blank to use your connected wallet.', 'O titular de teste precisa de saldo positivo para verificar o mapeamento. Deixe em branco para usar a carteira conectada.')}</small></>}
    <WalletPrompt /><button type="button" disabled={!account} onClick={() => void task.run(prepare)}>{t('Find or deploy ERC-20 adapter', 'Localizar ou implantar adaptador ERC-20')}</button>
    {task.notice}
  </fieldset>;
}
