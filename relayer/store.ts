import { DatabaseSync } from 'node:sqlite';
import { getAddress, type Address, type Hex } from 'viem';
import { privateBatchId, privateRelayId } from '../utils/privateEnvelope.ts';
import { leafFor, type SignedBallot } from '../app/actions-ui/ballotFiles.ts';
export { leafFor as ballotId } from '../app/actions-ui/ballotFiles.ts';

export type RelayStatus = {
  id: Hex;
  track: Address;
  state: 'queued' | 'submitted' | 'confirmed' | 'expired' | 'failed';
  transactionHash?: Hex;
  batch?: string;
  record?: number;
  index?: string;
  indices?: string[];
  count?: number;
  error?: string;
};
export type RelayEntry = { id: Hex; vote: SignedBallot };
export type RelayPending = { hash: Hex; raw: Hex; track: Address; ids: Hex[]; repair?: Hex };
export class QueueFullError extends Error {
  constructor(message = 'The relayer queue is full.') { super(message); }
}

export class RelayStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
      // Preserve pending raw transactions and queue order when upgrading a public-ballot database.
      const legacy = this.db.prepare("SELECT name FROM pragma_table_info('ballots') WHERE name='voter'").get();
      if (legacy) this.db.exec('ALTER TABLE ballots RENAME TO legacy_ballots');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS binding (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), chain_id INTEGER NOT NULL, signer TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ballots (
          id TEXT NOT NULL UNIQUE, chain_id INTEGER NOT NULL, track TEXT NOT NULL,
          format TEXT NOT NULL CHECK(format IN ('public', 'private')), payload TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','submitted','confirmed','expired','failed')),
          tx_hash TEXT, ordinal INTEGER, batch TEXT, error TEXT
        );
      `);
      if (legacy) this.db.exec(`
        INSERT INTO ballots (rowid,id,chain_id,track,format,payload,state,tx_hash,ordinal,batch,error)
        SELECT rowid,id,chain_id,track,'public',json_object('voter',voter,'choice',choice,'signature',signature),state,tx_hash,ordinal,batch,error FROM legacy_ballots;
        DROP TABLE legacy_ballots;
      `);
      if (!this.db.prepare("SELECT name FROM pragma_table_info('ballots') WHERE name='private_indices'").get()) {
        this.db.exec('ALTER TABLE ballots ADD COLUMN private_indices TEXT');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS track_queue ON ballots (chain_id, track, state);
        CREATE INDEX IF NOT EXISTS batch_records ON ballots (tx_hash, ordinal) WHERE tx_hash IS NOT NULL;
        CREATE TABLE IF NOT EXISTS track_usage (
          chain_id INTEGER NOT NULL, track TEXT NOT NULL, admitted INTEGER NOT NULL, outstanding INTEGER NOT NULL,
          PRIMARY KEY (chain_id, track)
        );
        CREATE TABLE IF NOT EXISTS observed_tracks (
          chain_id INTEGER NOT NULL, track TEXT NOT NULL, height INTEGER NOT NULL,
          PRIMARY KEY (chain_id, track)
        );
        CREATE TABLE IF NOT EXISTS missing_tracks (
          chain_id INTEGER NOT NULL, track TEXT NOT NULL, height INTEGER NOT NULL, block_hash TEXT NOT NULL,
          PRIMARY KEY (chain_id, track)
        );
        CREATE TRIGGER IF NOT EXISTS count_admission AFTER INSERT ON ballots BEGIN
          INSERT INTO track_usage VALUES (new.chain_id, new.track, coalesce(json_array_length(new.payload, '$.envelopes'),1), coalesce(json_array_length(new.payload, '$.envelopes'),1))
            ON CONFLICT(chain_id,track) DO UPDATE SET admitted=admitted+excluded.admitted, outstanding=outstanding+excluded.outstanding;
        END;
        CREATE TRIGGER IF NOT EXISTS count_completion AFTER UPDATE OF state ON ballots
        WHEN old.state IN ('queued','submitted') AND new.state IN ('confirmed','failed','expired') BEGIN
          UPDATE track_usage SET outstanding=outstanding-coalesce(json_array_length(old.payload, '$.envelopes'),1) WHERE chain_id=new.chain_id AND track=new.track;
        END;
        CREATE TABLE IF NOT EXISTS outbox (
          chain_id INTEGER PRIMARY KEY, track TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, raw TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reservations (chain_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS inclusions (
          hash TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, track TEXT NOT NULL, raw TEXT NOT NULL,
          height INTEGER, block_hash TEXT, repair TEXT
        );
        CREATE INDEX IF NOT EXISTS inclusion_blocks ON inclusions(chain_id, block_hash);
        CREATE TABLE IF NOT EXISTS observed_blocks (
          revision INTEGER PRIMARY KEY AUTOINCREMENT, chain_id INTEGER NOT NULL, height INTEGER NOT NULL,
          block_hash TEXT NOT NULL, UNIQUE(chain_id,block_hash)
        );
        CREATE INDEX IF NOT EXISTS observed_heights ON observed_blocks(chain_id, height);
        CREATE INDEX IF NOT EXISTS observed_revisions ON observed_blocks(chain_id, revision);
        CREATE TABLE IF NOT EXISTS ballot_expiries (
          id TEXT PRIMARY KEY, revision INTEGER NOT NULL REFERENCES observed_blocks(revision) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS expiry_blocks ON ballot_expiries(revision);
        INSERT INTO observed_blocks (chain_id,height,block_hash)
          SELECT DISTINCT chain_id,height,block_hash FROM inclusions i WHERE height IS NOT NULL AND
          NOT EXISTS (SELECT 1 FROM observed_blocks b WHERE b.chain_id=i.chain_id AND b.block_hash=i.block_hash);
        CREATE TRIGGER IF NOT EXISTS count_reopened AFTER UPDATE OF state ON ballots
        WHEN old.state IN ('confirmed','failed') AND new.state = 'submitted' BEGIN
          UPDATE track_usage SET outstanding=outstanding+coalesce(json_array_length(new.payload, '$.envelopes'),1) WHERE chain_id=new.chain_id AND track=new.track;
        END;
        CREATE TRIGGER IF NOT EXISTS count_requeued AFTER UPDATE OF state ON ballots
        WHEN old.state = 'expired' AND new.state = 'queued' BEGIN
          UPDATE track_usage SET outstanding=outstanding+coalesce(json_array_length(new.payload, '$.envelopes'),1) WHERE chain_id=new.chain_id AND track=new.track;
        END;
        COMMIT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  // Take the writer lock before checking queue capacity or reserving the sponsor's next transaction.
  private write<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  bind(chainId: number, signer: Address) {
    const address = getAddress(signer);
    this.write(() => {
      this.db.prepare('INSERT INTO binding VALUES (1, ?, ?) ON CONFLICT(singleton) DO NOTHING').run(chainId, address);
      const row = this.db.prepare('SELECT chain_id, signer FROM binding WHERE singleton = 1').get()!;
      if (row.chain_id !== chainId || row.signer !== address) throw Error('This queue belongs to a different chain or sponsor.');
    });
  }

  enqueue(chainId: number, track: Address, votes: readonly SignedBallot[], limit: number,
    trackLimit = Number.MAX_SAFE_INTEGER): { ids: Hex[] } {
    const rows = votes.map(vote => ({ id: leafFor(chainId, track, vote), payload: {
      voter: getAddress(vote.voter), choice: vote.choice, signature: vote.signature.toLowerCase()
    } }));
    return this.enqueueRecords(chainId, track, 'public', rows, limit, trackLimit);
  }

  enqueueEncrypted(chainId: number, track: Address, envelope: Hex, seal: Hex, limit: number, trackLimit: number) {
    const id = privateRelayId(chainId, track, envelope);
    return this.enqueueRecords(chainId, track, 'private', [{ id, payload: { envelope, seal } }], limit, trackLimit);
  }

  enqueueEncryptedBatch(chainId: number, track: Address, envelopes: Hex[], seal: Hex, limit: number, trackLimit: number) {
    const id = privateBatchId(chainId, track, envelopes);
    return this.enqueueRecords(chainId, track, 'private', [{ id, payload: { envelopes, seal } }], limit, trackLimit);
  }

  private enqueueRecords(chainId: number, track: Address, format: 'public' | 'private',
    rows: { id: Hex; payload: object }[], limit: number, trackLimit: number) {
    if (![limit, trackLimit].every(value => Number.isSafeInteger(value) && value > 0)) throw Error('Invalid queue limit.');
    const address = getAddress(track);
    const ids = rows.map(row => row.id);
    return this.write(() => {
      const insert = this.db.prepare(`INSERT INTO ballots (id,chain_id,track,format,payload,state)
        VALUES (?, ?, ?, ?, ?, 'queued') ON CONFLICT(id) DO NOTHING`);
      let added = 0;
      for (const row of rows) added += Number(insert.run(row.id, chainId, address, format, JSON.stringify(row.payload)).changes);
      if (added) {
        // A new admission checked that the contract exists. Invalidate any older absence observation.
        this.clearMissingTrack(chainId, address);
        const row = this.db.prepare('SELECT SUM(outstanding) AS count FROM track_usage').get()!;
        if (Number(row.count) > limit) throw new QueueFullError();
        const trackRow = this.db.prepare('SELECT admitted FROM track_usage WHERE chain_id = ? AND track = ?').get(chainId, address)!;
        if (Number(trackRow.admitted) > trackLimit) throw new QueueFullError('The sponsorship limit for this track has been reached.');
      }
      return { ids };
    });
  }

  status(id: Hex): RelayStatus | undefined {
    const row = this.db.prepare("SELECT id, track, format, json_array_length(payload, '$.envelopes') AS size, state, tx_hash, batch, ordinal, error, private_indices FROM ballots WHERE id = ?").get(id.toLowerCase());
    if (!row) return;
    const indices: string[] | undefined = row.state === 'confirmed' && row.private_indices ? JSON.parse(String(row.private_indices)) : undefined;
    return {
      id: row.id as Hex, track: row.track as Address, state: row.state as RelayStatus['state'],
      ...(row.size !== null && { count: Number(row.size) }),
      ...(row.tx_hash !== null && { transactionHash: row.tx_hash as Hex }),
      ...(indices ? {
        ...(indices.every((value, offset) => BigInt(value) === BigInt(indices[0]) + BigInt(offset)) && { index: indices[0] }),
        ...(row.size !== null && { indices })
      } : row.batch !== null && (row.format === 'private' ? { index: String(BigInt(String(row.batch)) + BigInt(Number(row.ordinal))) }
        : { batch: String(row.batch), record: Number(row.ordinal) })),
      ...(row.error !== null && { error: String(row.error) })
    };
  }

  next(chainId: number, track: Address, limit: number): RelayEntry[] {
    return this.nextRows(chainId, track, limit, 'public').map(row => ({ id: row.id as Hex, vote: JSON.parse(String(row.payload)) as SignedBallot }));
  }

  nextEncrypted(chainId: number, track: Address, limit: number) {
    return this.nextRows(chainId, track, limit, 'private').map(row => ({ id: row.id as Hex,
      ...JSON.parse(String(row.payload)) as { envelope: Hex; seal: Hex } | { envelopes: Hex[]; seal: Hex } }));
  }

  private nextRows(chainId: number, track: Address, limit: number, format: 'public' | 'private') {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid batch size.');
    return this.db.prepare(`SELECT id, payload FROM ballots
      WHERE chain_id = ? AND track = ? AND format = ? AND state = 'queued' ORDER BY rowid LIMIT ?`)
      .all(chainId, getAddress(track), format, limit);
  }

  pending(chainId: number): RelayPending | undefined {
    // A single SQLite snapshot returns the signed transaction once, together with its ordered records.
    const row = this.db.prepare(`SELECT hash, track, raw, repair, (
      SELECT json_group_array(b.id ORDER BY b.ordinal) FROM ballots b WHERE b.tx_hash = o.hash AND b.state = 'submitted'
    ) AS ids FROM (
      SELECT hash,track,raw,repair,0 AS priority,rowid AS sequence FROM inclusions WHERE chain_id=? AND height IS NULL
      UNION ALL SELECT hash,track,raw,NULL,1,rowid FROM outbox WHERE chain_id=?
    ) o ORDER BY priority,sequence LIMIT 1`).get(chainId, chainId);
    if (!row) return;
    return { hash: row.hash as Hex, track: row.track as Address, raw: row.raw as Hex, ids: JSON.parse(String(row.ids)) as Hex[],
      ...(row.repair !== null && { repair: row.repair as Hex }) };
  }

  revision(chainId: number): number {
    const row = this.db.prepare('SELECT revision FROM reservations WHERE chain_id = ?').get(chainId);
    return Number(row?.revision ?? 0);
  }

  markSubmitted(chainId: number, track: Address, ids: readonly Hex[], hash: Hex, raw: Hex, expectedRevision?: number) {
    if (!ids.length) throw Error('Cannot reserve an empty batch.');
    const address = getAddress(track);
    this.write(() => {
      if (expectedRevision !== undefined && this.revision(chainId) !== expectedRevision) {
        throw Error('Another publisher reserved a transaction while this batch was being prepared.');
      }
      const inserted = this.db.prepare(`INSERT INTO outbox SELECT ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM inclusions WHERE chain_id=? AND height IS NULL)
        ON CONFLICT(chain_id) DO NOTHING`)
        .run(chainId, address, hash.toLowerCase(), raw, chainId);
      if (!inserted.changes) throw Error('The sponsor already has a pending transaction.');
      const submit = this.db.prepare(`UPDATE ballots SET state = 'submitted', tx_hash = ?, ordinal = ?
        WHERE id = ? AND chain_id = ? AND track = ? AND state = 'queued'`);
      ids.forEach((id, ordinal) => {
        if (!submit.run(hash.toLowerCase(), ordinal, id.toLowerCase(), chainId, address).changes) throw Error('The ballot batch is no longer queued.');
      });
      this.db.prepare('INSERT INTO reservations VALUES (?, 1) ON CONFLICT(chain_id) DO UPDATE SET revision = revision + 1').run(chainId);
    });
  }

  private anchor(hash: Hex, block: { number: bigint; hash: Hex }) {
    this.db.prepare(`INSERT INTO inclusions (hash,chain_id,track,raw,height,block_hash)
        SELECT hash,chain_id,track,raw,?,? FROM outbox WHERE hash=?
        ON CONFLICT(hash) DO NOTHING`).run(block.number, block.hash, hash.toLowerCase());
    this.db.prepare('UPDATE inclusions SET height=?,block_hash=? WHERE hash=? AND height IS NULL')
      .run(block.number, block.hash, hash.toLowerCase());
    this.db.prepare(`INSERT INTO observed_blocks (chain_id,height,block_hash)
      SELECT chain_id,height,block_hash FROM inclusions WHERE hash=? AND block_hash=?
      ON CONFLICT(chain_id,block_hash) DO NOTHING`).run(hash, block.hash);
  }

  confirm(hash: Hex, batch: bigint, block: { number: bigint; hash: Hex }, privatePositions?: bigint[][]) {
    if (batch < 0n) throw Error('Invalid inbox batch position.');
    this.write(() => {
      this.anchor(hash, block);
      if (privatePositions) {
        const update = this.db.prepare("UPDATE ballots SET private_indices = ? WHERE tx_hash = ? AND state = 'submitted' AND ordinal = ?");
        privatePositions.forEach((positions, ordinal) => {
          if (!update.run(JSON.stringify(positions.map(String)), hash.toLowerCase(), ordinal).changes) throw Error('Missing private ballot publication.');
        });
      }
      this.db.prepare("UPDATE ballots SET state = 'confirmed', batch = ? WHERE tx_hash = ? AND state = 'submitted'").run(batch.toString(), hash.toLowerCase());
      this.db.prepare('DELETE FROM outbox WHERE hash = ?').run(hash.toLowerCase());
    });
  }

  observationRevision() {
    return Number(this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='observed_blocks'").get()?.seq ?? 0);
  }

  anchors(chainId: number, afterRevision = 0) {
    return this.db.prepare('SELECT height,block_hash FROM observed_blocks WHERE revision>? AND chain_id=? ORDER BY revision')
      .all(afterRevision, chainId).map(row => ({ number: BigInt(row.height as number), hash: row.block_hash as Hex }));
  }

  hasAnchors(chainId: number) {
    return !!this.db.prepare('SELECT 1 FROM observed_blocks WHERE chain_id=? LIMIT 1').get(chainId);
  }

  finalizeThrough(chainId: number, height: bigint, checkedRevision: number) {
    this.write(() => {
      this.db.prepare(`DELETE FROM inclusions WHERE chain_id=? AND block_hash IN
        (SELECT block_hash FROM observed_blocks WHERE chain_id=? AND height<=? AND revision<=?)`)
        .run(chainId, chainId, height, checkedRevision);
      this.db.prepare('DELETE FROM observed_blocks WHERE chain_id=? AND height<=? AND revision<=?').run(chainId, height, checkedRevision);
    });
  }

  reopenAnchor(chainId: number, blockHash: Hex, tracks: readonly Address[]) {
    this.write(() => {
      // Expired ballots have no sponsor transaction. Restore only the rows that
      // expired on this fork, before deleting the shared block observation.
      const restored = this.db.prepare(`UPDATE ballots SET state='queued' WHERE state='expired' AND id IN (
        SELECT e.id FROM ballot_expiries e JOIN observed_blocks b ON b.revision=e.revision
        WHERE b.chain_id=? AND b.block_hash=?)`).run(chainId, blockHash);
      if (restored.changes) this.failQueuedOutside(chainId, tracks);
      this.db.prepare(`UPDATE ballots SET state='submitted',batch=NULL,private_indices=NULL,error=NULL WHERE state IN ('confirmed','failed') AND
        tx_hash IN (SELECT hash FROM inclusions WHERE chain_id=? AND block_hash=?)`).run(chainId, blockHash);
      const changed = this.db.prepare('UPDATE inclusions SET height=NULL,block_hash=NULL WHERE chain_id=? AND block_hash=?')
        .run(chainId, blockHash);
      this.db.prepare('DELETE FROM observed_blocks WHERE chain_id=? AND block_hash=?').run(chainId, blockHash);
      if (changed.changes) this.db.prepare('UPDATE reservations SET revision=revision+1 WHERE chain_id=?').run(chainId);
    });
  }

  // Only a previously mined, now orphaned nonce may be retired, and only to unblock another signed transaction.
  needsNonceRepair(hash: Hex) {
    return !!this.db.prepare(`SELECT 1 FROM inclusions i WHERE i.hash=? AND i.height IS NULL AND (
      EXISTS (SELECT 1 FROM outbox WHERE chain_id=i.chain_id) OR
      EXISTS (SELECT 1 FROM inclusions j WHERE j.chain_id=i.chain_id AND j.rowid>i.rowid AND j.height IS NULL))`).get(hash);
  }

  reserveNonceRepair(hash: Hex, raw: Hex) {
    return this.write(() => this.needsNonceRepair(hash) && !!this.db.prepare(
      'UPDATE inclusions SET repair=? WHERE hash=? AND height IS NULL AND repair IS NULL').run(raw, hash).changes);
  }

  fail(hash: Hex, message: string, block?: { number: bigint; hash: Hex }) {
    this.write(() => {
      if (block) this.anchor(hash, block);
      this.db.prepare("UPDATE ballots SET state = 'failed', error = ? WHERE tx_hash = ? AND state = 'submitted'").run(message, hash.toLowerCase());
      this.db.prepare('DELETE FROM outbox WHERE hash = ?').run(hash.toLowerCase());
      if (!block) this.db.prepare('DELETE FROM inclusions WHERE hash=? AND height IS NULL').run(hash.toLowerCase());
    });
  }

  failQueuedPrivate(id: Hex, message: string) {
    this.db.prepare("UPDATE ballots SET state='failed', error=? WHERE id=? AND format='private' AND state='queued'").run(message, id);
  }

  expire(chainId: number, track: Address, block: { number: bigint; hash: Hex }) {
    const address = getAddress(track);
    this.write(() => {
      if (!this.db.prepare("SELECT 1 FROM ballots WHERE chain_id=? AND track=? AND state='queued' LIMIT 1").get(chainId, address)) return;
      this.db.prepare(`INSERT INTO observed_blocks (chain_id,height,block_hash) VALUES (?,?,?)
        ON CONFLICT(chain_id,block_hash) DO NOTHING`).run(chainId, block.number, block.hash);
      this.db.prepare(`INSERT INTO ballot_expiries (id, revision)
        SELECT id, revision FROM ballots JOIN observed_blocks USING (chain_id)
        WHERE chain_id=? AND track=? AND state='queued' AND block_hash=?`).run(chainId, address, block.hash);
      this.db.prepare("UPDATE ballots SET state='expired' WHERE chain_id=? AND track=? AND state='queued'")
        .run(chainId, address);
    });
  }

  trackHeight(chainId: number, track: Address) {
    const row = this.db.prepare('SELECT height FROM observed_tracks WHERE chain_id=? AND track=?').get(chainId, getAddress(track));
    return row && BigInt(row.height as number);
  }

  noteTrackHeight(chainId: number, track: Address, height: bigint) {
    this.db.prepare(`INSERT INTO observed_tracks VALUES (?, ?, ?) ON CONFLICT(chain_id,track)
      DO UPDATE SET height=excluded.height WHERE height < excluded.height`).run(chainId, getAddress(track), height);
  }

  missingTrack(chainId: number, track: Address) {
    const row = this.db.prepare('SELECT height, block_hash FROM missing_tracks WHERE chain_id=? AND track=?')
      .get(chainId, getAddress(track));
    return row && { number: BigInt(row.height as number), hash: row.block_hash as Hex };
  }

  noteMissingTrack(chainId: number, track: Address, block: { number: bigint; hash: Hex }) {
    this.db.prepare(`INSERT INTO missing_tracks VALUES (?, ?, ?, ?) ON CONFLICT(chain_id,track)
      DO UPDATE SET height=excluded.height, block_hash=excluded.block_hash`)
      .run(chainId, getAddress(track), block.number, block.hash);
  }

  clearMissingTrack(chainId: number, track: Address) {
    this.db.prepare('DELETE FROM missing_tracks WHERE chain_id=? AND track=?').run(chainId, getAddress(track));
  }

  failMissingTrack(chainId: number, track: Address, observed: Hex) {
    return this.write(() => {
      // A concurrent admission or publisher may have found the track again.
      const missing = this.missingTrack(chainId, track);
      if (missing?.hash !== observed || missing.number < (this.trackHeight(chainId, track) ?? 0n)) return false;
      this.db.prepare(`UPDATE ballots SET state='failed', error='The sponsored track is absent from the canonical chain.'
        WHERE chain_id=? AND track=? AND state='queued'`).run(chainId, getAddress(track));
      this.clearMissingTrack(chainId, track);
      return true;
    });
  }

  failQueuedOutside(chainId: number, tracks: readonly Address[]) {
    this.db.prepare(`UPDATE ballots SET state = 'failed', error = 'This track is no longer sponsored.'
      WHERE chain_id = ? AND state = 'queued' AND track NOT IN (SELECT value FROM json_each(?))`)
      .run(chainId, JSON.stringify(tracks.map(track => getAddress(track))));
  }
}
