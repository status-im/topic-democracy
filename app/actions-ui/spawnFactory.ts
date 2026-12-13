import { parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateAbi, readPrivateImage } from './privateInbox.ts';
import { unsupportedRead } from './contracts.ts';
import { readDisputePolicy, type DisputePolicy } from './optimistic.ts';

export const factoryAbi = parseAbi(['constructor(address source,address verifier,bytes32 imageId)', 'function base() view returns (address)', 'function controller() view returns (address)']);
const modelAbi = parseAbi(['function pinnedSource() view returns (address)', 'function enrollmentRequired() view returns (bool)',
  'function verifier() view returns (address)', 'function imageId() view returns (bytes32)']);
const batchAbi = parseAbi(['function batchImageId() view returns(bytes32)']);
type PrivatePolicy = { batchImageId?: Hex; admissionImageId: Hex; coordinator: Address };
export type Settings = { privatePolicy?: PrivatePolicy; source: Address; verifier: Address; imageId: Hex; enrolled: boolean };
type Snapshot = { address: Address; base: Address; controller?: Address; packed?: Settings; dispute?: DisputePolicy };

export function sameSettings(a: Settings | undefined, b: Settings | undefined) {
  if (!a || !b) return a === b;
  const left = a.privatePolicy, right = b.privatePolicy;
  if (left?.coordinator !== right?.coordinator || left?.admissionImageId.toLowerCase() !== right?.admissionImageId.toLowerCase() ||
      left?.batchImageId?.toLowerCase() !== right?.batchImageId?.toLowerCase()) return false;
  return a.enrolled === b.enrolled && a.source.toLowerCase() === b.source.toLowerCase() &&
    a.verifier.toLowerCase() === b.verifier.toLowerCase() && a.imageId.toLowerCase() === b.imageId.toLowerCase();
}

export function sameDispute(a: DisputePolicy | undefined, b: DisputePolicy | undefined) {
  if (!a || !b) return a === b;
  return a.collateral.toLowerCase() === b.collateral.toLowerCase() && a.treasury.toLowerCase() === b.treasury.toLowerCase() &&
    a.assertionBond === b.assertionBond && a.challengeBond === b.challengeBond &&
    a.reviewBlocks === b.reviewBlocks && a.responseBlocks === b.responseBlocks;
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
  let dispute: DisputePolicy | undefined;
  if (enrolled !== undefined) {
    // Read the implementation's immutable policy even for default and manually entered factories.
    const [source, verifier, imageId, policy, admissionImageId] = await Promise.all([
      client.readContract({ ...model, functionName: 'pinnedSource' }),
      client.readContract({ ...model, functionName: 'verifier' }),
      client.readContract({ ...model, functionName: 'imageId' }),
      readDisputePolicy(client, base, blockNumber), readPrivateImage(client, base, blockNumber)
    ]);
    packed = { source, enrolled, verifier, imageId };
    if (admissionImageId) {
      const [coordinator, batchImageId] = await Promise.all([
        client.readContract({ ...model, abi: privateAbi, functionName: 'coordinator' }),
        client.readContract({ ...model, abi: batchAbi, functionName: 'batchImageId' }).catch(unsupportedRead)
      ]);
      packed.privatePolicy = { coordinator, admissionImageId, batchImageId };
    }
    dispute = policy;
  }
  if (previous && !sameSettings(previous.packed, packed)) throw Error('The tally policy changed. Review the updated launch before submitting.');
  if (previous && !sameDispute(previous.dispute, dispute)) throw Error('The dispute policy changed. Review the updated launch before submitting.');
  return { address, base, controller, packed, dispute };
}
