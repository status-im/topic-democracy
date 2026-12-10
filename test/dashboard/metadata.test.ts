import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { zeroAddress, zeroHash } from 'viem';
import { DirectoryMetadata } from '../../app/metadata.ts';
import type { DemocracyItem, Directory } from '../../app/model.ts';

test('slow content cannot block other records or restore metadata from an orphaned launch', async () => {
  const digest = ('0x' + 'a'.repeat(64)) as `0x${string}`;
  const first: DemocracyItem = { address: zeroAddress, parent: zeroAddress, parentTopic: zeroHash, title: 'First', digest };
  const slow: DemocracyItem = { ...first, address: '0x0000000000000000000000000000000000000001', title: 'Slow' };
  const directory = (...democracies: DemocracyItem[]): Directory => ({ democracies, topics: [], proposals: [] });
  let displayed = directory(), available = false;
  let release = () => {};
  const oldResponse = new Promise<void>(resolve => { release = resolve; });
  const metadata = new DirectoryMetadata({
    async enrich(item) {
      if (item.title === 'Slow') await oldResponse;
      if (item.title === 'Replacement' && !available) return { ...item, metadataError: 'Offline' };
      return { ...item, title: item.title + ' verified' };
    },
  }, snapshot => { displayed = snapshot; });
  metadata.update(directory(slow, first), false);
  await tick();
  assert.deepEqual(displayed.democracies.map(d => d.title), ['Slow', 'First verified']);
  metadata.update(directory({ ...slow, title: 'Replacement' }), false);
  release();
  await tick();
  assert.equal(displayed.democracies[0].metadataError, 'Offline');
  available = true;
  metadata.retry(true);
  await tick();
  assert.equal(displayed.democracies[0].title, 'Replacement verified');
});
