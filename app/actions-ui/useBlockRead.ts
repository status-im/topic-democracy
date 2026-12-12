import { useEffect, useRef, useState } from 'react';
import { zeroHash, type Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import { explain } from './common.tsx';

type Head = { number: bigint; hash: Hex };
type Reader<T> = (block: bigint, previous?: T) => Promise<T>;

// Finish one canonical read even if the chain advances faster than the RPC.
// Coalesce intervening blocks into the newest one and discard work on reorgs.
export function useBlockRead<T>(read?: Reader<T>) {
  const { client, currentBlock, currentBlockHash, chainRevision } = useGovernance();
  const [snapshot, setSnapshot] = useState<{ read: Reader<T>; chainRevision: number; state?: T; error?: string }>();
  const [attempt, retry] = useState(0);
  const schedule = useRef<((head: Head) => void) | undefined>(undefined);

  useEffect(() => {
    if (!read) return;
    let active = true, busy = false;
    let queued: Head | undefined;
    let previous: T | undefined;
    const run = async (head: Head) => {
      if (busy) { queued = head; return; }
      busy = true;
      try {
        const state = await read(head.number, previous);
        if (!active) return;
        const block = await client.getBlock({ blockNumber: head.number });
        if (block.hash !== head.hash) throw Error('Chain reorganized during the lookup.');
        if (active) {
          previous = state;
          setSnapshot({ read, chainRevision, state });
        }
      } catch (error) {
        if (active) setSnapshot({ read, chainRevision, error: explain(error) });
      } finally {
        busy = false;
        if (active && queued) {
          const next = queued;
          queued = undefined;
          void run(next);
        }
      }
    };
    schedule.current = run;
    return () => { active = false; schedule.current = undefined; };
  }, [client, read, chainRevision]);

  useEffect(() => {
    if (currentBlockHash !== zeroHash) schedule.current?.({ number: currentBlock, hash: currentBlockHash });
  }, [client, read, chainRevision, currentBlock, currentBlockHash, attempt]);

  const current = snapshot && snapshot.read === read && snapshot.chainRevision === chainRevision ? snapshot : undefined;
  return { state: current?.state, error: current?.error, retry: () => retry(n => n + 1) };
}
