import { DatabaseSync } from 'node:sqlite';
import { getAddress, type Address, type Hex } from 'viem';
import { leafFor, type SignedBallot } from '../app/actions-ui/ballotFiles.ts';
import { Blank } from '../utils/signedVote.ts';
export { leafFor as ballotId } from '../app/actions-ui/ballotFiles.ts';

export type RelayStatus = {
  id: Hex;
  track: Address;
  state: 'queued' | 'submitted' | 'confirmed' | 'expired' | 'failed';
  transactionHash?: Hex;
  batch?: string;
  record?: number;
  error?: string;
};
export type RelayEntry = { id: Hex; vote: SignedBallot };
export type RelayPending = { hash: Hex; raw: Hex; track: Address; ids: Hex[]; blankCount: number; compatible?: Hex; repair?: Hex };
export class QueueFullError extends Error {
  constructor(message = 'The relayer queue is full.') { super(message); }
}

export class RelayStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
      `);
      this.write(() => this.initializeSchema());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initializeSchema() {
    // SQLite cannot widen a CHECK in place. Copy the unversioned queue before
    // installing the admission triggers so outstanding counts stay unchanged.
    const version = this.db.prepare('PRAGMA user_version').get()!.user_version;
    const migrate = version === 0 && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ballots' AND type='table'").get();
    if (migrate) this.db.exec('ALTER TABLE ballots RENAME TO previous_ballots');
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS binding (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), chain_id INTEGER NOT NULL, signer TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ballots (
          id TEXT NOT NULL UNIQUE, chain_id INTEGER NOT NULL, track TEXT NOT NULL,
          voter TEXT NOT NULL, choice INTEGER NOT NULL CHECK(choice IN (1, 2, 4)), signature TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','submitted','confirmed','expired','failed')),
          tx_hash TEXT, ordinal INTEGER, batch TEXT, error TEXT
        );
    `);
    if (migrate) this.db.exec(`
      INSERT INTO ballots (rowid, id, chain_id, track, voter, choice, signature, state, tx_hash, ordinal, batch, error)
        SELECT rowid, id, chain_id, track, voter, choice, signature, state, tx_hash, ordinal, batch, error FROM previous_ballots;
      DROP TABLE previous_ballots;
    `);
    if (version === 0) this.db.exec('PRAGMA user_version = 1');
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
          INSERT INTO track_usage VALUES (new.chain_id, new.track, 1, 1)
            ON CONFLICT(chain_id,track) DO UPDATE SET admitted=admitted+1, outstanding=outstanding+1;
        END;
        CREATE TRIGGER IF NOT EXISTS count_completion AFTER UPDATE OF state ON ballots
        WHEN old.state IN ('queued','submitted') AND new.state IN ('confirmed','failed','expired') BEGIN
          UPDATE track_usage SET outstanding=outstanding-1 WHERE chain_id=new.chain_id AND track=new.track;
        END;
        CREATE TABLE IF NOT EXISTS outbox (
          chain_id INTEGER PRIMARY KEY, track TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, raw TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS compatible_batches (
          original TEXT PRIMARY KEY, raw TEXT, mined_hash TEXT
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
          UPDATE track_usage SET outstanding=outstanding+1 WHERE chain_id=new.chain_id AND track=new.track;
        END;
        CREATE TRIGGER IF NOT EXISTS count_requeued AFTER UPDATE OF state ON ballots
        WHEN old.state = 'expired' AND new.state = 'queued' BEGIN
          UPDATE track_usage SET outstanding=outstanding+1 WHERE chain_id=new.chain_id AND track=new.track;
        END;
    `);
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
    if (![limit, trackLimit].every(value => Number.isSafeInteger(value) && value > 0)) throw Error('Invalid queue limit.');
    const address = getAddress(track);
    const ids = votes.map(vote => leafFor(chainId, address, vote));
    return this.write(() => {
      const insert = this.db.prepare(`INSERT INTO ballots (id, chain_id, track, voter, choice, signature, state)
        VALUES (?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT(id) DO NOTHING`);
      let added = 0;
      votes.forEach((vote, i) => {
        added += Number(insert.run(ids[i], chainId, address, getAddress(vote.voter), vote.choice, vote.signature.toLowerCase()).changes);
      });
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
    // Keep the original positions for reorg recovery. Only a mined replacement
    // changes the receipt hash and skips blank records in the displayed index.
    const row = this.db.prepare(`SELECT id, track, state, COALESCE(c.mined_hash, b.tx_hash) AS tx_hash, batch, error,
        CASE WHEN c.mined_hash IS NULL THEN ordinal ELSE (
          SELECT COUNT(*) FROM ballots p WHERE p.tx_hash=b.tx_hash AND p.ordinal<b.ordinal AND p.choice<>?
        ) END AS ordinal
      FROM ballots b LEFT JOIN compatible_batches c ON c.original=b.tx_hash WHERE b.id=?`).get(Blank, id.toLowerCase());
    if (!row) return;
    return {
      id: row.id as Hex, track: row.track as Address, state: row.state as RelayStatus['state'],
      ...(row.tx_hash !== null && { transactionHash: row.tx_hash as Hex }),
      ...(row.batch !== null && { batch: String(row.batch), record: Number(row.ordinal) }),
      ...(row.error !== null && { error: String(row.error) })
    };
  }

  next(chainId: number, track: Address, limit: number, includeBlank = true): RelayEntry[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid batch size.');
    return this.db.prepare(`SELECT id, voter, choice, signature FROM ballots
      WHERE chain_id = ? AND track = ? AND state = 'queued' AND (? OR choice <> ?) ORDER BY rowid LIMIT ?`)
      .all(chainId, getAddress(track), Number(includeBlank), Blank, limit).map(row => ({
        id: row.id as Hex,
        vote: { voter: row.voter as Address, choice: row.choice as SignedBallot['choice'], signature: row.signature as Hex }
      }));
  }

  pending(chainId: number): RelayPending | undefined {
    // A single SQLite snapshot returns the signed transaction once, together with its ordered records.
    const row = this.db.prepare(`SELECT hash, track, raw, repair, (
      SELECT json_group_array(b.id ORDER BY b.ordinal) FROM ballots b WHERE b.tx_hash = o.hash AND b.state = 'submitted'
    ) AS ids, (SELECT COUNT(*) FROM ballots b WHERE b.tx_hash = o.hash AND b.choice = ?) AS blanks,
      (SELECT raw FROM compatible_batches WHERE original=o.hash) AS compatible FROM (
      SELECT hash,track,raw,repair,0 AS priority,rowid AS sequence FROM inclusions WHERE chain_id=? AND height IS NULL
      UNION ALL SELECT hash,track,raw,NULL,1,rowid FROM outbox WHERE chain_id=?
    ) o ORDER BY priority,sequence LIMIT 1`).get(Blank, chainId, chainId);
    if (!row) return;
    return { hash: row.hash as Hex, track: row.track as Address, raw: row.raw as Hex, ids: JSON.parse(String(row.ids)) as Hex[],
      blankCount: Number(row.blanks), ...(row.compatible && { compatible: row.compatible as Hex }),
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

  confirm(hash: Hex, batch: bigint, block: { number: bigint; hash: Hex }, blankSupported = true, replacement?: Hex) {
    if (batch < 0n) throw Error('Invalid inbox batch position.');
    this.write(() => {
      this.anchor(hash, block);
      if (replacement) this.db.prepare('UPDATE compatible_batches SET mined_hash=? WHERE original=?').run(replacement, hash);
      if (!blankSupported) {
        this.db.prepare(`UPDATE ballots SET state = 'failed', error = 'The published batch could not include a supported blank vote.'
          WHERE tx_hash = ? AND state = 'submitted' AND choice = ?`).run(hash.toLowerCase(), Blank);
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
      this.db.prepare(`UPDATE compatible_batches SET raw=NULL WHERE original IN (
        SELECT hash FROM inclusions WHERE chain_id=? AND block_hash IN
        (SELECT block_hash FROM observed_blocks WHERE chain_id=? AND height<=? AND revision<=?))`)
        .run(chainId, chainId, height, checkedRevision);
      this.db.prepare('DELETE FROM compatible_batches WHERE raw IS NULL AND mined_hash IS NULL').run();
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
      this.db.prepare(`UPDATE compatible_batches SET mined_hash=NULL WHERE original IN
        (SELECT hash FROM inclusions WHERE chain_id=? AND block_hash=?)`).run(chainId, blockHash);
      this.db.prepare(`UPDATE ballots SET state='submitted',batch=NULL,error=NULL WHERE state IN ('confirmed','failed') AND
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

  reserveCompatible(hash: Hex, raw: Hex) {
    return !!this.db.prepare(`INSERT INTO compatible_batches (original,raw)
      SELECT ?,? WHERE EXISTS (SELECT 1 FROM ballots WHERE tx_hash=? AND state='submitted')
      ON CONFLICT(original) DO NOTHING`).run(hash, raw, hash).changes;
  }

  failQueuedBlanks(chainId: number, track: Address) {
    this.db.prepare(`UPDATE ballots SET state='failed', error='The finalized track does not support blank votes.'
      WHERE chain_id=? AND track=? AND state='queued' AND choice=?`).run(chainId, getAddress(track), Blank);
  }

  reserveNonceRepair(hash: Hex, raw: Hex) {
    return this.write(() => this.needsNonceRepair(hash) && !!this.db.prepare(
      'UPDATE inclusions SET repair=? WHERE hash=? AND height IS NULL AND repair IS NULL').run(raw, hash).changes);
  }

  fail(hash: Hex, message: string, block?: { number: bigint; hash: Hex }) {
    this.write(() => {
      if (block) this.anchor(hash, block);
      this.db.prepare("UPDATE ballots SET state = 'failed', error = ? WHERE tx_hash = ? AND state = 'submitted'").run(message, hash.toLowerCase());
      if (!block) this.db.prepare('DELETE FROM compatible_batches WHERE original=?').run(hash);
      this.db.prepare('DELETE FROM outbox WHERE hash = ?').run(hash.toLowerCase());
      if (!block) this.db.prepare('DELETE FROM inclusions WHERE hash=? AND height IS NULL').run(hash.toLowerCase());
    });
  }

  expire(chainId: number, track: Address, block: { number: bigint; hash: Hex }) {
    const address = getAddress(track);
    this.write(() => {
      if (!this.next(chainId, address, 1).length) return;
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
