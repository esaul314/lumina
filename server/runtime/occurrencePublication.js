// @ts-check
const { isDeepStrictEqual } = require('node:util');
const { planOccurrenceCuration, createOccurrenceObserver, observeSavedDocument } = require('../domain/occurrenceCuration.js');
const { filterVisiblePhotos, selectSmartPhoto } = require('../domain/selectors.js');
const { buildDomainState, buildSnapshot, applyDomainState, publicPhoto, publicSnapshot } = require('../domain/snapshot.js');
const { readPhotoCuration, occurrenceRuntimeFeeds } = require('../config/collectionsCodec.js');
const { getMutationGeneration } = require('../config/atomicFile.js');

/** Read only allowlisted row positions and keyed observations.
 * @param {Parameters<typeof readPhotoCuration>[0]} options
 * @param {typeof readPhotoCuration} [read] */
function readOccurrenceView(options, read = readPhotoCuration) {
  const {snapshot, raw, current} = read(options);
  const runtime = occurrenceRuntimeFeeds(options.collections, options.normalizeFeeds);
  const persisted = occurrenceRuntimeFeeds(snapshot.feeds, options.normalizeFeeds);
  const admissionStable = options.admissionGeneration === undefined || options.admissionGeneration === getMutationGeneration();
  const editable = admissionStable && current.editable && runtime !== null && persisted !== null && isDeepStrictEqual(runtime, persisted);
  // Saved positions and saved curation values must come from the same owner.
  const rows = Object.entries(snapshot.feeds).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
    .flatMap(([pool, values]) => values.flatMap((row,index) => row?.url === options.url ? [{pool,index}] : []));
  // ponytail: hash a large feed once per bounded read, not once per row.
  const observe = editable ? createOccurrenceObserver(options.collections) : null;
  const observeSaved = editable ? createOccurrenceObserver(snapshot.feeds) : null;
  return {url:options.url, editable, reason:editable ? '' : (!admissionStable ? 'Photo sources changed during review. Refresh and review again.'
    : current.reason || 'Saved and runtime feeds differ; occurrence editing is unavailable.'),
    rawExpected:editable ? observeSavedDocument(raw) : null,
    count:rows.length, occurrences:rows.slice(0,20).map((target,index) => ({...target,
      scoreState:current.occurrences[index].scoreState, savedScore:current.occurrences[index].savedScore,
      membership:current.occurrences[index].membership,
      expected:observe ? observe({...target,url:options.url}) : null,
      savedExpected:observeSaved ? observeSaved({...target,url:options.url}) : null}))};
}

/** Stage a single committed row and its visible playback projection. A URL-only
 * feed must match exactly one eligible local occurrence before it can be edited.
 * Missing or ambiguous provenance is a conflict, not permission to guess.
 * @param {import('../domain/snapshot').LegacyState} state
 * @param {import('../domain/types').CollectionsState} collections
 * @param {import('../domain/snapshot').RuntimeOverrides} context
 * @param {{url:string,pool:string,index:number,expected:string,patch:import('../domain/photoCuration').CurationPatch}} request
 * @param {import('../domain/types').ReducerEnvironment} env
 */
function planPublication(state, collections, context, request, env = {}) {
  const feeds = planOccurrenceCuration(collections, request);
  if (!feeds) return null;
  const domain = buildDomainState(state, collections, context);
  // A URL-only secondary frame cannot identify which duplicate it depicts.
  if (state.activeSecondPhoto?.url === request.url) return null;
  const matching = domain.library.photosList.filter(row => row.url === request.url);
  if (matching.length > 1 || (!matching.length && domain.playback.activePhotoUrl === request.url)) return null;
  let visibleTarget = false;
  if (matching.length) {
    const candidates = domain.playback.selectedCategories.flatMap(pool => {
      if (context.externalCollections?.[pool] != null) return [];
      return (collections[pool] || []).flatMap((row, index) =>
        row?.url === request.url && filterVisiblePhotos([row], domain.config.excludedKeywords).length
          && isDeepStrictEqual({...row, category:pool}, matching[0]) ? [{pool,index}] : []);
    });
    if (candidates.length !== 1) return null;
    visibleTarget = candidates[0].pool === request.pool && candidates[0].index === request.index;
  }
  const nextCollections = {...domain.library.collections, [request.pool]:domain.library.collections[request.pool]
    .map((row,index) => index === request.index ? {...row,...request.patch} : row)};
  const nextPhotos = domain.library.photosList.flatMap(row => row.url !== request.url || !visibleTarget ? [row]
    : request.patch.rating === 1 ? [] : [{...row,...request.patch}]);
  let next = {...domain, library:{...domain.library, collections:nextCollections, photosList:nextPhotos}};
  const removedActive = visibleTarget && request.patch.rating === 1 && domain.playback.activePhotoUrl === request.url;
  if (removedActive) {
    // Keep the removed row as an ineligible lookup only during selection so
    // the existing selector can rotate from its pool to the next eligible pool.
    const selectionState = {...next, library:{...next.library,
      photosList:[{...matching[0],rating:1}, ...nextPhotos]}};
    const selected = selectSmartPhoto({state:selectionState, now:env.now || new Date(), rng:env.rng || Math.random});
    const activePhotoUrl = selected?.url || null;
    next = {...next, playback:{...next.playback, activePhotoUrl,
      splitSeed:activePhotoUrl !== domain.playback.activePhotoUrl ? next.playback.splitSeed + 1 : next.playback.splitSeed}};
  }
  // Force frame construction before the durable write, so known projection
  // errors cannot leave a committed edit without an attempted publication.
  buildSnapshot(next);
  return {feeds, next, removedActive};
}

/** Commit before publishing one guarded occurrence to runtime and playback.
 * The writer must synchronously commit or reconcile the exact staged feeds.
 * After durable publication, return committed status even if an announcement fails.
 * A lost HTTP response still requires client-side reconciliation.
 * @param {{state:import('../domain/snapshot').LegacyState,collections:import('../domain/types').CollectionsState,
 * context:import('../domain/snapshot').RuntimeOverrides,request:Parameters<typeof planPublication>[3],
 * commit:(request:Parameters<typeof planPublication>[3])=>unknown,
 * emit:(event:string,payload:unknown)=>unknown,env?:import('../domain/types').ReducerEnvironment}} options
 */
function publishOccurrenceCuration({state, collections, context, request, commit, emit, env = {}}) {
  const plan = planPublication(state, collections, context, request, env);
  if (!plan) return null;
  const written = commit(request);
  if (written === null) return null; // Conflict before publication, not a successful save.
  if (!isDeepStrictEqual(written, plan.feeds)) throw new Error('Occurrence commit did not confirm the staged feeds.');
  // applyDomainState normally normalizes every collection; use a detached store
  // so unrelated raw saved rows remain untouched in the compatibility owner.
  const snapshot = applyDomainState(state, {}, plan.next);
  collections[request.pool] = /** @type {import('../domain/types').Photo[]} */ (plan.feeds[request.pool]);
  // Full state precedes the photo hint so a retained frame is evaluated
  // against the updated public playback list before a client sees selection.
  const announcements = [
    ['state-sync', () => publicSnapshot(state)],
    ...(plan.removedActive ? [['photo-update', () => publicPhoto(state.activePhoto ?? null)]] : [])
  ];
  const failedAnnouncements = [];
  for (const [event, payload] of announcements) {
    try { emit(event, payload()); } catch { failedAnnouncements.push(event); }
  }
  return {snapshot, failedAnnouncements};
}

module.exports = { planPublication, publishOccurrenceCuration, readOccurrenceView };
