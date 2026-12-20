import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPhotoByUrl } from './src/state/frameSelectors.js';

test('current-frame and active aliases are found without reading the playback list', () => {
  const primary = { url: 'synthetic:primary' };
  const secondary = { url: 'synthetic:secondary' };
  const active = { url: 'synthetic:active' };
  const activeSecond = { url: 'synthetic:active-second' };
  const state = {
    currentFrame: { primary, secondary }, activePhoto: active, activeSecondPhoto: activeSecond,
    get photosList() { throw new Error('Playback list should not be read for a current photo'); }
  };
  for (const photo of [primary, secondary, active, activeSecond]) {
    assert.strictEqual(findPhotoByUrl(state, photo.url), photo);
  }
});

test('photo lookup preserves frame and alias precedence, list order and fallback', () => {
  const primary = { url: 'synthetic:shared', source: 'frame-primary' };
  const secondary = { url: 'synthetic:shared', source: 'frame-secondary' };
  const active = { url: 'synthetic:shared', source: 'active' };
  const activeSecond = { url: 'synthetic:shared', source: 'active-second' };
  const first = { url: 'synthetic:shared', source: 'list-first' };
  const second = { url: 'synthetic:shared', source: 'list-second' };
  const state = { currentFrame: { primary, secondary }, activePhoto: active,
    activeSecondPhoto: activeSecond, photosList: [first, second] };
  assert.strictEqual(findPhotoByUrl(state, primary.url), primary);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary } }, primary.url), secondary);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary: null } }, primary.url), active);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary: null }, activePhoto: null }, primary.url), activeSecond);
  const listOnly = { currentFrame: { primary: null, secondary: null }, photosList: [null, first, second] };
  assert.strictEqual(findPhotoByUrl(listOnly, primary.url), first);
  assert.strictEqual(findPhotoByUrl({ ...listOnly, photosList: new Set([first, second]) }, primary.url), first);
  const fallback = { url: 'synthetic:fallback' };
  assert.strictEqual(findPhotoByUrl(listOnly, 'synthetic:missing', fallback), fallback);
  assert.strictEqual(findPhotoByUrl(null, 'synthetic:missing', fallback), fallback);
  assert.strictEqual(findPhotoByUrl(listOnly, '', fallback), fallback);
});

test('a newer snapshot confirms an edit only when every photo alias agrees', async () => {
  const { snapshotHasPhotoPatch } = await import('./src/state/frameSelectors.js');
  const photo = {url:'synthetic:a',rating:8,cropPercent:35,cropPositionY:40};
  const frame = {primary:photo,secondary:null,crop:{primaryPercent:35,primaryPositionY:40}};
  const state = {currentFrame:frame,activePhoto:photo,activeSecondPhoto:null,photosList:[photo,{...photo}]};
  assert.equal(snapshotHasPhotoPatch(state,photo.url,{rating:8}),true);
  assert.equal(snapshotHasPhotoPatch(state,photo.url,{cropPercent:35,cropPositionY:40}),true);
  assert.equal(snapshotHasPhotoPatch({...state,photosList:[photo,{...photo,rating:7}]},photo.url,{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch({...state,currentFrame:{...frame,crop:{...frame.crop,primaryPercent:34}}},
    photo.url,{cropPercent:35}),false);
  assert.equal(snapshotHasPhotoPatch({...state,activePhoto:{...photo,rating:7}},photo.url,{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch({...state,photosList:[]},photo.url,{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch(state,'synthetic:missing',{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch({...state,photosList:null},photo.url,{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch(state,photo.url,{}),false);
});

test('versioned snapshots reject malformed and incomplete compact updates', async () => {
  const {decodeCompactSnapshot}=await import('./src/state/frameSelectors.js');
  const frame={layout:'split',primary:{url:'a'},secondary:{url:'b'},crop:{},context:{}};
  const base={photosList:[{url:'a'}],photoListRevision:'fixture-revision',theme:'original',currentFrame:frame};
  const {cache}=decodeCompactSnapshot(null,base);
  const compact={photoListRevision:'fixture-revision',photoListUnchanged:true,theme:'changed',currentFrame:frame};
  const {photoListUnchanged:_,...missingMarker}=compact;
  const {theme:__,...missingField}=compact;
  const {secondary:___,...incompleteFrame}=frame;
  for (const invalid of [missingMarker,{...compact,photoListUnchanged:false},missingField,
    {...compact,currentFrame:incompleteFrame},{photosList:null,photoListRevision:'other'}]) {
    assert.equal(decodeCompactSnapshot(cache,invalid).needsRefresh,true,'invalid versioned update must request a complete read');
  }
  assert.equal(decodeCompactSnapshot(cache,compact).needsRefresh,false,'the complete compact update remains accepted');
  const incompleteFull={...base,photoListRevision:'new-revision'}; delete incompleteFull.theme;
  assert.equal(decodeCompactSnapshot(cache,incompleteFull).needsRefresh,true,'a versioned full update must retain known view fields');
  assert.equal(decodeCompactSnapshot(cache,{photosList:[{url:'fixture'}],theme:'fixture'}).needsRefresh,true,
    'an unversioned packet must request the current protocol');
});

test('socket snapshots require a valid photo-list revision', async () => {
  const { decodeCompactSnapshot } = await import('./src/state/frameSelectors.js');
  const { cache } = decodeCompactSnapshot(null, { photosList: [], photoListRevision: 'current' });
  for (const prior of [null, cache]) {
    for (const packet of [null, undefined, [], 1, {}, {photosList: []},
      {photosList: [], photoListRevision: ''}, {photosList: [], photoListRevision: 1}]) {
      assert.equal(decodeCompactSnapshot(prior, packet).needsRefresh, true);
    }
  }
});

test('compact snapshot reuses only the matching authoritative list', async () => {
  const { decodeCompactSnapshot } = await import('./src/state/frameSelectors.js');
  const list = [{url:'fixture:a',rating:7},{url:'fixture:a',rating:1}];
  const full = {photosList:list,photoListRevision:'first',theme:'one'};
  const first = decodeCompactSnapshot(null,full);
  assert.deepEqual(first.snapshot,{photosList:list,theme:'one'});
  assert.strictEqual(first.cache.photosList,list);
  const compact = {photoListUnchanged:true,photoListRevision:'first',theme:'two'};
  const updated = decodeCompactSnapshot(first.cache,compact);
  assert.strictEqual(updated.snapshot.photosList,list);
  assert.equal(updated.snapshot.theme,'two');
  assert.equal(Object.hasOwn(updated.snapshot,'photoListUnchanged'),false);
  assert.equal(Object.hasOwn(updated.snapshot,'photoListRevision'),false);
  assert.deepEqual(decodeCompactSnapshot(first.cache,{...compact,photoListRevision:'different'}),
    {cache:null,snapshot:null,needsRefresh:true});
  assert.equal(decodeCompactSnapshot(null,compact).needsRefresh,true);
  assert.equal(decodeCompactSnapshot(first.cache,{...compact,photosList:list}).needsRefresh,true);
  assert.equal(decodeCompactSnapshot(first.cache,{photosList:list}).needsRefresh,true,'unversioned full packets are refused');
  assert.equal(decodeCompactSnapshot(first.cache,{photosList:null,photoListRevision:'second'}).cache,null);
  const replaced = decodeCompactSnapshot(first.cache,{photosList:[{url:'fixture:b'}],photoListRevision:'second'});
  assert.equal(decodeCompactSnapshot(replaced.cache,compact).needsRefresh,true);
});


test('full state validation rejects incomplete photo and view snapshots', async () => {
  const { hasCompletePhotoSnapshot, hasRequiredViewSnapshot } = await import('./src/state/frameSelectors.js');
  const valid = { theme:'Zen Retreat', widgets:{}, photosList:[], slideshowRevision:'fixture',
    fallbackConsentRevision:'00000000-0000-0000-0000-000000000000:1', activePhoto:null, activeSecondPhoto:null,
    currentFrame:{layout:'single',primary:null,secondary:null,crop:{},context:{}} };
  assert.equal(hasCompletePhotoSnapshot(valid),true);
  assert.equal(Boolean(hasRequiredViewSnapshot(valid)),true);
  for (const invalid of [null,{}, {...valid,photosList:null}, {...valid,fallbackConsentRevision:'bad'},
    {...valid,currentFrame:{layout:'single'}}]) assert.equal(hasCompletePhotoSnapshot(invalid),false);
  for (const invalid of [null,{}, {...valid,theme:null}, {...valid,widgets:[]}]) {
    assert.equal(Boolean(hasRequiredViewSnapshot(invalid)),false);
  }
});

test('category selection preserves distinct pool names', async () => {
  const { normalizeCategoryName, normalizeCategorySelection, isCategorySelected } = await import('./src/state/categorySelection.js');
  assert.equal(normalizeCategoryName('toString'), 'toString');
  for (const [singular, plural] of [['Liminal Space', 'Liminal Spaces'], ['AI Creation', 'AI Creations']]) {
    assert.deepEqual(normalizeCategorySelection([` ${singular} `, plural, singular]), [singular, plural]);
    assert.equal(isCategorySelected({ playback: { selectedCategories: [singular] } }, plural), false);
  }
});

test('complete current snapshot receipts reject partial state', async () => {
  const { readCompleteSnapshot } = await import('./src/state/frameSelectors.js');
  assert.equal(typeof readCompleteSnapshot, 'function');
  const valid = { allowOpenAiFallback:false, theme:'fixture', widgets:{}, photosList:[],
    slideshowRevision:'fixture', fallbackConsentRevision:'00000000-0000-0000-0000-000000000000:1',
    activePhoto:null, activeSecondPhoto:null, currentCategory:'Fixture',
    currentFrame:{layout:'single',primary:null,secondary:null,crop:{},context:{}} };
  const original = structuredClone(valid);
  assert.equal(readCompleteSnapshot(valid)?.theme, 'fixture');
  assert.equal(readCompleteSnapshot({state:valid})?.theme, 'fixture');
  for (const invalid of [null, {}, {state:{theme:'fixture'}},
    {...valid,allowOpenAiFallback:'false'}, {...valid,photosList:null},
    {...valid,fallbackConsentRevision:'bad'}, {...valid,currentFrame:{layout:'single'}},
    {...valid,widgets:[]}]) {
    assert.equal(readCompleteSnapshot(invalid), null);
  }
  assert.deepEqual(valid, original, 'decoding must not mutate the receipt');
});

test('missing canonical frame stays empty instead of reviving old photo aliases', async () => {
  const { getCurrentFrame, normalizeSnapshot, applyPhotoUpdate, patchPhotoInSnapshot } = await import('./src/state/frameSelectors.js');
  const photo={url:'synthetic:old',rating:4};
  const partial={activePhoto:photo,activeSecondPhoto:photo,currentCategory:'Old',photosList:[photo]};
  const empty=getCurrentFrame(partial);
  assert.equal(empty.primary,null);assert.equal(empty.secondary,null);assert.equal(empty.layout,'single');
  assert.deepEqual(empty.context.categories,[]);
  assert.equal(getCurrentFrame(null).primary,null,'uninitialized startup still has a neutral frame');
  assert.equal(normalizeSnapshot(partial).currentFrame,undefined,'an incomplete state is not promoted into a current frame');
  assert.strictEqual(applyPhotoUpdate(partial,{url:'synthetic:new'}),partial);
  assert.strictEqual(patchPhotoInSnapshot(partial,photo.url,{rating:8}),partial);
});

test('canonical empty frame does not revive stale active-photo aliases', async () => {
  const { readCompleteSnapshot, getFramePhoto } = await import('./src/state/frameSelectors.js');
  const stale={url:'synthetic:old'};
  const input={allowOpenAiFallback:false,theme:'fixture',widgets:{},photosList:[],slideshowRevision:'current',
    fallbackConsentRevision:'00000000-0000-0000-0000-000000000000:1',
    activePhoto:stale,activeSecondPhoto:stale,
    currentFrame:{layout:'single',primary:null,secondary:null,crop:{},context:{categories:[]}}};
  const result=readCompleteSnapshot(input);
  assert.ok(result);
  assert.equal(result.activePhoto,null);assert.equal(result.activeSecondPhoto,null);
  assert.equal(getFramePhoto(result),null);
  assert.equal(input.activePhoto,stale,'normalization does not mutate the incoming observation');
});
