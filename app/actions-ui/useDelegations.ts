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
  const { account, client, currentBlock, currentBlockHash } = useGovernance();
  const contracts = [...new Set(topics.flatMap(topic => [topic.approveDelegation, topic.vetoDelegation]))].sort().join(',');
  const key = [account, contracts].join(':');
  const [result, setResult] = useState<Snapshot>();
  const request = useRef<(head: Head) => void>(() => {});

  useEffect(() => {
    setResult(undefined);
    if (!account || !contracts) return;
    const addresses = contracts.split(',') as Address[];
    let active = true;
    let queued: Head | undefined;
    let busy = false;
    async function read(head: Head, owner: Address) {
      const choices: Choices = new Map();
      let cursor = 0;
      async function worker() {
        while (active && cursor < addresses.length) {
          const address = addresses[cursor++];
          const choice = await client.readContract({
            abi: delegation, address, functionName: 'delegatedToAt', args: [owner, head.block], blockNumber: head.block,
          }).catch(() => undefined);
          choices.set(address, choice);
        }
      }
      await Promise.all(Array.from({ length: Math.min(addresses.length, 4) }, worker));
      if (active) setResult({ key, choices, ...head });
    }
    request.current = async head => {
      queued = head;
      if (busy) return;
      busy = true;
      while (active && queued) {
        const next = queued;
        queued = undefined;
        await read(next, account);
      }
      busy = false;
    };
    return () => { active = false; request.current = () => {}; };
  }, [account, client, contracts, key]);

  useEffect(() => {
    request.current({ block: currentBlock, hash: currentBlockHash });
  }, [client, key, currentBlock, currentBlockHash]);

  const available = result?.key === key &&
    (result.hash === currentBlockHash || (keepPrevious && result.block < currentBlock));
  return {
    choices: available ? result.choices : new Map<Address, Address | undefined>(),
    block: available ? result.block : undefined,
    loading: !!account && !!contracts && !available,
  };
}
