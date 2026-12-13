import { useEffect, useRef, useState } from 'react';
import { zeroHash, type Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import { explain } from './common.tsx';

type Head = { number: bigint; hash: Hex };
type Reader<T> = (block: bigint, previous?: T) => Promise<T>;
type ReadOptions<T> = { maxInFlight?: 1 | 2; isComplete?: (state: T) => boolean };

// Coalesce excess blocks into the newest one. A late response must never
// replace more recent data, including after a retry at the same height.
export function useBlockRead<T>(read?: Reader<T>, { maxInFlight = 1, isComplete }: ReadOptions<T> = {}) {
  const { client, currentBlock, currentBlockHash, chainRevision } = useGovernance();
  const [snapshot, setSnapshot] = useState<{ read: Reader<T>; chainRevision: number; state?: T; error?: string }>();
  const [attempt, retry] = useState(0);
  const schedule = useRef<((head: Head) => void) | undefined>(undefined);

  useEffect(() => {
    if (!read) return;
    let active = true;
    let inFlight = 0, started = 0, applied = 0;
    let queued: Head | undefined;
    let previous: T | undefined;
    const run = async (head: Head) => {
      if (previous !== undefined && isComplete?.(previous)) return;
      if (inFlight === maxInFlight) { queued = head; return; }
      inFlight++;
      const request = ++started;
      try {
        const state = await read(head.number, previous);
        if (!active || request < applied) return;
        const block = await client.getBlock({ blockNumber: head.number });
        if (block.hash !== head.hash) throw Error('Chain reorganized during the lookup.');
        if (active && request > applied) {
          applied = request;
          previous = state;
          setSnapshot({ read, chainRevision, state });
        }
      } catch (error) {
        // An older failure must not hide known voting rules while a newer read is in flight.
        if (active && request === started && !queued) {
          applied = request;
          setSnapshot({ read, chainRevision, error: explain(error) });
        }
      } finally {
        inFlight--;
        if (active && queued) {
          const next = queued;
          queued = undefined;
          void run(next);
        }
      }
    };
    schedule.current = run;
    return () => { active = false; schedule.current = undefined; };
  }, [client, read, chainRevision, maxInFlight, isComplete]);

  useEffect(() => {
    if (currentBlockHash !== zeroHash) schedule.current?.({ number: currentBlock, hash: currentBlockHash });
  }, [client, read, chainRevision, currentBlock, currentBlockHash, attempt, maxInFlight, isComplete]);

  const current = snapshot && snapshot.read === read && snapshot.chainRevision === chainRevision ? snapshot : undefined;
  return { state: current?.state, error: current?.error, retry: () => retry(n => n + 1) };
}
