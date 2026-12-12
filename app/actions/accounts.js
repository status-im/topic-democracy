import { actions } from '../reducers/accounts.js'

// Web3 clients can expose callback-based or promise-based account discovery.
function listAccounts(eth) {
  return new Promise((resolve, reject) => {
    const result = eth.getAccounts((error, accounts) => error ? reject(error) : resolve(accounts))
    if (result?.then) result.then(resolve, reject)
    else if (Array.isArray(result)) resolve(result)
  })
}

// Pass the configured Web3 token contract explicitly instead of loading an Embark artifact.
export async function fetchAndDispatchAccountsWithBalances(web3, dispatch, token) {
  let accounts
  try {
    const addresses = await listAccounts(web3.eth)
    accounts = await Promise.all(addresses.map(async address => {
      const [balance, ERC20TokenBalance] = await Promise.all([
        web3.eth.getBalance(address, 'latest'),
        token.methods.balanceOf(address).call(),
      ])
      return { address, balance: balance.toString(), ERC20TokenBalance: ERC20TokenBalance.toString() }
    }))
  } catch (error) {
    dispatch(actions.accountsFailed(error?.message ?? String(error)))
    return
  }
  dispatch(actions.receiveAccounts(web3.eth.defaultAccount || accounts[0]?.address, accounts))
}
