// @ts-check
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { isManualFeedId, isRecord, isManualReference } = require('../domain/manualFeedIdentity.js');

// One owned DDL definition per supported version; no implicit migration.
const schemaV1 = {
  manual_feeds: `CREATE TABLE manual_feeds (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
        request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
        playback_enabled INTEGER NOT NULL DEFAULT 0 CHECK (playback_enabled IN (0, 1))
      )`,
  manual_feed_members: `CREATE TABLE manual_feed_members (
        feed_id TEXT NOT NULL REFERENCES manual_feeds(id), ordinal INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('local', 'google')), source_id TEXT NOT NULL,
        PRIMARY KEY (feed_id, ordinal), UNIQUE (feed_id, source, source_id)
      )`
};
// Collapse only SQLite ASCII whitespace; Unicode spaces may be identifier text.
const normalizeDdl = value => value.replace(/[ \t\r\n\f]+/gu, ' ').replace(/^ | $/gu, '');

// ponytail: one literal-prefix query keeps SQLite internals without hiding lookalike names.
/** @param {import('node:sqlite').DatabaseSync} db */
const schemaObjects = db => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all();

/** @param {unknown} value */
const normalizeManualName = value => {
  if (typeof value !== 'string') return null;
  const name = value.normalize('NFKC').trim();
  return !name || name.length > 80 || /[\p{Cc}]/u.test(name) ? null : name;
};

/** Normalize only a proposed feed definition; never infer source identity.
 * @param {unknown} input */
const decodeCreate = input => {
  if (!isRecord(input) || !isManualFeedId(input.requestId)
    || !Array.isArray(input.members) || input.members.length < 1 || input.members.length > 200
    || Object.keys(input).some(key => !['name', 'members', 'requestId'].includes(key))) return null;
  const name = normalizeManualName(input.name);
  if (!name) return null;
  const members = input.members.map(member => {
    if (!isManualReference(member)) return null;
    return { source: member.source, id: member.id };
  });
  if (members.some(member => !member)
    || new Set(members.map(member => JSON.stringify(member))).size !== members.length) return null;
  return { requestId: input.requestId, name, nameKey: name.toLowerCase(), members };
};

/** @param {unknown} member @returns {boolean} */
const isGoogleReference = member => isManualReference(member) && member.source === 'google';

/** @param {{id:string}[]} members */
const hasDistinctIds = members => new Set(members.map(member => member.id)).size === members.length;

/** Bounded, distinct Google references for explicit membership edits.
 * @param {unknown} value */
const decodeGoogleMembers = value => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200
    || !value.every(isGoogleReference) || !hasDistinctIds(value)) return null;
  return value.map(({ id }) => ({ source: 'google', id }));
};

/** Google batches or one explicitly prepared local reference. */
const decodeEditableMembers = value => decodeGoogleMembers(value)
  || (Array.isArray(value) && value.length === 1 && isManualReference(value[0])
    && value[0].source === 'local' && isManualFeedId(value[0].id)
    ? [{source:'local',id:value[0].id}] : null);

/** Reviewed, source-qualified references and strictly increasing original positions.
 * @param {unknown} value */
const decodeRestoreEntries = value => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200
    || value.some(entry => !isRecord(entry) || Object.keys(entry).some(key => !['member','position'].includes(key))
      || !Number.isSafeInteger(entry.position) || entry.position < 1 || entry.position > 200)) return null;
  const members = decodeEditableMembers(value.map(entry => entry.member));
  if (!members || value.some((entry,index) => index > 0 && entry.position <= value[index - 1].position)) return null;
  return members.map((member,index) => ({member,position:value[index].position}));
};

/** Open only an empty dedicated database or a database with this store's marker.
 * Unknown schema and unsupported versions fail closed; no migration is implied.
 * @param {import('node:sqlite').DatabaseSync} db */
const initializeManualFeedStore = db => {
  db.exec('PRAGMA foreign_keys = ON');
  if (db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) throw new Error('Manual feed foreign keys unavailable.');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const applicationId = db.prepare('PRAGMA application_id').get().application_id;
  if (version === 0 && applicationId === 0) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Re-read ownership while holding the write lock; another owner may have
      // claimed this database after the initial observations.
      if (db.prepare('PRAGMA user_version').get().user_version !== 0
        || db.prepare('PRAGMA application_id').get().application_id !== 0) throw new Error('Manual feed database changed.');
      const objects = schemaObjects(db);
      if (objects.length) throw new Error('Manual feed database is not empty.');
      db.exec(`${schemaV1.manual_feeds}; ${schemaV1.manual_feed_members};
      PRAGMA application_id = 0x4c4d4644;
      PRAGMA user_version = 1;`);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
      throw error;
    }
  } else if (version !== 1 || applicationId !== 0x4c4d4644) {
    throw new Error('Unsupported manual feed database version.');
  }
  // ponytail: compare the owned DDL, not a second schema or hash ledger.
  const objects = schemaObjects(db);
  if (objects.length !== Object.keys(schemaV1).length || objects.some(object =>
    object.type !== 'table' || typeof object.name !== 'string' || !Object.hasOwn(schemaV1, object.name)
      || typeof object.sql !== 'string' || normalizeDdl(object.sql) !== normalizeDdl(schemaV1[object.name]))) {
    throw new Error('Unsupported manual feed database schema.');
  }

  /** Create once or reconcile an identical acknowledged-lost request. Busy and
   * conflicting requests fail; no automatic replay and no external effects.
   * The trusted synchronous validator runs only for a new request, under the
   * database write lock. Identical committed retries do not revalidate sources.
   * @param {unknown} input @param {(revision: string) => boolean} validate */
  const create = (input, validate) => {
    if (typeof validate !== 'function') throw new Error('Invalid manual feed validator.');
    const decoded = decodeCreate(input);
    if (!decoded) throw new Error('Invalid manual feed request.');
    const { requestId, name, nameKey, members } = decoded;
    const fingerprint = createHash('sha256').update(JSON.stringify({ name, members })).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT id, name, request_hash, playback_enabled FROM manual_feeds WHERE request_id = ?').get(requestId);
      if (prior) {
        if (prior.request_hash !== fingerprint) throw Object.assign(new Error('Manual feed request conflicts with the prior request.'), { code: 'request-conflict' });
        db.exec('COMMIT');
        return { id: prior.id, name: prior.name, playbackEnabled: prior.playback_enabled === 1, reconciled: true };
      }
      // ponytail: keep creation within the bounded inventory used by playback.
      if (db.prepare('SELECT COUNT(*) AS count FROM manual_feeds').get().count >= 200) {
        throw Object.assign(new Error('Manual feed limit reached.'), { code: 'feed-limit' });
      }
      const accepted = validate(controlRevision());
      if (accepted && typeof /** @type {{then?:unknown}} */ (accepted).then === 'function') Promise.resolve(accepted).catch(() => {});
      if (accepted !== true) throw new Error('Manual feed validation failed.');
      if (db.prepare('SELECT 1 FROM manual_feeds WHERE name_key = ?').get(nameKey)) {
        throw Object.assign(new Error('Manual feed name conflicts with an existing feed.'), { code: 'name-conflict' });
      }
      const id = randomUUID();
      db.prepare('INSERT INTO manual_feeds (id, name, name_key, request_id, request_hash) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, nameKey, requestId, fingerprint);
      const insert = db.prepare('INSERT INTO manual_feed_members (feed_id, ordinal, source, source_id) VALUES (?, ?, ?, ?)');
      members.forEach((member, ordinal) => insert.run(id, ordinal, member.source, member.id));
      db.exec('COMMIT');
      return { id, name, playbackEnabled: false, reconciled: false };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
      throw error;
    }
  };

  /** Read ordered identity references, without retrieving source rows.
   * @param {string} id */
  const read = id => {
    const feed = db.prepare('SELECT id, name, playback_enabled FROM manual_feeds WHERE id = ?').get(id);
    if (!feed) return null;
    const rows = db.prepare('SELECT ordinal, source, source_id AS id FROM manual_feed_members WHERE feed_id = ? ORDER BY ordinal LIMIT 201').all(id);
    const members = rows.map(row => ({ source: row.source, id: row.id }));
    if (rows.length < 1 || rows.length > 200 || rows.some((row, index) => row.ordinal !== index)
      || members.some(member => !isManualReference(member))
      || typeof feed.name !== 'string' || !feed.name.trim() || feed.name.length > 80
      || !(feed.playback_enabled === 0 || feed.playback_enabled === 1)) throw new Error('Manual feed data is invalid.');
    return { id: feed.id, name: feed.name, playbackEnabled: feed.playback_enabled === 1, members };
  };

  /** Bounded stored summaries; a truncated result is explicitly incomplete. */
  const list = () => {
    const rows = db.prepare(`SELECT f.id, f.name, f.playback_enabled, COUNT(m.ordinal) AS member_count
      FROM manual_feeds f LEFT JOIN manual_feed_members m ON m.feed_id = f.id
      GROUP BY f.id ORDER BY f.name_key, f.id LIMIT 201`).all();
    return { feeds: rows.slice(0, 200).map(row => ({
      id: row.id, name: row.name, playbackEnabled: row.playback_enabled === 1, memberCount: row.member_count
    })), complete: rows.length <= 200 };
  };

  // ponytail: SQLite owns change counts; rolled-back writes conservatively
  // invalidate receipts, and data_version observes other connections.
  const controlEpoch = randomUUID();
  const controlRevision = () => `${controlEpoch}:${db.prepare('SELECT total_changes() AS changes').get().changes}:${db.prepare('PRAGMA data_version').get().data_version}`;
  const withImmediate = action => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    }
  };
  /** Observe a preview and its revision under the same writer admission.
   * The callback is synchronous and read-only with respect to this database.
   * @param {(revision:string) => unknown} observe */
  const withCreatePreview = observe => {
    if (typeof observe !== 'function') throw new Error('A synchronous preview is required.');
    return withImmediate(() => {
      const value = observe(controlRevision());
      if (value && typeof /** @type {{then?:unknown}} */ (value).then === 'function') {
        Promise.resolve(value).catch(() => {});
        throw new Error('The preview must be synchronous.');
      }
      return value;
    });
  };
  /** Complete source-qualified IDs, including unresolved and disabled members,
   * under SQLite writer admission. A corrupt/orphaned inventory refuses the
   * callback. Its optional second argument exposes existing read/list only for
   * synchronous observations under that admission, not a separate store.
   * External effects are not part of the SQLite transaction. */
  const withReferenceInventory = callback => {
    if (typeof callback !== 'function') throw new Error('A synchronous inventory callback is required.');
    let started = false;
    try {
      return withImmediate(() => {
        const query = `SELECT m.feed_id AS feedId, m.source, m.source_id AS id, f.id IS NULL AS orphan,
          typeof(m.source) AS sourceType, typeof(m.source_id) AS idType,
          CAST(m.source AS BLOB) AS sourceBytes, CAST(m.source_id AS BLOB) AS idBytes
          FROM manual_feed_members m LEFT JOIN manual_feeds f ON f.id = m.feed_id LIMIT 40001`;
        const localIds = new Set(), googleIds = new Set(), decoder = new TextDecoder('utf-8',{fatal:true});
        let count = 0;
        for (const row of db.prepare(query).iterate()) {
          if (++count > 40000 || row.orphan !== 0 || !isManualFeedId(row.feedId)
            || row.sourceType !== 'text' || row.idType !== 'text'
            || !isManualReference({source:row.source,id:row.id})) {
            throw new Error('Manual feed reference inventory is unavailable or incomplete.');
          }
          try {
            // SQLite CAST AS BLOB yields bytes; the decoder rejects unexpected runtime types.
            if (decoder.decode(/** @type {Uint8Array} */ (row.sourceBytes)) !== row.source
              || decoder.decode(/** @type {Uint8Array} */ (row.idBytes)) !== row.id) {
              throw new Error('Invalid reference encoding.');
            }
          } catch { throw new Error('Manual feed reference inventory is unavailable or incomplete.'); }
          (row.source === 'local' ? localIds : googleIds).add(row.id);
        }
        started = true;
        let admitted = true, result;
        const reader = {
          list: () => { if (!admitted) throw new Error('Reference admission ended.'); return list(); },
          read: id => { if (!admitted) throw new Error('Reference admission ended.'); return read(id); }
        };
        try { result = callback({status:'available',complete:true,localIds:[...localIds].sort(),googleIds:[...googleIds].sort()}, reader); }
        finally { admitted = false; }
        // ponytail: the transaction cannot wait for a callback that escapes its lock.
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).catch(() => {});
          throw new Error('The inventory callback must be synchronous.');
        }
        return result;
      });
    } catch (error) {
      if (started) throw Object.assign(new Error('Reference operation not confirmed.'),{code:'unconfirmed'});
      throw error;
    }
  };
  // Existing local assignment needs only local IDs, not Google identifiers.
  const withLocalReferenceInventory = callback => {
    if (typeof callback !== 'function') throw new Error('A synchronous inventory callback is required.');
    return withReferenceInventory(({status,complete,localIds}) => callback({status,complete,ids:localIds}));
  };
  const controlRow = id => {
    if (!isManualFeedId(id)) throw new Error('Invalid manual feed ID.');
    const row = db.prepare('SELECT id, playback_enabled FROM manual_feeds WHERE id = ?').get(id);
    if (!row) return null;
    if (!(row.playback_enabled === 0 || row.playback_enabled === 1)) throw new Error('Invalid manual feed control.');
    return { id, enabled: row.playback_enabled === 1, revision: controlRevision() };
  };
  /** Current state and opaque revision, observed under the same SQLite lock. */
  const readPlaybackControl = id => withImmediate(() => controlRow(id));
  /** An absolute change requires the observed revision. Disable never validates
   * sources; enable requires explicit synchronous validation under the lock. */
  const setPlaybackControl = (id, enabled, expected, validate) => {
    if (typeof enabled !== 'boolean' || typeof expected !== 'string' || expected.length > 128
      || (enabled && typeof validate !== 'function')) throw new Error('Invalid manual feed control.');
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), { code: 'not-found' });
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), { code: 'playback-conflict' });
      if (current.enabled === enabled) return current;
      if (enabled) {
        const validation = validate();
        if (validation && typeof validation.then === 'function') Promise.resolve(validation).catch(() => {});
        if (validation !== true) throw new Error('Manual feed validation failed.');
      }
      db.prepare('UPDATE manual_feeds SET playback_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
      return { id, enabled, revision: controlRevision() };
    });
  };

  /** Rename only the feed label, under the existing control revision. */
  const rename = (id, input, expected, validate) => {
    const name = normalizeManualName(input);
    if (!name || typeof expected !== 'string' || !expected || expected.length > 128 || typeof validate !== 'function') {
      throw Object.assign(new Error('Invalid manual feed name.'), { code: 'invalid' });
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), { code: 'not-found' });
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), { code: 'playback-conflict' });
      const row = db.prepare('SELECT name FROM manual_feeds WHERE id = ?').get(id);
      if (row.name === name) return { id, name, revision: current.revision };
      const nameKey = name.toLowerCase();
      if (db.prepare('SELECT 1 FROM manual_feeds WHERE name_key = ? AND id <> ?').get(nameKey, id)) {
        throw Object.assign(new Error('Manual feed name conflicts with an existing feed.'), { code: 'name-conflict' });
      }
      const accepted = validate(nameKey);
      if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
      if (accepted !== true) throw new Error('Manual feed name validation failed.');
      db.prepare('UPDATE manual_feeds SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey, id);
      return { id, name, revision: controlRevision() };
    });
  };

  /** Append only new references under the existing observed revision.
   * The synchronous source validator runs inside the SQLite write transaction. */
  const append = (id, input, expected, validate) => {
    const members = decodeEditableMembers(input);
    if (!members || typeof expected !== 'string' || !expected || expected.length > 128 || typeof validate !== 'function') {
      throw Object.assign(new Error('Invalid manual feed additions.'), {code:'invalid'});
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), {code:'not-found'});
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), {code:'playback-conflict'});
      const saved = read(id);
      const source = members[0].source;
      if (saved.members.length + members.length > 200) throw Object.assign(new Error('Manual feed limit exceeded.'), {code:'member-limit'});
      const existing = new Set(saved.members.filter(member => member.source === source).map(member => member.id));
      if (members.some(member => existing.has(member.id))) throw Object.assign(new Error('Manual feed already contains a member.'), {code:'member-conflict'});
      const accepted = validate(members, saved);
      if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
      if (accepted !== true) throw new Error('Manual feed validation failed.');
      const insert = db.prepare('INSERT INTO manual_feed_members (feed_id, ordinal, source, source_id) VALUES (?, ?, ?, ?)');
      members.forEach((member, index) => insert.run(id, saved.members.length + index, member.source, member.id));
      return {id, added:members.length, total:saved.members.length + members.length, revision:controlRevision()};
    });
  };

  // ponytail: both bounded reorder and removal use the same transactional replacement.
  const replaceMembers = (id, members) => {
    db.prepare('DELETE FROM manual_feed_members WHERE feed_id = ?').run(id);
    const insert = db.prepare('INSERT INTO manual_feed_members (feed_id, ordinal, source, source_id) VALUES (?, ?, ?, ?)');
    members.forEach((member, index) => insert.run(id, index, member.source, member.id));
  };

  /** Restore reviewed references in one revision-guarded transaction. The
   * same synchronous source validation as an addition runs before mutation. */
  const restoreMembers = (id, input, expected, validate) => {
    const entries = decodeRestoreEntries(input);
    if (!entries || typeof expected !== 'string' || !expected || expected.length > 128 || typeof validate !== 'function') {
      throw Object.assign(new Error('Invalid manual feed restoration.'), {code:'invalid'});
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), {code:'not-found'});
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), {code:'playback-conflict'});
      const saved = read(id), members = entries.map(entry => entry.member);
      if (saved.members.length + members.length > 200) throw Object.assign(new Error('Manual feed limit exceeded.'), {code:'member-limit'});
      const existing = new Set(saved.members.map(member => JSON.stringify([member.source,member.id])));
      if (members.some(member => existing.has(JSON.stringify([member.source,member.id])))) {
        throw Object.assign(new Error('Manual feed already contains a member.'), {code:'member-conflict'});
      }
      const ordered = [...saved.members];
      for (const {member,position} of entries) {
        if (position > ordered.length + 1) throw Object.assign(new Error('Position outside feed.'), {code:'position-range'});
        ordered.splice(position - 1, 0, member);
      }
      const accepted = validate(members, saved);
      if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
      if (accepted !== true) throw new Error('Manual feed validation failed.');
      replaceMembers(id, ordered);
      return {id, restored:members.length, total:ordered.length, revision:controlRevision()};
    });
  };

  /** Remove exact references, preserving the order of all remaining members.
   * Empty feeds are not representable by the current storage contract. */
  const removeMembers = (id, input, expected, validate) => {
    const members = decodeEditableMembers(input);
    if (!members || typeof expected !== 'string' || !expected || expected.length > 128) {
      throw Object.assign(new Error('Invalid manual feed removals.'), {code:'invalid'});
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), {code:'not-found'});
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), {code:'playback-conflict'});
      const saved = read(id), source = members[0].source, selected = new Set(members.map(member => member.id));
      const existing = new Set(saved.members.filter(member => member.source === source).map(member => member.id));
      if (members.some(member => !existing.has(member.id))) throw Object.assign(new Error('Manual feed member changed.'), {code:'member-conflict'});
      const remaining = saved.members.filter(member => member.source !== source || !selected.has(member.id));
      if (!remaining.length) throw Object.assign(new Error('Manual feed cannot be empty.'), {code:'empty-feed'});
      // Missing-only cleanup also validates Google against its current owner.
      if (source === 'local' || typeof validate === 'function') {
        const accepted = typeof validate === 'function' && validate(members);
        if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
        if (accepted !== true) throw Object.assign(new Error('Source selection changed.'), {code:'preview-conflict'});
      }
      replaceMembers(id, remaining);
      return {id, removed:members.length, total:remaining.length, revision:controlRevision()};
    });
  };

  /** Replace one missing same-source reference in place under the feed revision.
   * The caller confirms both source observations within the same writer admission. */
  const replaceMissing = (id, missing, replacement, expected, validate) => {
    const oldMember = decodeEditableMembers([missing]), newMember = decodeEditableMembers([replacement]);
    if (!oldMember || !newMember || oldMember[0].source !== newMember[0].source
      || oldMember[0].id === newMember[0].id || typeof expected !== 'string' || !expected || expected.length > 128
      || typeof validate !== 'function') {
      throw Object.assign(new Error('Invalid manual feed replacement.'), {code:'invalid'});
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), {code:'not-found'});
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), {code:'playback-conflict'});
      const saved = read(id);
      const position = saved.members.findIndex(member => member.source === oldMember[0].source && member.id === oldMember[0].id);
      if (position < 0 || saved.members.some(member => member.source === newMember[0].source && member.id === newMember[0].id)) {
        throw Object.assign(new Error('Manual feed member changed.'), {code:'member-conflict'});
      }
      const accepted = validate(oldMember[0], newMember[0]);
      if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
      if (accepted !== true) throw Object.assign(new Error('Source selection changed.'), {code:'preview-conflict'});
      const result = db.prepare('UPDATE manual_feed_members SET source_id = ? WHERE feed_id = ? AND ordinal = ?')
        .run(newMember[0].id, id, position);
      if (result.changes !== 1) throw new Error('Manual feed replacement unconfirmed.');
      return {id, position:position + 1, total:saved.members.length, revision:controlRevision()};
    });
  };

  /** Move one exact reference; all other members retain their order. */
  const moveMember = (id, input, position, expected, validate) => {
    const members = decodeEditableMembers([input]);
    if (!members || !Number.isSafeInteger(position) || position < 1 || position > 200
      || typeof expected !== 'string' || !expected || expected.length > 128) {
      throw Object.assign(new Error('Invalid manual feed position.'), {code:'invalid'});
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), {code:'not-found'});
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), {code:'playback-conflict'});
      const saved = read(id), from = saved.members.findIndex(member => member.source === members[0].source && member.id === members[0].id);
      if (from < 0) throw Object.assign(new Error('Manual feed member changed.'), {code:'member-conflict'});
      if (position > saved.members.length) throw Object.assign(new Error('Position outside feed.'), {code:'position-range'});
      if (from + 1 === position) throw Object.assign(new Error('Position is unchanged.'), {code:'position-unchanged'});
      if (members[0].source === 'local') {
        const accepted = typeof validate === 'function' && validate(members);
        if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
        if (accepted !== true) throw Object.assign(new Error('Local selection changed.'), {code:'preview-conflict'});
      }
      const ordered = [...saved.members], [moved] = ordered.splice(from, 1);
      ordered.splice(position - 1, 0, moved);
      replaceMembers(id, ordered);
      return {id, from:from + 1, position, total:ordered.length, revision:controlRevision()};
    });
  };

  /** Delete only a disabled, unselected feed; source media is untouched. */
  const deleteFeed = (id, expected, validate) => {
    if (typeof expected !== 'string' || !expected || expected.length > 128 || typeof validate !== 'function') {
      throw Object.assign(new Error('Invalid manual feed deletion.'), {code:'invalid'});
    }
    return withImmediate(() => {
      const current = controlRow(id);
      if (!current) throw Object.assign(new Error('Manual feed not found.'), {code:'not-found'});
      if (current.revision !== expected) throw Object.assign(new Error('Manual feed changed.'), {code:'playback-conflict'});
      if (current.enabled) throw Object.assign(new Error('Manual feed is in use.'), {code:'feed-in-use'});
      const accepted = validate();
      if (accepted && typeof accepted.then === 'function') Promise.resolve(accepted).catch(() => {});
      if (accepted !== true) throw Object.assign(new Error('Manual feed is in use.'), {code:'feed-in-use'});
      db.prepare('DELETE FROM manual_feed_members WHERE feed_id = ?').run(id);
      db.prepare('DELETE FROM manual_feeds WHERE id = ?').run(id);
      return {id};
    });
  };

  /** One consistent read snapshot: never silently omit enabled feeds beyond
   * the bounded inventory. Concurrent writers are serialized by SQLite. */
  const readEnabled = selectedIds => {
    if (selectedIds !== undefined && (!Array.isArray(selectedIds)
      || selectedIds.some(id => !isManualFeedId(id)))) throw new Error('Invalid manual feed selection.');
    const selected = selectedIds === undefined ? null : new Set(selectedIds);
    db.exec('BEGIN');
    try {
      const inventory = list();
      if (!inventory.complete) throw new Error('Manual feed inventory incomplete.');
      const feeds = inventory.feeds.filter(feed => feed.playbackEnabled).map(feed => {
        if (!isManualFeedId(feed.id)) throw new Error('Manual feed inventory invalid.');
        if (selected && !selected.has(feed.id)) return { id: feed.id, playbackEnabled: true, members: null };
        const value = read(feed.id);
        if (!value || !value.playbackEnabled) throw new Error('Manual feed inventory changed.');
        return value;
      });
      db.exec('COMMIT');
      return feeds;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
      throw error;
    }
  };

  return { create, read, list, readEnabled, withCreatePreview, withReferenceInventory, withLocalReferenceInventory, readPlaybackControl, setPlaybackControl, rename, append, restoreMembers, removeMembers, replaceMissing, moveMember, deleteFeed };
};

/** Open the fixed store name in a pre-existing private directory.
 * Configured ancestry and same-UID processes are trusted; Node SQLite opens by
 * pathname, so this is not an openat sandbox against same-user replacement.
 * Never chmod or delete an existing database after a refusal. Existing-only
 * observation does not create or initialize an absent/unowned store.
 * @param {string} directory @param {{existingOnly?:boolean}} [options] */
const openPrivateManualFeedStore = (directory, {existingOnly = false} = {}) => {
  if (typeof existingOnly !== 'boolean' || typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Unsafe manual feed directory.');
  const root = fs.lstatSync(directory), uid = process.getuid?.();
  /** @param {import('node:fs').Stats} stat */
  const safeDirectory = stat => stat.isDirectory() && !stat.isSymbolicLink() && typeof uid === 'number'
    && stat.uid === uid && (stat.mode & 0o777) === 0o700;
  if (!safeDirectory(root)) throw new Error('Unsafe manual feed directory.');
  const file = path.join(directory, 'manual-feeds.sqlite3');
  /** @param {import('node:fs').Stats} stat */
  const safeFile = stat => stat.isFile() && stat.nlink === 1 && stat.uid === uid && (stat.mode & 0o077) === 0;
  /** @param {string} name */
  const checkOptional = name => {
    try {
      if (!safeFile(fs.lstatSync(name))) throw new Error('Unsafe manual feed file.');
      return true;
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
      return false;
    }
  };
  const sidecars = ['-wal', '-shm', '-journal'].map(suffix => file + suffix);
  sidecars.forEach(checkOptional);
  let descriptor;
  let database;
  try {
    const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    try {
      descriptor = fs.openSync(file, flags);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (sidecars.some(checkOptional)) throw new Error('Manual feed database unavailable: orphaned SQLite sidecars.');
      if (existingOnly) return null;
      descriptor = fs.openSync(file, flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    }
    const opened = fs.fstatSync(descriptor), visible = fs.lstatSync(file);
    if (!safeFile(opened) || !safeFile(visible) || opened.dev !== visible.dev || opened.ino !== visible.ino) {
      throw new Error('Unsafe manual feed file.');
    }
    database = new DatabaseSync(file);
    if (existingOnly && (database.prepare('PRAGMA user_version').get().user_version !== 1
      || database.prepare('PRAGMA application_id').get().application_id !== 0x4c4d4644)) {
      throw new Error('Unsupported manual feed database version.');
    }
    const store = initializeManualFeedStore(database);
    const current = fs.lstatSync(file);
    if (!safeFile(current) || opened.dev !== current.dev || opened.ino !== current.ino) throw new Error('Unsafe manual feed file.');
    sidecars.forEach(checkOptional);
    const ownedDatabase = database, ownedDescriptor = descriptor;
    let closed = false;
    const assertCurrentFile = () => {
      try {
        if (closed) throw new Error('Closed.');
        const parent = fs.lstatSync(directory), held = fs.fstatSync(ownedDescriptor), visible = fs.lstatSync(file);
        if (!safeDirectory(parent) || parent.dev !== root.dev || parent.ino !== root.ino
          || !safeFile(held) || !safeFile(visible) || held.dev !== opened.dev || held.ino !== opened.ino
          || visible.dev !== opened.dev || visible.ino !== opened.ino) throw new Error('Changed.');
      } catch { throw new Error('Manual feed owner unavailable.'); }
    };
    /** @param {(...args:any[]) => any} operation @returns {(...args:any[]) => any} */
    const withCurrentFile = operation => (...args) => { assertCurrentFile(); return operation(...args); };
    const guarded = /** @type {typeof store} */ (Object.fromEntries(
      Object.entries(store).map(([name,operation]) => [name,withCurrentFile(operation)])));
    return { ...guarded, close: () => {
      if (closed) return;
      closed = true;
      try { ownedDatabase.close(); } finally { fs.closeSync(ownedDescriptor); }
    } };
  } catch (error) {
    try { database?.close(); } catch { /* preserve the original failure */ }
    try { if (descriptor !== undefined) fs.closeSync(descriptor); } catch { /* preserve the original failure */ }
    throw error;
  }
};

module.exports = { decodeCreate, decodeGoogleMembers, decodeEditableMembers, decodeRestoreEntries, normalizeManualName, isManualFeedId, initializeManualFeedStore, openPrivateManualFeedStore };
