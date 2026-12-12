import { describe, expect, it, vi } from 'vitest'
import { ContractFunctionZeroDataError, encodeAbiParameters, toEventSelector, toHex, zeroAddress } from 'viem'
import DelegationModel from '../../app/models/DelegationModel.js'
import { fetchAndDispatchAccountsWithBalances } from '../../app/actions/accounts.js'
import store from '../../app/store/configureStore.js'
import initializeAccounts from '../../app/store/init.js'
import accounts, { actions, getAccountState, getCurrentAccount } from '../../app/reducers/accounts.js'
import TopicPoll from '../../topicPoll.js'

const [alice, bob, dana, parent, child, factory] = ['a', 'b', 'd', '1', '2', '3']
  .map(digit => '0x' + digit.repeat(40))

describe('DelegationModel', () => {
  const block = number => ({ number: toHex(number), hash: toHex(number, { size: 32 }) })
  const modelFor = (readContract, request = async () => block(10n)) =>
    new DelegationModel(child, { client: { readContract, request } })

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

  it('uses the parent getter for resets on older deployments, then follows the child until a cycle', async () => {
    const readContract = vi.fn(async ({ abi, address, functionName, args }) => {
      expect(abi.some(entry => entry.name === functionName)).toBe(true)
      if (functionName === 'supportsInterface') throw new ContractFunctionZeroDataError({ functionName })
      if (functionName === 'parentDelegation') return parent
      if (functionName === 'delegatedToAt') return bob
      if (address === parent && args[0] === alice) return bob
      if (address === child && args[0] === bob) return dana
      return alice
    })
    const model = modelFor(readContract)
    expect(await model.delegationOf(alice, zeroAddress)).toEqual([alice, bob, dana])
    expect(await model.delegationOf(alice)).toEqual([alice])
    expect(await model.delegatedToAt(alice, 10)).toBe(bob)
    expect(readContract.mock.lastCall[0].args).toEqual([alice, 10n])
    readContract.mockClear()
    expect(await model.delegationOf(alice, alice)).toEqual([alice])
    expect(readContract).not.toHaveBeenCalled()
  })

  it('reads the legacy parent and every hop at the start of each reset preview', async () => {
    let head = 10n
    const replacement = '0x' + '4'.repeat(40)
    const readContract = vi.fn(async ({ address, functionName, args, blockNumber = head }) => {
      if (functionName === 'supportsInterface') {
        head++
        throw new ContractFunctionZeroDataError({ functionName })
      }
      if (functionName === 'parentDelegation') return blockNumber === 10n ? parent : replacement
      if (address === parent) return bob
      if (address === replacement) return blockNumber === 11n ? dana : alice
      return args[0]
    })
    const model = modelFor(readContract, async ({ params: [at] }) => block(at === 'latest' ? head : BigInt(at)))
    expect(await model.delegationOf(alice, zeroAddress)).toEqual([alice, bob])
    for (const [call] of readContract.mock.calls) expect(call.blockNumber).toBe(10n)
    readContract.mockClear()
    expect(await model.delegationOf(alice, zeroAddress)).toEqual([alice, dana])
    for (const [call] of readContract.mock.calls) expect(call.blockNumber).toBe(11n)
  })

  it('rejects a reset without a preview if the block changed during interface detection', async () => {
    const request = vi.fn().mockResolvedValueOnce(block(10n))
      .mockResolvedValueOnce({ ...block(10n), hash: block(11n).hash })
    const model = modelFor(async () => true, request)
    await expect(model.delegationOf(alice, zeroAddress)).rejects.toThrow(/reorganized/i)
    expect(request.mock.calls.map(([call]) => call.params)).toEqual([['latest', false], ['0xa', false]])
  })

  it('propagates a failed block lookup but does not need a block for self-delegation', async () => {
    const failure = new Error('RPC unavailable')
    const request = vi.fn().mockRejectedValue(failure)
    const model = modelFor(vi.fn(), request)
    expect(await model.delegationOf(alice, alice)).toEqual([alice])
    expect(request).not.toHaveBeenCalled()
    await expect(model.delegationOf(alice, zeroAddress)).rejects.toBe(failure)
  })

  it('allows resetting a plain delegation without a parent getter or preview', async () => {
    const readContract = vi.fn(async ({ functionName }) => { throw new ContractFunctionZeroDataError({ functionName }) })
    const model = modelFor(readContract)
    expect(await model.delegationOf(alice, zeroAddress)).toBeNull()
    expect(readContract.mock.calls.map(([call]) => call.functionName)).toEqual(['supportsInterface', 'parentDelegation'])
  })

  it('rejects a permissive fallback before it can invent a delegate during reset', async () => {
    const readContract = vi.fn(async ({ functionName }) =>
      functionName === 'supportsInterface' ? true : '0x0000000000000000000000000000000000000001')
    const model = modelFor(readContract)
    expect(await model.delegationOf(alice, zeroAddress)).toBeNull()
    expect(readContract.mock.calls.map(([call]) => [call.functionName, ...call.args])).toEqual([
      ['supportsInterface', '0x01ffc9a7'], ['supportsInterface', '0xffffffff'],
    ])
  })

  it('does not substitute a parent link for a failed reset preview on a current deployment', async () => {
    const readContract = vi.fn(async ({ functionName, args }) => {
      if (functionName === 'supportsInterface') return args[0] !== '0xffffffff'
      if (functionName === 'delegatedToAfterReset') throw new ContractFunctionZeroDataError({ functionName })
      return zeroAddress
    })
    const model = modelFor(readContract)
    await expect(model.delegationOf(alice, zeroAddress)).rejects.toThrow(ContractFunctionZeroDataError)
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
    expect(id).toBe(polls.getPollId(poll.timestamp, polls.getDataHash(poll.data), poll.nonce))
    await polls.vote(topic, id, 0)
    expect(JSON.parse(client.sendGroupMessage.mock.lastCall[1])).toEqual({ pollId: id, vote: 0 })
    expect(client.joinChat).toHaveBeenCalledTimes(1)
  })

  it('keeps identical polls created in the same millisecond independently addressable', async () => {
    const messages = []
    const polls = new TopicPoll({
      joinChat: async () => {},
      sendGroupMessage: async (_topic, text) => messages.push(JSON.parse(text)),
    })
    const data = { question: 'Which day?', options: ['Monday', 'Tuesday'] }
    const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
    const [first, second] = await Promise.all([
      polls.create('dates', data),
      polls.create('dates', data),
    ]).finally(() => now.mockRestore())

    expect(first).not.toBe(second)
    expect(messages).toHaveLength(2)
    expect(messages.map(poll => poll.pollId)).toEqual(expect.arrayContaining([first, second]))
    expect(messages[0].nonce).not.toBe(messages[1].nonce)
    for (const poll of messages) {
      expect(poll).toMatchObject({ timestamp: 1700000000000, data })
      expect(poll.nonce).toMatch(/^0x[0-9a-f]{64}$/)
      expect(poll.pollId).toBe(polls.getPollId(poll.timestamp, polls.getDataHash(poll.data), poll.nonce))
    }

    await polls.vote('dates', first, 0)
    await polls.vote('dates', second, 1)
    expect(messages.slice(2)).toEqual([{ pollId: first, vote: 0 }, { pollId: second, vote: 1 }])
  })

  it('recomputes IDs for older poll messages without a nonce', () => {
    const polls = new TopicPoll()
    expect(polls.getPollId(1700000000000, polls.getDataHash(['yes', 'no'])))
      .toBe('0xe813a78b0c5a820916823a21b98ed0c56066fdf11980623b4b6815113ed9bd44')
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
