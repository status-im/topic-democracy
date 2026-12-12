import { useEffect, useRef, useState } from 'react';
import type { Address, Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { delegation } from './contracts.ts';

type Choices = Map<Address, Address | undefined>;
type Head = { block: bigint; hash: Hex };
type Snapshot = Head & { key: string; choices: Choices };

// One read per distinct contract and account. Finish a slow batch even if the
// chain advances, then catch up to the latest head instead of starving the list.
export function useDelegations(topics: TopicItem[], keepPrevious = false) {
  const { account, client, currentBlock, currentBlockHash, chainRevision, refresh } = useGovernance();
  const contracts = [...new Set(topics.flatMap(topic => [topic.approveDelegation, topic.vetoDelegation]))].sort().join(',');
  const key = [chainRevision, account, contracts].join(':');
  const [result, setResult] = useState<Snapshot>();
  const [unavailable, setUnavailable] = useState<Snapshot>();
  const request = useRef<(head: Head) => void>(() => {});

  useEffect(() => {
    setResult(undefined);
    setUnavailable(undefined);
    if (!account || !contracts) return;
    const addresses = contracts.split(',') as Address[];
    let active = true;
    let queued: { head: Head; previous?: Choices } | undefined;
    let retry: number | undefined;
    let failedHash: Hex | undefined;
    let busy = false;
    async function read(head: Head, owner: Address, previous?: Choices) {
      const choices: Choices = new Map(previous);
      let cursor = 0;
      async function worker() {
        while (active && cursor < addresses.length) {
          const address = addresses[cursor++];
          if (choices.get(address) !== undefined) continue;
          const choice = await client.readContract({
            abi: delegation, address, functionName: 'delegatedToAt', args: [owner, head.block], blockNumber: head.block,
          }).catch(() => undefined);
          choices.set(address, choice);
        }
      }
      await Promise.all(Array.from({ length: Math.min(addresses.length, 4) }, worker));
      if (!active) return;
      // Even the first batch can span a reorganization between two numbered reads.
      const block = await client.getBlock({ blockNumber: head.block }).catch(() => undefined);
      if (!active) return;
      if (!block) {
        // Keep any verified snapshot. Without one, show unavailable choices until the RPC recovers.
        setUnavailable({ key, ...head, choices: new Map(addresses.map(address => [address, undefined])) });
        if (!queued) retry = window.setTimeout(() => enqueue(head, previous), failedHash === head.hash ? 30_000 : 2000);
        failedHash = head.hash;
        return;
      }
      failedHash = undefined;
      setUnavailable(undefined);
      if (block.hash !== head.hash) {
        setResult(undefined);
        refresh();
        return;
      }
      setResult({ key, choices, ...head });
      // Give missing choices one more chance on a stationary chain. New heads take priority.
      if (!previous && !queued && [...choices.values()].includes(undefined)) {
        retry = window.setTimeout(() => enqueue(head, choices), 2000);
      }
    }
    const enqueue = async (head: Head, previous?: Choices) => {
      window.clearTimeout(retry);
      queued = { head, previous };
      if (busy) return;
      busy = true;
      while (active && queued) {
        const next = queued;
        queued = undefined;
        await read(next.head, account, next.previous);
      }
      busy = false;
    };
    request.current = enqueue;
    return () => { active = false; window.clearTimeout(retry); request.current = () => {}; };
  }, [account, client, contracts, key, refresh]);

  useEffect(() => {
    request.current({ block: currentBlock, hash: currentBlockHash });
  }, [client, key, currentBlock, currentBlockHash]);

  const available = result?.key === key &&
    (result.hash === currentBlockHash || (keepPrevious && result.block < currentBlock));
  const failed = unavailable?.key === key && unavailable.hash === currentBlockHash;
  return {
    choices: available ? result.choices : failed ? unavailable.choices : new Map<Address, Address | undefined>(),
    block: available ? result.block : undefined,
    loading: !!account && !!contracts && !available && !failed,
  };
}
