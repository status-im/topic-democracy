import { describe, expect, it, vi } from 'vitest'
import { encodeAbiParameters, toEventSelector, zeroAddress } from 'viem'
import DelegationModel from '../../app/models/DelegationModel.js'
import { fetchAndDispatchAccountsWithBalances } from '../../app/actions/accounts.js'
import store from '../../app/store/configureStore.js'
import initializeAccounts from '../../app/store/init.js'
import accounts, { actions, getAccountState, getCurrentAccount } from '../../app/reducers/accounts.js'
import TopicPoll from '../../topicPoll.js'

const [alice, bob, dana, parent, child, factory] = ['a', 'b', 'd', '1', '2', '3']
  .map(digit => '0x' + digit.repeat(40))

describe('DelegationModel', () => {
  it('normalizes a missing parent, decodes the factory event and uses the child as a parent', async () => {
    const log = {
      address: factory,
      topics: [toEventSelector('InstanceCreated(address)')],
      data: encodeAbiParameters([{ type: 'address' }], [child]),
    }
    const send = vi.fn(async () => ({ logs: [{ ...log, address: dana }, log] }))
    const model = await DelegationModel.deploy(undefined, alice, bob, alice, { factory, send })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      address: factory, account: alice, functionName: 'createDelegation', args: [zeroAddress, alice, bob],
    }))
    expect(model.address).toBe(child)
    await model.createSubDelegationAsync(undefined, undefined, alice)
    expect(send.mock.lastCall[0].args).toEqual([child])
    await model.delegate(alice, bob)
    expect(send.mock.lastCall[0]).toMatchObject({
      address: child, account: alice, functionName: 'delegate', args: [bob],
    })
    send.mockResolvedValueOnce({ logs: [{ ...log, address: dana }] })
    await expect(model.createSubDelegationAsync(alice, bob, alice)).rejects.toThrow(/factory receipt/)
  })

  it('uses the parent getter, resolves the original account, then follows the child until a cycle', async () => {
    const readContract = vi.fn(async ({ abi, address, functionName, args }) => {
      expect(abi.some(entry => entry.name === functionName)).toBe(true)
      if (functionName === 'parentDelegation') return parent
      if (functionName === 'delegatedToAt') return bob
      if (address === parent && args[0] === alice) return bob
      if (address === child && args[0] === bob) return dana
      return alice
    })
    const model = new DelegationModel(child, { client: { readContract } })
    expect(await model.delegationOf(alice, zeroAddress)).toEqual([alice, bob, dana])
    expect(await model.delegationOf(alice)).toEqual([alice])
    expect(await model.delegatedToAt(alice, 10)).toBe(bob)
    expect(readContract.mock.lastCall[0].args).toEqual([alice, 10n])
    readContract.mockClear()
    expect(await model.delegationOf(alice, alice)).toEqual([alice])
    expect(readContract).not.toHaveBeenCalled()
  })
})

describe('account balances', () => {
  const large = 2n ** 128n
  it('preserves exact balances and updates only the selected account', async () => {
    const eth = {
      getAccounts: cb => cb(null, [alice, bob]), defaultAccount: bob, getBalance: async () => 1n,
    }
    const token = { methods: { balanceOf: () => ({ call: async () => large }) } }
    const dispatch = vi.fn()
    await initializeAccounts({ eth }, token, { dispatch })
    const initial = accounts(undefined, dispatch.mock.lastCall[0])
    const next = accounts(initial, actions.addToErc20TokenBalance('3'))
    expect(getAccountState({ accounts: next })).toBe(next)
    expect(getCurrentAccount({ accounts: next }).ERC20TokenBalance).toBe(String(large + 3n))
    expect(next.accounts[0]).toBe(initial.accounts[0])
    expect(initial.accounts[1].ERC20TokenBalance).toBe(String(large))
  })

  it('loads exact token balances into the configured Redux store', async () => {
    const eth = { getAccounts: async () => [alice], getBalance: async () => 0n }
    const token = { methods: { balanceOf: () => ({ call: async () => large }) } }
    await initializeAccounts({ eth }, token)
    store.dispatch(actions.addToErc20TokenBalance('5'))
    expect(getAccountState(store.getState()).loading).toBe(false)
    expect(getCurrentAccount(store.getState()).ERC20TokenBalance).toBe(String(large + 5n))
  })

  it.each(['accounts', 'ether', 'token'])('stops loading after a failed %s query', async failed => {
    const failure = new Error('unavailable')
    const query = async name => {
      if (name === failed) throw failure
      return 0n
    }
    const eth = {
      getAccounts: callback => callback(failed === 'accounts' ? failure : null, [alice]),
      getBalance: () => query('ether'),
    }
    const token = { methods: { balanceOf: () => ({ call: () => query('token') }) } }
    const dispatch = vi.fn()
    await fetchAndDispatchAccountsWithBalances({ eth }, dispatch, token)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(accounts(undefined, dispatch.mock.lastCall[0])).toMatchObject({
      loading: false, error: failure.message,
    })
  })
})

describe('TopicPoll', () => {
  it('joins once before concurrent sends and waits for delivery of both the poll and vote', async () => {
    const join = Promise.withResolvers()
    const delivery = Promise.withResolvers()
    const client = { joinChat: vi.fn(() => join.promise), sendGroupMessage: vi.fn(() => delivery.promise) }
    const polls = new TopicPoll(client)
    const data = { question: 'Which day?', options: ['Monday', 'Tuesday'] }
    const sent = vi.fn()
    const creation = polls.create('dates', data).then(id => { sent(); return id })
    const joining = polls.checkTopic('dates')
    expect(client.sendGroupMessage).not.toHaveBeenCalled()
    join.resolve()
    await joining
    expect(sent).not.toHaveBeenCalled()
    expect(client.sendGroupMessage).toHaveBeenCalledTimes(1)
    delivery.resolve()
    const id = await creation
    const [topic, text] = client.sendGroupMessage.mock.calls[0]
    const poll = JSON.parse(text)
    expect(topic).toBe('dates')
    expect(poll).toMatchObject({ data, pollId: id })
    expect(id).toMatch(/^0x[0-9a-f]{64}$/)
    expect(id).toBe(polls.getPollId(poll.timestamp, polls.getDataHash(poll.data)))
    await polls.vote(topic, id, 0)
    expect(JSON.parse(client.sendGroupMessage.mock.lastCall[1])).toEqual({ pollId: id, vote: 0 })
    expect(client.joinChat).toHaveBeenCalledTimes(1)
  })

  it('retries a failed join and reports a failed vote delivery', async () => {
    const client = {
      joinChat: vi.fn().mockRejectedValueOnce(new Error('join failed')).mockResolvedValue(undefined),
      sendGroupMessage: vi.fn().mockRejectedValue(new Error('delivery failed')),
    }
    const polls = new TopicPoll(client)
    await expect(polls.create('chat', ['choice'])).rejects.toThrow('join failed')
    expect(client.sendGroupMessage).not.toHaveBeenCalled()
    await expect(polls.vote('chat', 'poll', 'yes')).rejects.toThrow('delivery failed')
    expect(client.joinChat).toHaveBeenCalledTimes(2)
  })
})
