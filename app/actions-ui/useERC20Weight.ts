import { useEffect, useState } from 'react';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import { readERC20Source } from './erc20Proof.ts';

export function useERC20Weight(source?: Address) {
  const { client } = useGovernance();
  const [data, setData] = useState<{ source: Address; layout: Awaited<ReturnType<typeof readERC20Source>> }>();
  useEffect(() => {
    let active = true;
    setData(undefined);
    if (source) {
      client.getBlockNumber().then(block => readERC20Source(client, source, block))
        .then(layout => { if (active) setData({ source, layout }); }, () => {});
    }
    return () => { active = false; };
  }, [client, source]);
  return source && data?.source === source ? data.layout : undefined;
}
