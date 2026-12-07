// @ts-check
const { isRecord, isManualReference, resolveManualMembers } = require('../domain/manualFeedIdentity.js');
const { getGooglePhotoMediaItemId } = require('./googlePhotosCache.js');
const { decodeCreate, isManualFeedId } = require('./manualFeedStore.js');
const { createLocalOccurrenceSetObserver } = require('../domain/occurrenceCuration.js');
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

const exclusionKeys = ['missing-url', 'rating', 'broken', 'source', 'keyword', 'other'];
/** @param {unknown} value @param {number} expected @returns {value is Record<string,number>} */
const validExclusionReasons = (value, expected) => isRecord(value)
  && Object.entries(value).every(([key, count]) => exclusionKeys.includes(key) && typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
  && /** @type {number[]} */ (Object.values(value)).reduce((total, count) => total + count, 0) === expected;

/** Coordinate current source observations with the transactional owner.
 * Source snapshots and SQLite are not a cross-process transaction; callers
 * must supply synchronous current observations and enforce writer ownership.
 * @param {{store: {create: Function, withCreatePreview: Function, read: Function, list: Function, readEnabled?: Function, readPlaybackControl?: Function, setPlaybackControl?: Function, rename?: Function, append?: Function, removeMembers?: Function, replaceMissingLocal?: Function, moveMember?: Function, deleteFeed?: Function}, observeOwners: (options?: {skipGoogle?: boolean, preserveMembership?: boolean}) => unknown, previewVisibility?: (id:string, rows:any[]) => unknown, inspectCachedMedia?: (id:string) => unknown, canDeleteFeed?: (id:string) => unknown, confirmLocalReference?: (reference:any, observation:any) => boolean, confirmLocalMissing?: (reference:any) => boolean, confirmLocalCollection?: () => boolean}} options */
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
    const owners = observeOwners(), hasLocal = decoded.members.some(member => member?.source === 'local');
    const local = hasLocal ? ownData(owners, 'local') : null;
    const collections = hasLocal ? ownData(local, 'collections') : null;
    const observeLocal = hasLocal && ownData(local, 'status') === 'available'
      ? createLocalOccurrenceSetObserver(collections) : null;
    const effective = hasLocal ? {local:observeLocal ? {status:'available',collections} : {status:'unavailable'},
      google:ownData(owners,'google')} : owners;
    const resolved = resolveManualMembers(decoded.members, isRecord(effective) ? effective : {});
    let reason = nameProblem(decoded.nameKey, effective)
      || (resolved.some(member => member.status !== 'resolved') ? 'unresolved-members' : null);
    const localStamp = hasLocal && !reason && observeLocal ? observeLocal(resolved) : null;
    if (hasLocal && !reason && !localStamp) reason = 'owner-unavailable';
    return { name: decoded.name, members: resolved, canCreate: reason === null, reason, localStamp };
  };
  /** @param {unknown} input */
  const requireDecoded = input => {
    const decoded = decodeCreate(input);
    if (!decoded) throw new Error('Invalid manual feed request.');
    return decoded;
  };
  /** Resolve current Google observations from the cache or a saved feed.
   * This proves current membership and identity, not bytes or connectivity. @param {unknown} input */
  const resolveGoogleSelection = input => {
    if (!isRecord(input) || Object.keys(input).some(key => key !== 'observations')
      || !Array.isArray(input.observations) || input.observations.length < 1 || input.observations.length > 200
      || input.observations.some(item => !isRecord(item)
        || !(item.scope === 'google-cache' || typeof item.scope === 'string'
          && item.scope.startsWith('manual:') && isManualFeedId(item.scope.slice('manual:'.length)))
        || typeof item.url !== 'string' || !item.url || item.url.length > 8192 || item.url.trim() !== item.url
        || Object.keys(item).some(key => !['scope', 'url'].includes(key)))) {
      throw Object.assign(new Error('Invalid Google selection.'), { code: 'invalid' });
    }
    const owners = observeOwners(), google = isRecord(owners) ? owners.google : undefined;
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
      const {localStamp, ...assessment} = assess(decoded);
      return {...assessment, revision:localStamp ? `${revision}.${localStamp}` : revision};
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
    const delimiter = hasLocal ? expected.lastIndexOf('.') : -1;
    const storeExpected = hasLocal ? expected.slice(0, delimiter) : expected;
    const sourceExpected = hasLocal ? expected.slice(delimiter + 1) : null;
    if (hasLocal && (delimiter < 1 || typeof sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(sourceExpected))) {
      throw Object.assign(new Error('Invalid manual feed preview.'), {code:'invalid'});
    }
    const payload = { requestId: decoded.requestId, name: decoded.name, members: decoded.members };
    return store.create(payload, (/** @type {string} */ revision) => {
      if (revision !== storeExpected) throw Object.assign(new Error('Manual feed preview changed.'), {code:'preview-conflict'});
      const current = assess(decoded);
      if (!current.canCreate) throw Object.assign(new Error('Manual feed selection is no longer ready.'), { code: current.reason });
      if (hasLocal && current.localStamp !== sourceExpected) throw Object.assign(new Error('Manual feed preview changed.'), {code:'preview-conflict'});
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
      return {...result,[status]:result[status] + 1};
    }, {nonempty:0,missing:0,unavailable:0});
    return {id,total:saved.members.length,...counts};
  };
  /** Summaries contain only stored counts; they do not assert source health. */
  const list = () => store.list();
  /** Resolve current source observations without returning private photo rows.
   * @param {string} id */
  const read = id => {
    const saved = store.read(id);
    if (!saved) return null;
    const owners = observeOwners();
    const members = resolveManualMembers(saved.members, isRecord(owners) ? owners : {});
    let visibleCount = null, exclusionReasons = null;
    try {
      const key = `manual:${id}`;
      const projection = projectFeedSources([saved], owners);
      if (projection.availability[key] === 'resolved' && typeof previewVisibility === 'function') {
        const preview = previewVisibility(id, projection.collections[key]);
        // ponytail: preview is synchronous; contain an unexpected async rejection.
        if (preview && typeof /** @type {{then?:unknown}} */ (preview).then === 'function') {
          Promise.resolve(preview).catch(() => {});
          throw new Error('Preview must be synchronous.');
        }
        if (isRecord(preview) && typeof preview.count === 'number' && Number.isSafeInteger(preview.count) && preview.count >= 0
          && preview.count <= members.length && validExclusionReasons(preview.reasons, members.length - preview.count)) {
          visibleCount = preview.count; exclusionReasons = { ...preview.reasons };
        }
      }
    } catch { /* ponytail: an uncertain preview never blocks reference inspection. */ }
    return { ...saved, members, visibleCount, exclusionReasons };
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
      || Object.keys(input).some(key => !['id','url'].includes(key))) {
      throw Object.assign(new Error('Invalid manual selection.'), {code:'invalid'});
    }
    const feed = store.read(input.id), owners = observeOwners({preserveMembership:true});
    if (!feed || !isRecord(owners)) throw Object.assign(new Error('Manual selection unavailable.'), {code:'unresolved-members'});
    const key = `manual:${input.id}`, projection = projectFeedSources([feed], owners);
    const rows = projection.collections[key];
    const matches = rows.flatMap((row,index) => row.url === input.url ? [index] : []);
    if (projection.availability[key] !== 'resolved' || matches.length !== 1) {
      throw Object.assign(new Error('Manual selection changed or ambiguous.'), {code:'unresolved-members'});
    }
    const reference = feed.members[matches[0]];
    if (reference.source === 'google') return {reference};
    const resolved = resolveManualMembers([reference], owners);
    const observer = createLocalOccurrenceSetObserver(owners.local?.collections);
    const sourceExpected = observer?.(resolved);
    if (!sourceExpected || !validLocalSelection([reference], sourceExpected, owners)) {
      throw Object.assign(new Error('Local selection changed.'), {code:'unresolved-members'});
    }
    return {reference,sourceExpected};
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
      const entries = hasLocal ? resolved.map((item,index) => ({pool:feed.members[index].source === 'local' ? item.observation.pool : 'Google Photos', photo:photos[index]})) : undefined;
      return { scopes, photos, pool, ...(entries ? {entries} : {}) };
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
  const append = (id, members, expected, sourceExpected) => {
    if (typeof store.append !== 'function') throw new Error('Manual feed additions unavailable.');
    return store.append(id, members, expected, (selected, saved) => {
      const owners = observeOwners(), local = selected[0].source === 'local';
      if ((local || saved.members.some(member => member.source === 'local'))
        && (typeof confirmLocalCollection !== 'function' || !confirmLocalCollection())) {
        throw Object.assign(new Error('Saved local collection changed.'), {code:'preview-conflict'});
      }
      if (local) {
        if (!validLocalSelection(selected,sourceExpected,owners)) {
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
      }
      return true;
    });
  };
  const removeMembers = (id, members, expected, sourceExpected, missingOnly = false) => {
    if (typeof store.removeMembers !== 'function') throw new Error('Manual feed removals unavailable.');
    return store.removeMembers(id, members, expected, selected => {
      if (!missingOnly) return validLocalSelection(selected,sourceExpected);
      const owners = observeOwners({skipGoogle:true});
      const resolved = resolveManualMembers(selected,isRecord(owners) ? owners : {});
      return resolved[0]?.status === 'missing' && typeof confirmLocalMissing === 'function'
        && confirmLocalMissing(selected[0]) === true;
    });
  };
  const replaceMissingLocal = (id, missing, replacement, expected, sourceExpected) => {
    if (typeof store.replaceMissingLocal !== 'function') throw new Error('Manual feed replacement unavailable.');
    return store.replaceMissingLocal(id, missing, replacement, expected, (oldMember, newMember) => {
      const owners = observeOwners({skipGoogle:true});
      const resolved = resolveManualMembers([oldMember], isRecord(owners) ? owners : {});
      return resolved[0]?.status === 'missing' && typeof confirmLocalMissing === 'function'
        && confirmLocalMissing(oldMember) === true && validLocalSelection([newMember],sourceExpected,owners);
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
  return { resolveGoogleSelection, resolveManualSelection, preview, create, list, read, inspectCache, gallerySnapshot, playbackSnapshot, readPlaybackControl, setPlaybackControl, rename, append, removeMembers, replaceMissingLocal, moveMember, deleteFeed };
};

module.exports = { createManualFeedService, validExclusionReasons };
