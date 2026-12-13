import { zeroHash } from 'viem';
import type { GovernanceIndex } from './directory.ts';
import type { DemocracyItem, Directory, ProposalItem, TopicItem } from './model.ts';
import { emptyDirectory, same } from './model.ts';

type Item = DemocracyItem | TopicItem | ProposalItem;
function identity(item: Item) {
  if ('approval' in item) return 'proposal/' + item.democracy + '/' + item.approval;
  if ('id' in item) return 'topic/' + item.democracy + '/' + item.id;
  return 'democracy/' + item.address;
}
/** Join content to its canonical creation event. Slow gateways must not hold up unrelated records. */
export class DirectoryMetadata {
  private current: Directory = emptyDirectory;
  private cache = new Map<string, { item: Item; retryAfter: number }>();
  private pending = new Set<string>();
  private epoch = 0;
  private queue: Item[] = [];
  private active = 0;
  constructor(privateIndex: Pick<GovernanceIndex, 'enrich'>, onChange: (directory: Directory) => void) {
    this.index = privateIndex; this.onChange = onChange;
  }
  private index: Pick<GovernanceIndex, 'enrich'>;
  private onChange: (directory: Directory) => void;
  reset() {
    ++this.epoch; this.cache.clear(); this.pending.clear(); this.queue = []; this.current = emptyDirectory;
  }
  update(data: Directory, continued: boolean) {
    if (!continued) this.reset();
    this.current = data; this.render(); this.retry();
  }
  retry(force = false) {
    for (const list of Object.values(this.current) as Item[][]) for (const item of list) {
      if (item.digest === zeroHash) continue;
      const key = identity(item), cached = this.cache.get(key);
      if (this.pending.has(key) || cached && (!cached.item.metadataError || !force && cached.retryAfter > Date.now())) continue;
      this.pending.add(key); this.queue.push(item);
    }
    this.pump();
  }
  private pump() {
    while (this.active < 8 && this.queue.length) {
      const item = this.queue.shift()!, epoch = this.epoch, key = identity(item);
      ++this.active;
      const kind = 'approval' in item ? 'proposal' : 'id' in item ? 'topic' : 'democracy';
      void this.index.enrich(item, kind).then(result => {
        if (this.epoch !== epoch) return;
        this.cache.set(key, { item: result, retryAfter: Date.now() + 30_000 });
        this.render();
      }).finally(() => {
        if (this.epoch === epoch) this.pending.delete(key);
        --this.active; this.pump();
      });
    }
  }
  private render() {
    const merge = <T extends Item>(item: T): T => {
      const cached = this.cache.get(identity(item))?.item;
      if (!cached || item.digest !== cached.digest) return item;
      const proposal = 'approval' in item && 'approval' in cached ? {
        verified: cached.verified && (!item.action || !!cached.action &&
          same(item.action.destination, cached.action.destination) && same(item.action.data, cached.action.data)),
        action: item.action && cached.verified && cached.action?.signature &&
          same(item.action.destination, cached.action.destination) && same(item.action.data, cached.action.data)
          ? { ...item.action, signature: cached.action.signature } : item.action ?? cached.action
      } : {};
      return { ...item, title: cached.title, manifest: cached.manifest, metadataError: cached.metadataError, ...proposal };
    };
    this.onChange({ democracies: this.current.democracies.map(merge), topics: this.current.topics.map(merge), proposals: this.current.proposals.map(merge) });
  }
}
