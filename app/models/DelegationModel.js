import { isAddressEqual, parseEventLogs, toFunctionSelector, zeroAddress } from 'viem'
import { getBlock } from 'viem/actions'
import { unsupportedRead } from '../actions-ui/contracts.ts'
import delegation from '../../out/Delegation.sol/Delegation.json' with { type: 'json' }
import factory from '../../out/DelegationFactory.sol/DelegationFactory.json' with { type: 'json' }

const resetPreviewId = toFunctionSelector(delegation.abi.find(fn => fn.name === 'delegatedToAfterReset'))

export default class DelegationModel {
  constructor(address, connection) {
    this.address = address
    this.connection = connection
  }

  static async deploy(parent, controller, defaultDelegate, from, connection, onSend) {
    const parentAddress = parent?.address ?? parent?.options?.address ?? parent?._address ?? parent
    const args = [parentAddress || zeroAddress]
    if (controller || defaultDelegate) {
      args.push(controller || zeroAddress, defaultDelegate || zeroAddress)
    }

    const receipt = await connection.send({
      address: connection.factory,
      abi: factory.abi,
      functionName: 'createDelegation',
      args,
      account: from,
      onSend,
    })
    const [created] = parseEventLogs({
      abi: factory.abi,
      eventName: 'InstanceCreated',
      logs: receipt.logs.filter(log => isAddressEqual(log.address, connection.factory)),
    })
    if (!created || created.args.instance === zeroAddress) {
      throw new Error('No delegation instance in the factory receipt')
    }
    const model = new DelegationModel(created.args.instance, connection)
    model.receipt = receipt
    return model
  }

  createSubDelegationAsync(controller, defaultDelegate, from, onSend) {
    return DelegationModel.deploy(this, controller, defaultDelegate, from, this.connection, onSend)
  }

  delegate(from, to, onSend) {
    return this.connection.send({
      address: this.address,
      abi: delegation.abi,
      functionName: 'delegate',
      args: [to],
      account: from,
      onSend,
    })
  }

  read(functionName, args, blockNumber) {
    return this.connection.client.readContract({
      address: this.address,
      abi: delegation.abi,
      functionName,
      args,
      blockNumber,
    })
  }

  async getParent(blockNumber) {
    const address = await this.read('parentDelegation', [], blockNumber)
    return address === zeroAddress ? null : new DelegationModel(address, this.connection)
  }

  delegatedTo(who, blockNumber) {
    return this.read('delegatedTo', [who], blockNumber)
  }

  delegatedToAt(who, block) {
    return this.read('delegatedToAt', [who, BigInt(block)])
  }

  async firstHopAfterReset(who, blockNumber) {
    const supports = id => this.read('supportsInterface', [id], blockNumber)
    if (await supports('0x01ffc9a7').catch(unsupportedRead)) {
      // A permissive fallback could also return true as address(1) for any getter.
      if (await supports('0xffffffff')) return null
      // Only the explicit preview can account for successors added by the child.
      if (!await supports(resetPreviewId)) return null
      return this.read('delegatedToAfterReset', [who], blockNumber)
    }
    // Earlier deployments without ERC-165 inherited the parent's link unchanged.
    const parent = await this.getParent(blockNumber).catch(unsupportedRead)
    if (parent === undefined) return null
    return parent ? parent.delegatedTo(who, blockNumber) : zeroAddress
  }

  async delegationOf(who, firstHop) {
    const chain = [who]
    const seen = new Set([who.toLowerCase()])
    if (firstHop !== zeroAddress && seen.has(firstHop?.toLowerCase())) return chain
    const { client } = this.connection
    const { number: blockNumber, hash } = await getBlock(client, { blockTag: 'latest' })
    if (blockNumber === null || !hash) throw new Error('Cannot verify the block for this delegation.')
    let next = firstHop
    if (next === undefined) {
      next = await this.delegatedTo(who, blockNumber)
    } else if (next === zeroAddress) {
      next = await this.firstHopAfterReset(who, blockNumber)
    }
    while (next !== null && !seen.has(next.toLowerCase())) {
      seen.add(next.toLowerCase())
      chain.push(next)
      next = await this.delegatedTo(next, blockNumber)
    }
    // A reorganization can replace the block without changing its height.
    if ((await getBlock(client, { blockNumber })).hash !== hash) {
      throw new Error('The chain reorganized while loading delegates. Try again.')
    }
    return next === null ? null : chain
  }
}
