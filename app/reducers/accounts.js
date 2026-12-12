export const types = {
  RECEIVE_ACCOUNTS: 'ACCOUNTS/RECEIVE_ACCOUNTS',
  ACCOUNTS_FAILED: 'ACCOUNTS/ACCOUNTS_FAILED',
  UPDATE_DEFAULT_ACCOUNT: 'ACCOUNTS/UPDATE_DEFAULT_ACCOUNT',
  ADD_TO_ERC20_TOKEN_BALANCE: 'ACCOUNTS/ADD_TO_ERC20_TOKEN_BALANCE',
}

export const actions = {
  receiveAccounts: (defaultAccount, accounts) => ({
    type: types.RECEIVE_ACCOUNTS, payload: { defaultAccount, accounts },
  }),
  accountsFailed: error => ({ type: types.ACCOUNTS_FAILED, payload: { error } }),
  updateDefaultAccount: defaultAccount => ({
    type: types.UPDATE_DEFAULT_ACCOUNT, payload: { defaultAccount },
  }),
  addToErc20TokenBalance: amount => ({
    type: types.ADD_TO_ERC20_TOKEN_BALANCE, payload: { amount },
  }),
}

export default function accounts(state = { loading: true, accounts: [] }, action) {
  switch (action.type) {
    case types.RECEIVE_ACCOUNTS:
      return { ...state, ...action.payload, loading: false, error: null }
    case types.ACCOUNTS_FAILED:
      return { ...state, loading: false, error: action.payload.error }
    case types.UPDATE_DEFAULT_ACCOUNT:
      return { ...state, defaultAccount: action.payload.defaultAccount }
    case types.ADD_TO_ERC20_TOKEN_BALANCE: {
      const current = getCurrentAccount({ accounts: state })
      if (!current) return state
      const balance = BigInt(current.ERC20TokenBalance) + BigInt(action.payload.amount)
      return {
        ...state,
        accounts: state.accounts.map(account =>
          account === current ? { ...account, ERC20TokenBalance: balance.toString() } : account
        ),
      }
    }
    default:
      return state
  }
}

export const getAccountState = state => state.accounts
export const getAccounts = state => getAccountState(state).accounts
export const getDefaultAccount = state => getAccountState(state).defaultAccount
export const accountsIsLoading = state => getAccountState(state).loading
export const getCurrentAccount = state =>
  getAccounts(state).find(account => account.address === getDefaultAccount(state))
