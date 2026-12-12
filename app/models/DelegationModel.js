import { isAddressEqual, parseEventLogs, toFunctionSelector, toHex, zeroAddress } from 'viem'
import { unsupportedRead } from '../actions-ui/contracts.ts'
import delegation from '../../out/Delegation.sol/Delegation.json' with { type: 'json' }
import factory from '../../out/DelegationFactory.sol/DelegationFactory.json' with { type: 'json' }

const defaultChainId = toHex(
  BigInt(toFunctionSelector('delegationStepAt(address,uint256)')) ^ BigInt(toFunctionSelector('isDefaultAt(address,uint256)')),
  { size: 4 },
)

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

  read(functionName, ...args) {
    return this.connection.client.readContract({
      address: this.address,
      abi: delegation.abi,
      functionName,
      args,
    })
  }

  async getParent() {
    if (this.parent === undefined) {
      const address = await this.read('parentDelegation')
      this.parent = address === zeroAddress ? null : new DelegationModel(address, this.connection)
    }
    return this.parent
  }

  delegatedTo(who) {
    return this.read('delegatedTo', who)
  }

  delegatedToAt(who, block) {
    return this.read('delegatedToAt', who, BigInt(block))
  }

  async delegationOf(who, firstHop) {
    const chain = [who]
    const seen = new Set([who.toLowerCase()])
    let next = firstHop
    if (next === undefined) {
      next = await this.delegatedTo(who)
    } else if (next === zeroAddress) {
      // An inherited default can acquire a successor in the child itself.
      if (await this.read('supportsInterface', defaultChainId).catch(unsupportedRead)) {
        next = await this.read('delegatedToAfterReset', who)
      } else {
        // Earlier deployments inherited the parent's link unchanged.
        const parent = await this.getParent()
        next = parent ? await parent.delegatedTo(who) : zeroAddress
      }
    }
    while (!seen.has(next.toLowerCase())) {
      seen.add(next.toLowerCase())
      chain.push(next)
      next = await this.delegatedTo(next)
    }
    return chain
  }
}
