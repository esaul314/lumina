// @ts-check
const { isRecord, isManualReference, resolveManualMembers } = require('../domain/manualFeedIdentity.js');
const { getGooglePhotoMediaItemId } = require('./googlePhotosCache.js');
const { googleSourceKey, getRootRelativeGoogleProxyId } = require('../domain/googlePhotoProxy.js');
const { decodeCreate, isManualFeedId } = require('./manualFeedStore.js');
const { createLocalOccurrenceSetObserver, observeGoogleSourceSet } = require('../domain/occurrenceCuration.js');
const { types } = require('node:util');

// Avoid invoking getters while validating the local-owner envelope.
/** @param {unknown} value @param {string} key */
const ownData = (value, key) => {
  if (types.isProxy(value) || !isRecord(value)) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
};

// A known external alias is a conflict, not proof that records are identical.
// Missing aliases remain unknown; this is a point-in-time owner observation.
/** @param {any[]} resolved @param {unknown} owners @param {{rejectLocalProxy?:boolean}} [options] @returns {string|null} */
const localSourceProblem = (resolved, owners, {rejectLocalProxy = true} = {}) => {
  const local = ownData(owners,'local'), google = ownData(owners,'google');
  const collections = ownData(local,'collections'), rows = ownData(google,'items');
  if (ownData(local,'status') !== 'available' || !isRecord(collections)
    || ownData(google,'status') !== 'available' || !Array.isArray(rows)) return 'owner-unavailable';
  const sources = new Set();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.url !== 'string' || !row.url
      || (row.identitySourceUrls !== undefined && (!Array.isArray(row.identitySourceUrls)
        || row.identitySourceUrls.some(value => typeof value !== 'string')))) return 'owner-unavailable';
    for (const value of [row.url,...(row.identitySourceUrls || [])]) {
      const key = googleSourceKey(value);
      if (key) sources.add(key);
    }
  }
  for (const entry of resolved) {
    if (entry.reference?.source !== 'local') continue;
    const row = collections[entry.observation?.pool]?.[entry.observation?.position];
    const key = typeof row?.url === 'string' ? googleSourceKey(row.url) : '';
    if (!key) return 'owner-unavailable';
    let proxyId;
    try { proxyId = getRootRelativeGoogleProxyId(row.url); } catch { return 'owner-unavailable'; }
    if (proxyId && (rejectLocalProxy || rows.some(googleRow => googleRow.id === proxyId))) return 'unresolved-members';
    if (sources.has(key)) return 'unresolved-members';
  }
  return null;
};

const exclusionKeys = ['missing-url', 'rating', 'broken', 'source', 'keyword', 'other'];
/** @param {unknown} value @param {number} expected @returns {value is Record<string,number>} */
const validExclusionReasons = (value, expected) => isRecord(value)
  && Object.entries(value).every(([key, count]) => exclusionKeys.includes(key) && typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
  && /** @type {number[]} */ (Object.values(value)).reduce((total, count) => total + count, 0) === expected;

const unavailableVisibility = () => ({visibleCount:null,exclusionReasons:null,scheduledCount:null});
/** @param {Record<string, unknown>} preview @param {number} visibleCount */
const scheduleCount = (preview, visibleCount) => {
  try {
    const count = preview.scheduledCount;
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
      && count <= visibleCount ? count : null;
  } catch { return null; }
};
/** Project a preview without changing its owner or treating an unavailable schedule as zero.
 * @param {unknown} preview @param {number} total */
const projectVisibility = (preview, total) => {
  if (!(isRecord(preview) && typeof preview.count === 'number' && Number.isSafeInteger(preview.count) && preview.count >= 0
    && preview.count <= total && validExclusionReasons(preview.reasons, total - preview.count))) return unavailableVisibility();
  const visibleCount = preview.count;
  try {
    return { visibleCount, exclusionReasons:{...preview.reasons}, scheduledCount:scheduleCount(preview,visibleCount) };
  } catch { return {...unavailableVisibility(),visibleCount}; }
};

/** Coordinate current source observations with the transactional owner.
 * Source snapshots and SQLite are not a cross-process transaction; callers
 * must supply synchronous current observations and enforce writer ownership.
 * @param {{store: {create: Function, withCreatePreview: Function, read: Function, list: Function, readEnabled?: Function, readPlaybackControl?: Function, setPlaybackControl?: Function, rename?: Function, append?: Function, restoreMembers?: Function, removeMembers?: Function, replaceMissing?: Function, moveMember?: Function, deleteFeed?: Function}, observeOwners: (options?: {skipGoogle?: boolean, preserveMembership?: boolean, includeSourceAliases?: boolean}) => unknown, previewVisibility?: (id:string, rows:any[]) => unknown, inspectCachedMedia?: (id:string) => unknown, canDeleteFeed?: (id:string) => unknown, confirmLocalReference?: (reference:any, observation:any) => boolean, confirmLocalMissing?: (reference:any) => boolean, confirmLocalCollection?: () => boolean}} options */
const createManualFeedService = ({ store, observeOwners, previewVisibility, inspectCachedMedia, canDeleteFeed, confirmLocalReference, confirmLocalMissing, confirmLocalCollection }) => {
  /** @param {string} nameKey @param {unknown} owners */
  const nameProblem = (nameKey, owners) => {
    const local = isRecord(owners) ? owners.local : undefined;
    const collections = isRecord(local) && local.status === 'available' && isRecord(local.collections)
      && Object.values(local.collections).every(Array.isArray) ? local.collections : null;
    if (!collections) return 'owner-unavailable';
    const localNames = Object.keys(collections).map(name => name.normalize('NFKC').trim().toLowerCase());
    return nameKey === 'google photos' || localNames.includes(nameKey) ? 'name-conflict' : null;
  };
  /** @param {NonNullable<ReturnType<typeof decodeCreate>>} decoded */
  const assess = decoded => {
    const hasLocal = decoded.members.some(member => member?.source === 'local');
    const owners = hasLocal ? observeOwners({includeSourceAliases:true}) : observeOwners();
    const local = hasLocal ? ownData(owners, 'local') : null;
    const collections = hasLocal ? ownData(local, 'collections') : null;
    const observeLocal = hasLocal && ownData(local, 'status') === 'available'
      ? createLocalOccurrenceSetObserver(collections) : null;
    const effective = hasLocal ? {local:observeLocal ? {status:'available',collections} : {status:'unavailable'},
      google:ownData(owners,'google')} : owners;
    const resolved = resolveManualMembers(decoded.members, isRecord(effective) ? effective : {});
    let reason = nameProblem(decoded.nameKey, effective)
      || (resolved.some(member => member.status !== 'resolved') ? 'unresolved-members' : null);
    if (hasLocal && !reason) reason = localSourceProblem(resolved,effective);
    const localStamp = hasLocal && !reason && observeLocal ? observeLocal(resolved) : null;
    if (hasLocal && !reason && !localStamp) reason = 'owner-unavailable';
    const hasGoogle = decoded.members.some(member => member?.source === 'google');
    const google = ownData(owners, 'google');
    const googleStamp = hasGoogle && !reason ? observeGoogleSourceSet(resolved,ownData(google,'items')) : null;
    if (hasGoogle && !reason && !googleStamp) reason = 'owner-unavailable';
    return { name: decoded.name, members: resolved, canCreate: reason === null, reason, localStamp, googleStamp };
  };
  /** @param {unknown} input */
  const requireDecoded = input => {
    const decoded = decodeCreate(input);
    if (!decoded) throw new Error('Invalid manual feed request.');
    return decoded;
  };
  /** Resolve current Google observations from the cache or a saved feed.
   * This observes current membership, not account identity, bytes or connectivity.
   * @param {unknown} input @param {unknown} [observedOwners] */
  const resolveGoogleSelection = (input, observedOwners = undefined) => {
    if (!isRecord(input) || Object.keys(input).some(key => key !== 'observations')
      || !Array.isArray(input.observations) || input.observations.length < 1 || input.observations.length > 200
      || input.observations.some(item => !isRecord(item)
        || !(item.scope === 'google-cache' || typeof item.scope === 'string'
          && item.scope.startsWith('manual:') && isManualFeedId(item.scope.slice('manual:'.length)))
        || typeof item.url !== 'string' || !item.url || item.url.length > 8192 || item.url.trim() !== item.url
        || Object.keys(item).some(key => !['scope', 'url'].includes(key)))) {
      throw Object.assign(new Error('Invalid Google selection.'), { code: 'invalid' });
    }
    const owners = observedOwners === undefined ? observeOwners() : observedOwners;
    const google = isRecord(owners) ? owners.google : undefined;
    if (!isRecord(google) || google.status !== 'available' || !Array.isArray(google.items)
      || google.items.some(item => !isRecord(item) || !isManualReference({ source: 'google', id: item.id })
        || typeof item.url !== 'string')) {
      throw Object.assign(new Error('Google selection unavailable.'), { code: 'owner-unavailable' });
    }
    const selected = input.observations.map(item => {
      let id;
      try { id = getGooglePhotoMediaItemId(item.url); } catch { id = ''; }
      return { source: 'google', id };
    });
    if (selected.some(reference => !isManualReference(reference))
      || new Set(selected.map(reference => reference.id)).size !== selected.length
      || resolveManualMembers(selected, { google }).some((entry, index) =>
        entry.status !== 'resolved' || google.items[entry.observation.position].url !== input.observations[index].url)) {
      throw Object.assign(new Error('Google selection changed.'), { code: 'unresolved-members' });
    }
    const manualIds = [...new Set(input.observations.map(item => item.scope)
      .filter(scope => scope !== 'google-cache').map(scope => scope.slice('manual:'.length)))];
    const memberships = new Map(manualIds.map(id => {
      const feed = store.read(id);
      return [id, new Set((feed?.members ?? []).filter(member => member.source === 'google').map(member => member.id))];
    }));
    if (input.observations.some((item, index) => item.scope !== 'google-cache'
      && !memberships.get(item.scope.slice('manual:'.length))?.has(selected[index].id))) {
      throw Object.assign(new Error('Manual feed selection changed.'), { code: 'unresolved-members' });
    }
    return selected;
  };
  /** Preview and revision share SQLite writer admission; source ownership is separate.
   * Preview never permits creation without a fresh source observation. @param {unknown} input */
  const preview = input => {
    const decoded = requireDecoded(input);
    return store.withCreatePreview((/** @type {string} */ revision) => {
      const {localStamp, googleStamp, ...assessment} = assess(decoded);
      return {...assessment, revision:[revision,localStamp,googleStamp].filter(Boolean).join('.')};
    });
  };
  /** @param {unknown} input */
  const create = input => {
    if (!isRecord(input)) throw Object.assign(new Error('Invalid manual feed request.'), {code:'invalid'});
    const { expected, ...request } = input;
    if (typeof expected !== 'string' || !expected || expected.length > 256) {
      throw Object.assign(new Error('Invalid manual feed preview.'), {code:'invalid'});
    }
    const decoded = requireDecoded(request), hasLocal = decoded.members.some(member => member?.source === 'local');
    const hasGoogle = decoded.members.some(member => member?.source === 'google');
    const parts = expected.split('.'), expectedLength = 1 + Number(hasLocal) + Number(hasGoogle);
    if (!parts[0] || parts.length < 1 + Number(hasLocal) || parts.length > expectedLength
      || parts.slice(1).some(part => !/^[a-f0-9]{64}$/.test(part))) {
      throw Object.assign(new Error('Invalid manual feed preview.'), {code:'invalid'});
    }
    if (parts.length !== expectedLength) {
      throw Object.assign(new Error('Manual feed preview changed.'), {code:'preview-conflict'});
    }
    const storeExpected = parts[0], sourceExpected = hasLocal ? parts[1] : null;
    const googleExpected = hasGoogle ? parts.at(-1) : null;
    const payload = { requestId: decoded.requestId, name: decoded.name, members: decoded.members };
    return store.create(payload, (/** @type {string} */ revision) => {
      if (revision !== storeExpected) throw Object.assign(new Error('Manual feed preview changed.'), {code:'preview-conflict'});
      const current = assess(decoded);
      if (!current.canCreate) throw Object.assign(new Error('Manual feed selection is no longer ready.'), { code: current.reason });
      if (hasLocal && current.localStamp !== sourceExpected) throw Object.assign(new Error('Manual feed preview changed.'), {code:'preview-conflict'});
      if (hasGoogle && current.googleStamp !== googleExpected) throw Object.assign(new Error('Manual feed preview changed.'), {code:'preview-conflict'});
      if (hasLocal && (typeof confirmLocalCollection !== 'function' || !confirmLocalCollection())) {
        throw Object.assign(new Error('Saved local collection changed.'), {code:'preview-conflict'});
      }
      return true;
    });
  };
  /** Explicit local-file observation; does not read photo content or query owners.
   * @param {string} id */
  const inspectCache = id => {
    const saved = store.read(id);
    if (!saved) return null;
    if (!Array.isArray(saved.members) || saved.members.length < 1 || saved.members.length > 200
      || !saved.members.every(isManualReference)) throw new Error('Invalid saved feed.');
    const counts = saved.members.reduce((result, member) => {
      let status = 'unavailable';
      if (member.source === 'google' && typeof inspectCachedMedia === 'function') {
        try {
          const observed = inspectCachedMedia(member.id);
          if (observed && typeof /** @type {{then?:unknown}} */ (observed).then === 'function') Promise.resolve(observed).catch(() => {});
          if (observed === 'nonempty' || observed === 'missing') status = observed;
        } catch { /* An unreadable or unsafe local file is unavailable. */ }
      }
      return {...result,[status]:result[status] + 1,
        localNotChecked:result.localNotChecked + Number(member.source === 'local')};
    }, {nonempty:0,missing:0,unavailable:0,localNotChecked:0});
    return {id,total:saved.members.length,...counts};
  };
  /** Summaries contain only stored counts; they do not assert source health. */
  const list = () => store.list();
  /** Preview failure must not block reference inspection.
   * @param {string} id @param {Record<string, unknown>} saved @param {unknown} owners @param {number} total */
  const inspectVisibility = (id, saved, owners, total) => {
    try {
      const key = `manual:${id}`, projection = projectFeedSources([saved], owners);
      if (projection.availability[key] !== 'resolved' || typeof previewVisibility !== 'function') return unavailableVisibility();
      const preview = previewVisibility(id, projection.collections[key]);
      // ponytail: preview is synchronous; contain an unexpected async rejection.
      if (preview && typeof /** @type {{then?:unknown}} */ (preview).then === 'function') {
        Promise.resolve(preview).catch(() => {});
        return unavailableVisibility();
      }
      return projectVisibility(preview,total);
    } catch { return unavailableVisibility(); }
  };
  /** Resolve current source observations without returning private photo rows.
   * @param {string} id */
  const read = id => {
    const saved = store.read(id);
    if (!saved) return null;
    const owners = observeOwners();
    const members = resolveManualMembers(saved.members, isRecord(owners) ? owners : {});
    return { ...saved, members, ...inspectVisibility(id,saved,owners,members.length) };
  };
  /** Resolve a single synchronous owner observation for the Google-only pilot.
   * An empty registered category is unavailable, never a partial feed or a
   * proof that media bytes exist. Local-reference playback is not qualified. */
  const projectFeedSources = (feeds, observedOwners = undefined) => {
    if (!Array.isArray(feeds)) throw new Error('Manual feed inventory unavailable.');
    if (!feeds.length) return { collections: {}, availability: {} };
    const loaded = feeds.filter(feed => Array.isArray(feed?.members));
    const owners = observedOwners === undefined ? observeOwners({ skipGoogle: loaded.length === 0 }) : observedOwners;
    if (!isRecord(owners)) throw new Error('Manual feed owners unavailable.');
    const { local, google } = owners;
    if (!isRecord(local) || local.status !== 'available' || !isRecord(local.collections)
      || Object.values(local.collections).some(rows => !Array.isArray(rows)) || !isRecord(google)) {
      throw new Error('Manual feed owners unavailable.');
    }
    const localCollections = local.collections, googleItems = Array.isArray(google.items) ? google.items : [];
    if (feeds.some(feed => !isRecord(feed) || !isManualFeedId(feed.id)
      || !(feed.members === null || (Array.isArray(feed.members) && feed.members.length > 0 && feed.members.length <= 200))
      || Object.hasOwn(localCollections, `manual:${feed.id}`))
      || new Set(feeds.map(feed => feed.id)).size !== feeds.length) throw new Error('Manual feed inventory unavailable.');
    const resolved = loaded.length ? resolveManualMembers(loaded.flatMap(feed => feed.members), owners) : [];
    let offset = 0;
    const collections = {}, availability = {};
    for (const feed of feeds) {
      const key = `manual:${feed.id}`;
      if (feed.members === null) { collections[key] = []; availability[key] = 'not-loaded'; continue; }
      const current = resolved.slice(offset, offset + feed.members.length);
      offset += feed.members.length;
      // ponytail: use each saved reference's owner; an incomplete feed stays unavailable.
      const rows = current.map((entry, index) => {
        if (entry.status !== 'resolved') return null;
        if (feed.members[index].source === 'local') {
          const row = localCollections[entry.observation.pool]?.[entry.observation.position];
          return isRecord(row) && typeof row.url === 'string' && row.url.trim()
            && row.localReferenceId === feed.members[index].id ? { ...row } : null;
        }
        if (feed.members[index].source !== 'google') return null;
        const row = googleItems[entry.observation.position];
        if (!isRecord(row) || typeof row.url !== 'string') return null;
        try { return getGooglePhotoMediaItemId(row.url) === feed.members[index].id ? { ...row } : null; }
        catch { return null; }
      });
      const validRows = rows.every(Boolean) ? rows : [];
      collections[key] = validRows;
      availability[key] = validRows.length === feed.members.length ? 'resolved' : 'unavailable';
    }
    return { collections, availability };
  };
  // ponytail: resolve against current saved membership, never infer an owner from a URL or label.
  const resolveManualSelection = input => {
    if (!isRecord(input) || !isManualFeedId(input.id) || typeof input.url !== 'string'
      || !input.url.trim() || input.url.length > 8192 || input.url.trim() !== input.url
      || (input.includeObservation !== undefined && input.includeObservation !== true)
      || Object.keys(input).some(key => !['id','url','includeObservation'].includes(key))) {
      throw Object.assign(new Error('Invalid manual selection.'), {code:'invalid'});
    }
    const feed = store.read(input.id), owners = observeOwners({preserveMembership:true});
    if (!feed || !isRecord(owners)) throw Object.assign(new Error('Manual selection unavailable.'), {code:'unresolved-members'});
    const local=owners.local;
    if (!isRecord(local) || local.status !== 'available' || !isRecord(local.collections)
      || Object.values(local.collections).some(rows=>!Array.isArray(rows)) || !isRecord(owners.google)
      || Object.hasOwn(local.collections,'manual:'+input.id)) {
      throw Object.assign(new Error('Manual selection unavailable.'),{code:'unresolved-members'});
    }
    const resolve = reference => {
      const resolved=resolveManualMembers([reference],owners), observation=resolved[0]?.observation;
      if (resolved[0]?.status !== 'resolved' || !Number.isSafeInteger(observation?.position) || observation.position < 0
        || (reference.source === 'local' && (typeof observation.pool !== 'string' || !observation.pool))) {
        throw Object.assign(new Error('Manual selection changed.'), {code:'unresolved-members'});
      }
      const shown = input.includeObservation ? {observation:reference.source === 'local'
        ? {pool:observation.pool,position:observation.position} : {position:observation.position}} : {};
      if (reference.source === 'google') return {reference,...shown};
      const observer=createLocalOccurrenceSetObserver(owners.local?.collections), sourceExpected=observer?.(resolved);
      if (!sourceExpected || !validLocalSelection([reference],sourceExpected,owners)) {
        throw Object.assign(new Error('Local selection changed.'),{code:'unresolved-members'});
      }
      return {reference,sourceExpected,...shown};
    };
    // ponytail: a uniquely resolved selected ID need not wait for unrelated missing members.
    if (feed.members.every(member=>member.source === 'google')) {
      let id;
      try { id=getGooglePhotoMediaItemId(input.url); } catch { id=''; }
      const reference={source:'google',id}, selected=resolveManualMembers([reference],owners)[0];
      if (!isManualReference(reference) || feed.members.filter(member=>member.id === id).length !== 1
        || selected?.status !== 'resolved' || owners.google.items[selected.observation.position]?.url !== input.url) {
        throw Object.assign(new Error('Manual selection changed.'),{code:'unresolved-members'});
      }
      const ids=new Set(feed.members.map(member=>member.id)),seen=new Set();
      for (const item of owners.google.items) {
        if (!ids.has(item.id)) continue;
        let proxyId;
        try { proxyId=getGooglePhotoMediaItemId(item.url); } catch { proxyId=''; }
        if (seen.has(item.id) || proxyId !== item.id) {
          throw Object.assign(new Error('Manual selection changed or ambiguous.'),{code:'unresolved-members'});
        }
        seen.add(item.id);
      }
      return resolve(reference);
    }
    if (feed.members.every(member=>member.source === 'local')
      && owners.local?.status === 'available' && isRecord(owners.local.collections)) {
      const rows=Object.values(owners.local.collections).flatMap(value=>Array.isArray(value) ? value : [])
        .filter(row=>row?.url === input.url);
      const id=rows.length === 1 ? rows[0].localReferenceId : null;
      if (isManualFeedId(id) && feed.members.filter(member=>member.id === id).length === 1) {
        return resolve({source:'local',id});
      }
    }
    const key = 'manual:'+input.id, projection = projectFeedSources([feed], owners);
    const rows = projection.collections[key];
    const matches = rows.flatMap((row,index) => row.url === input.url ? [index] : []);
    if (projection.availability[key] !== 'resolved' || matches.length !== 1) {
      throw Object.assign(new Error('Manual selection changed or ambiguous.'), {code:'unresolved-members'});
    }
    return resolve(feed.members[matches[0]]);
  };
  // Gallery resolves the saved references without enabling or selecting playback.
  const gallerySnapshot = scope => {
    const inventory = store.list();
    if (!inventory.complete || !Array.isArray(inventory.feeds)
      || inventory.feeds.some(feed => !isRecord(feed) || !isManualFeedId(feed.id)
        || typeof feed.name !== 'string' || !feed.name.trim() || feed.name.length > 80)) {
      throw new Error('Manual feed inventory unavailable.');
    }
    const scopes = inventory.feeds.map(feed => ({
      id: `manual:${feed.id}`, label: `${feed.name} · manual feed`, status: 'available'
    }));
    const selected = scopes.find(item => item.id === scope);
    if (!selected) return { scopes, photos: [] };
    try {
      const feed = store.read(scope.slice('manual:'.length));
      if (!feed) throw new Error('Manual feed unavailable.');
      const owners = observeOwners({ preserveMembership: true });
      const projection = projectFeedSources([feed], owners);
      if (projection.availability[scope] !== 'resolved') throw new Error('Manual feed source unavailable.');
      const hasLocal = feed.members.some(member => member.source === 'local');
      const local = feed.members.every(member => member.source === 'local');
      const resolved = hasLocal ? resolveManualMembers(feed.members, owners) : [];
      const localPools = local ? [...new Set(resolved.map(item => item.observation?.pool))] : [];
      const pool = local ? (localPools.length === 1 && typeof localPools[0] === 'string' ? localPools[0] : 'Manual feed') : hasLocal ? 'Manual feed' : 'Google Photos';
      const photos = projection.collections[scope];
      const entries = /** @type {{source:'local'|'google'}[]} */ (feed.members).map((member,index) => ({
        pool:member.source === 'local' ? resolved[index].observation.pool : 'Google Photos',
        photo:photos[index], source:member.source
      }));
      return { scopes, photos, pool, entries };
    } catch {
      return { scopes: scopes.map(item => item.id === scope ? { ...item, status: 'unavailable' } : item), photos: [] };
    }
  };
  // ponytail: resolving a saved feed does not imply permission to play it.
  const playbackSnapshot = selectedIds => {
    if (typeof store.readEnabled !== 'function') throw new Error('Manual feed inventory unavailable.');
    const feeds = store.readEnabled(selectedIds);
    if (!Array.isArray(feeds) || feeds.some(feed => feed?.playbackEnabled !== true)) {
      throw new Error('Manual feed inventory unavailable.');
    }
    return projectFeedSources(feeds);
  };
  const readPlaybackControl = id => {
    if (typeof store.readPlaybackControl !== 'function') throw new Error('Manual feed control unavailable.');
    return store.readPlaybackControl(id);
  };
  const setPlaybackControl = (id, enabled, expected) => {
    if (typeof store.setPlaybackControl !== 'function') throw new Error('Manual feed control unavailable.');
    return store.setPlaybackControl(id, enabled, expected, () => {
      const feed = store.read(id);
      if (!feed) throw Object.assign(new Error('Manual feed not found.'), { code: 'not-found' });
      const result = projectFeedSources([feed]);
      if (result.availability[`manual:${id}`] !== 'resolved') {
        throw Object.assign(new Error('Manual feed source unavailable.'), { code: 'unresolved-members' });
      }
      return true;
    });
  };
  const rename = (id, name, expected) => {
    if (typeof store.rename !== 'function') throw new Error('Manual feed rename unavailable.');
    return store.rename(id, name, expected, nameKey => {
      const problem = nameProblem(nameKey, observeOwners({ skipGoogle: true }));
      if (problem) throw Object.assign(new Error('Manual feed name requires review.'), { code: problem });
      return true;
    });
  };
  // ponytail: additions and removals share one current local-source boundary.
  const validLocalSelection = (selected, sourceExpected, owners = observeOwners()) => {
    const source = isRecord(owners) ? owners.local : undefined;
    const collections = isRecord(source) && source.status === 'available' ? source.collections : null;
    const observe = createLocalOccurrenceSetObserver(collections);
    const resolved = resolveManualMembers(selected, isRecord(owners) ? owners : {});
    return Boolean(observe && typeof sourceExpected === 'string' && observe(resolved) === sourceExpected
      && typeof confirmLocalReference === 'function'
      && confirmLocalReference(selected[0],resolved[0]?.observation) === true);
  };
  // Only selected Google rows matter here; unrelated cached aliases must not block a feed edit.
  const googleSelectionConflicts = (selected, saved, owners) => {
    const locals = saved.members.filter(member => member.source === 'local');
    if (!locals.length) return false;
    const local = ownData(owners,'local'), google = ownData(owners,'google');
    const localRows = resolveManualMembers(locals,{local});
    const googleRows = resolveManualMembers(selected,{google});
    if (localRows.some(row => row.status !== 'resolved' && row.status !== 'missing')
      || googleRows.some(row => row.status !== 'resolved') || !Array.isArray(google?.items)) return true;
    const selectedRows = googleRows.map(row => google.items[row.observation.position]);
    return Boolean(localSourceProblem(localRows.filter(row => row.status === 'resolved'),
      {local,google:{status:'available',items:selectedRows}},{rejectLocalProxy:false}));
  };
  // ponytail: restore uses the same current-source gate as an ordinary addition.
  const validateAddition = (selected, saved, sourceExpected) => {
    const local = selected[0].source === 'local', hasLocal = saved.members.some(member => member.source === 'local');
    const owners = local || hasLocal ? observeOwners({includeSourceAliases:true}) : observeOwners();
    if ((local || hasLocal)
      && (typeof confirmLocalCollection !== 'function' || !confirmLocalCollection())) {
      throw Object.assign(new Error('Saved local collection changed.'), {code:'preview-conflict'});
    }
    if (local) {
      const resolved = resolveManualMembers(selected,isRecord(owners) ? owners : {});
      if (!validLocalSelection(selected,sourceExpected,owners) || localSourceProblem(resolved,owners)) {
        throw Object.assign(new Error('Local selection changed.'), {code:'preview-conflict'});
      }
    } else {
      const google = isRecord(owners) ? owners.google : undefined;
      const resolved = resolveManualMembers(selected, {google});
      if (!isRecord(google) || !Array.isArray(google.items) || resolved.some((entry, index) => {
        if (entry.status !== 'resolved') return true;
        const row = google.items[entry.observation.position];
        if (!isRecord(row) || typeof row.url !== 'string') return true;
        try { return getGooglePhotoMediaItemId(row.url) !== selected[index].id; } catch { return true; }
      })) throw Object.assign(new Error('Manual feed source unavailable.'), {code:'unresolved-members'});
      if (googleSelectionConflicts(selected,saved,owners)) {
        throw Object.assign(new Error('Manual feed selection changed.'), {code:'preview-conflict'});
      }
    }
    return true;
  };
  const append = (id, members, expected, sourceExpected) => {
    if (typeof store.append !== 'function') throw new Error('Manual feed additions unavailable.');
    return store.append(id, members, expected, (selected, saved) => validateAddition(selected,saved,sourceExpected));
  };
  const restoreMembers = (id, entries, expected, sourceExpected) => {
    if (typeof store.restoreMembers !== 'function') throw new Error('Manual feed restoration unavailable.');
    return store.restoreMembers(id, entries, expected, (selected, saved) => validateAddition(selected,saved,sourceExpected));
  };
  const removeMembers = (id, members, expected, sourceExpected, missingOnly = false) => {
    if (typeof store.removeMembers !== 'function') throw new Error('Manual feed removals unavailable.');
    const validate = missingOnly === true ? selected => {
      const local = selected[0].source === 'local';
      const owners = observeOwners({skipGoogle:local});
      const resolved = resolveManualMembers(selected,isRecord(owners) ? owners : {});
      return resolved.every(entry => entry.status === 'missing') && (!local
        || typeof confirmLocalMissing === 'function' && confirmLocalMissing(selected[0]) === true);
    } : members?.[0]?.source === 'local' ? selected => validLocalSelection(selected,sourceExpected) : undefined;
    return store.removeMembers(id, members, expected, validate);
  };
  const replaceMissing = (id, missing, replacement, expected, sourceExpected, observation) => {
    if (typeof store.replaceMissing !== 'function') throw new Error('Manual feed replacement unavailable.');
    return store.replaceMissing(id, missing, replacement, expected, (oldMember, newMember) => {
      const local = oldMember.source === 'local', saved = store.read(id);
      const hasLocal = saved?.members.some(member => member.source === 'local');
      const owners = local || hasLocal ? observeOwners({includeSourceAliases:true}) : observeOwners();
      const resolved = resolveManualMembers([oldMember], isRecord(owners) ? owners : {});
      if (resolved[0]?.status !== 'missing') return false;
      if (local) {
        const replacement = resolveManualMembers([newMember],isRecord(owners) ? owners : {});
        return typeof confirmLocalMissing === 'function' && confirmLocalMissing(oldMember) === true
          && validLocalSelection([newMember],sourceExpected,owners) && !localSourceProblem(replacement,owners);
      }
      if (hasLocal && (typeof confirmLocalCollection !== 'function' || !confirmLocalCollection())) return false;
      // ponytail: cache scope binds the selected proxy URL to its Google ID; manual scopes can deduplicate different owners.
      if (!isRecord(observation) || observation.scope !== 'google-cache') return false;
      const selected = resolveGoogleSelection({observations:[observation]},owners)[0];
      return selected?.source === 'google' && selected.id === newMember.id
        && !googleSelectionConflicts([newMember],saved,owners);
    });
  };
  const moveMember = (id, member, position, expected, sourceExpected) => {
    if (typeof store.moveMember !== 'function') throw new Error('Manual feed ordering unavailable.');
    return store.moveMember(id, member, position, expected, selected => validLocalSelection(selected,sourceExpected));
  };
  const deleteFeed = (id, expected) => {
    if (typeof store.deleteFeed !== 'function' || typeof canDeleteFeed !== 'function') throw new Error('Manual feed deletion unavailable.');
    return store.deleteFeed(id, expected, () => canDeleteFeed(id));
  };
  return { resolveGoogleSelection, resolveManualSelection, preview, create, list, read, inspectCache, gallerySnapshot, playbackSnapshot, readPlaybackControl, setPlaybackControl, rename, append, restoreMembers, removeMembers, replaceMissing, moveMember, deleteFeed };
};

module.exports = { createManualFeedService, validExclusionReasons };
