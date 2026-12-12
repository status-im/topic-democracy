import { zeroAddress, type Address } from 'viem';
import { same } from '../model.ts';

export const delegationLimit = 32;

export interface DelegationPath {
  hops: Address[];
  end: 'self' | 'unset' | 'cycle' | 'limit';
}

// This traces configured choices, not who cast a ballot. A zero hop reads the
// contract's default delegate. Only zero pointing to itself means no default.
export async function traceDelegation(holder: Address, next: (from: Address) => Promise<Address>): Promise<DelegationPath> {
  const hops = [holder];
  let from = holder;
  for (let i = 0; i < delegationLimit; i++) {
    const to = await next(from);
    if (same(to, from)) return { hops, end: to === zeroAddress ? 'unset' : 'self' };
    const seen = hops.some(entry => same(entry, to));
    hops.push(to);
    if (seen) return { hops, end: 'cycle' };
    from = to;
  }
  return { hops, end: 'limit' };
}
