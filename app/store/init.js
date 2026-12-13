import defaultStore from './configureStore.js'
import { fetchAndDispatchAccountsWithBalances } from '../actions/accounts.js'

// Call once the provider and its token contract are ready.
export default (web3, token, store = defaultStore) =>
  fetchAndDispatchAccountsWithBalances(web3, store.dispatch, token)
