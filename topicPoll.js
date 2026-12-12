import { bytesToHex, encodePacked, keccak256, stringToHex } from 'viem'

/**
 * @author Ricardo Guilherme Schmidt (Status Research & Development GmbH)
 * Supply a connected chat client with joinChat(topic) and sendGroupMessage(topic, text).
 * create(topic, data) accepts JSON poll data such as { question, options } and returns
 * the poll ID for vote(topic, pollId, answer). The answer must also be JSON data.
 */
export default class TopicPoll {
  constructor(client) {
    this.client = client
    this.topics = new Map()
  }

  async create(topic, data) {
    const timestamp = Date.now()
    const nonce = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)))
    const pollId = this.getPollId(timestamp, this.getDataHash(data), nonce)
    await this.topicSend(topic, JSON.stringify({ pollId, timestamp, nonce, data }))
    return pollId
  }

  async vote(topic, pollId, vote) {
    await this.topicSend(topic, JSON.stringify({ pollId, vote }))
  }

  getDataHash(pollData) {
    return keccak256(stringToHex(JSON.stringify(pollData)))
  }

  getPollId(timestamp, dataHash, nonce) {
    // Older chat messages used only the timestamp and data hash.
    if (nonce === undefined) {
      return keccak256(encodePacked(['uint256', 'bytes32'], [BigInt(timestamp), dataHash]))
    }
    return keccak256(encodePacked(['uint256', 'bytes32', 'bytes32'], [BigInt(timestamp), dataHash, nonce]))
  }

  async checkTopic(topic) {
    if (this.topics.has(topic)) return this.topics.get(topic)
    // Concurrent sends share the join. A failed join can be retried.
    const join = this.client.joinChat(topic)
    this.topics.set(topic, join)
    try {
      await join
    } catch (error) {
      this.topics.delete(topic)
      throw error
    }
  }

  async topicSend(topic, text) {
    await this.checkTopic(topic)
    await this.client.sendGroupMessage(topic, text)
  }
}
