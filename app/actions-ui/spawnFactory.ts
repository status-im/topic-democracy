import { parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { unsupportedRead } from './contracts.ts';

export const factoryAbi = parseAbi(['constructor(address source,address verifier,bytes32 imageId)', 'function base() view returns (address)', 'function controller() view returns (address)']);
const modelAbi = parseAbi(['function pinnedSource() view returns (address)', 'function enrollmentRequired() view returns (bool)',
  'function verifier() view returns (address)', 'function imageId() view returns (bytes32)']);
export type Settings = { source: Address; verifier: Address; imageId: Hex; enrolled: boolean };
type Snapshot = { address: Address; base: Address; controller?: Address; packed?: Settings };

export function sameSettings(a: Settings | undefined, b: Settings | undefined) {
  if (!a || !b) return a === b;
  return a.enrolled === b.enrolled && a.source.toLowerCase() === b.source.toLowerCase() &&
    a.verifier.toLowerCase() === b.verifier.toLowerCase() && a.imageId.toLowerCase() === b.imageId.toLowerCase();
}

// A factory address can stay constant while its controller changes the implementation for new proposals.
export async function readFactory(client: PublicClient, address: Address, blockNumber: bigint, previous?: Snapshot): Promise<Snapshot> {
  const query = { address, abi: factoryAbi, blockNumber };
  const [base, controller] = await Promise.all([
    client.readContract({ ...query, functionName: 'base' }),
    client.readContract({ ...query, functionName: 'controller' }).catch(unsupportedRead)
  ]);
  if (previous && previous.base !== base) throw Error('The factory implementation changed. Review the updated launch before submitting.');
  if (previous && previous.controller !== controller) throw Error('Factory control changed. Review the updated launch before submitting.');
  const model = { address: base, abi: modelAbi, blockNumber };
  const enrolled = await client.readContract({ ...model, functionName: 'enrollmentRequired' }).catch(unsupportedRead);
  let packed: Settings | undefined;
  if (enrolled !== undefined) {
    const [source, verifier, imageId] = await Promise.all([
      client.readContract({ ...model, functionName: 'pinnedSource' }),
      client.readContract({ ...model, functionName: 'verifier' }),
      client.readContract({ ...model, functionName: 'imageId' })
    ]);
    packed = { source, enrolled, verifier, imageId };
  }
  if (previous && !sameSettings(previous.packed, packed)) throw Error('The tally policy changed. Review the updated launch before submitting.');
  return { address, base, controller, packed };
}
