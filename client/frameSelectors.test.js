import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPhotoByUrl } from './src/state/frameSelectors.js';

test('current frame photos are found without reading the playback list', () => {
  const primary = { url: 'synthetic:primary' };
  const secondary = { url: 'synthetic:secondary' };
  const state = {
    currentFrame: { primary, secondary },
    get photosList() { throw new Error('Playback list should not be read for a current photo'); }
  };
  for (const photo of [primary, secondary]) {
    assert.strictEqual(findPhotoByUrl(state, photo.url), photo);
  }
});

test('photo lookup preserves frame precedence, list order and fallback', () => {
  const primary = { url: 'synthetic:shared', source: 'frame-primary' };
  const secondary = { url: 'synthetic:shared', source: 'frame-secondary' };
  const stale = { url: 'synthetic:shared', source: 'stale-flat-alias' };
  const first = { url: 'synthetic:shared', source: 'list-first' };
  const second = { url: 'synthetic:shared', source: 'list-second' };
  const state = { currentFrame: { primary, secondary }, activePhoto: stale, photosList: [first, second] };
  assert.strictEqual(findPhotoByUrl(state, primary.url), primary);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary } }, primary.url), secondary);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary: null } }, primary.url), first);
  const listOnly = { currentFrame: { primary: null, secondary: null }, photosList: [null, first, second] };
  assert.strictEqual(findPhotoByUrl(listOnly, primary.url), first);
  assert.strictEqual(findPhotoByUrl({ ...listOnly, photosList: new Set([first, second]) }, primary.url), first);
  const fallback = { url: 'synthetic:fallback' };
  assert.strictEqual(findPhotoByUrl(listOnly, 'synthetic:missing', fallback), fallback);
  assert.strictEqual(findPhotoByUrl(null, 'synthetic:missing', fallback), fallback);
  assert.strictEqual(findPhotoByUrl(listOnly, '', fallback), fallback);
});

test('a newer snapshot confirms an edit only when the frame and list agree', async () => {
  const { snapshotHasPhotoPatch } = await import('./src/state/frameSelectors.js');
  const photo = {url:'synthetic:a',rating:8,cropPercent:35,cropPositionY:40};
  const frame = {layout:'single',primary:photo,secondary:null,crop:{primaryPercent:35,primaryPositionY:40},context:{}};
  const state = {currentFrame:frame,photosList:[photo,{...photo}]};
  assert.equal(snapshotHasPhotoPatch(state,photo.url,{rating:8}),true);
  assert.equal(snapshotHasPhotoPatch(state,photo.url,{cropPercent:35,cropPositionY:40}),true);
  assert.equal(snapshotHasPhotoPatch({...state,photosList:[photo,{...photo,rating:7}]},photo.url,{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch({...state,currentFrame:{...frame,crop:{...frame.crop,primaryPercent:34}}},
    photo.url,{cropPercent:35}),false);
  assert.equal(snapshotHasPhotoPatch({...state,currentFrame:{...frame,primary:{...photo,rating:7}}},photo.url,{rating:8}),false);
  assert.equal(snapshotHasPhotoPatch({...state,currentFrame:{...frame,layout:'split',secondary:{...photo,rating:7}}},photo.url,{rating:8}),false);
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
  assert.equal(Object.hasOwn(result,'activePhoto'),false);assert.equal(Object.hasOwn(result,'activeSecondPhoto'),false);
  assert.equal(getFramePhoto(result),null);
  assert.equal(input.activePhoto,stale,'normalization does not mutate the incoming observation');
});


test('alias-free current frames are complete and strip stale aliases', async () => {
  const { hasCompletePhotoSnapshot, readCompleteSnapshot } = await import('./src/state/frameSelectors.js');
  const photo = {url:'synthetic:current',rating:8};
  const currentFrame = {layout:'single',primary:photo,secondary:null,crop:{},context:{categories:[]}};
  const input = {allowOpenAiFallback:false,theme:'fixture',widgets:{},photosList:[photo],
    slideshowRevision:'current',fallbackConsentRevision:'00000000-0000-0000-0000-000000000000:1',currentFrame};
  assert.equal(hasCompletePhotoSnapshot(input),true);
  const decoded = readCompleteSnapshot(input);
  assert.equal(decoded.currentFrame.primary.url,photo.url);
  assert.equal(Object.hasOwn(decoded,'activePhoto'),false);
  assert.equal(Object.hasOwn(decoded,'activeSecondPhoto'),false);
  const oldAliases = {...input,activePhoto:{url:'synthetic:stale'},activeSecondPhoto:{url:'synthetic:stale-second'}};
  const normalized = readCompleteSnapshot(oldAliases);
  assert.equal(Object.hasOwn(normalized,'activePhoto'),false);
  assert.equal(Object.hasOwn(normalized,'activeSecondPhoto'),false);
  assert.equal(oldAliases.activePhoto.url,'synthetic:stale');
});

test('photo lookup ignores stale flat aliases outside frame and list', () => {
  const state = {currentFrame:{primary:null,secondary:null},photosList:[{url:'synthetic:other'}],
    activePhoto:{url:'synthetic:stale'},activeSecondPhoto:{url:'synthetic:stale-second'}};
  assert.equal(findPhotoByUrl(state,'synthetic:stale'),null);
  assert.equal(findPhotoByUrl(state,'synthetic:stale-second'),null);
});

test('photo confirmation requires an observed canonical frame', async () => {
  const { snapshotHasPhotoPatch } = await import('./src/state/frameSelectors.js');
  const photo={url:'synthetic:photo',rating:8};
  for (const currentFrame of [undefined,null,{},[],{primary:photo,secondary:null},
    {primary:photo,secondary:null,crop:null},{primary:photo,secondary:{},crop:{}},
    {primary:photo,secondary:{url:''},crop:{}},{primary:[],secondary:null,crop:{}}]) {
    assert.equal(snapshotHasPhotoPatch({photosList:[photo],currentFrame},photo.url,{rating:8}),false);
  }
});


test('canonical frame normalization preserves category serialization', async () => {
  const { normalizeSnapshot } = await import('./src/state/frameSelectors.js');
  const { getSelectedCategories, serializeCategorySelection } = await import('./src/state/categorySelection.js');
  for (const categories of [[],['  A  ','B','A'],['Liminal Space','Liminal Spaces'],['one,two','third']]) {
    const snapshot={playback:{selectedCategories:categories},currentCategory:'fallback',
      currentFrame:{layout:'single',primary:null,secondary:null,crop:{},context:{categories}}};
    const original=structuredClone(snapshot);
    const result=normalizeSnapshot(snapshot);
    assert.equal(result.currentCategory,serializeCategorySelection(getSelectedCategories(snapshot)));
    assert.deepEqual(snapshot,original);
  }
});

const incoherentFrameFixture = () => {
  const photo = { url: 'synthetic:primary', rating: 8 };
  const other = { url: 'synthetic:secondary', rating: 7 };
  const frame = { layout: 'single', primary: photo, secondary: null, crop: {}, context: {} };
  const snapshot = {
    allowOpenAiFallback: false, theme: 'fixture', widgets: {}, photosList: [photo],
    slideshowRevision: 'current', fallbackConsentRevision: '00000000-0000-0000-0000-000000000000:1',
    currentFrame: frame
  };
  const invalidFrames = [
    Object.create(frame),
    { ...frame, layout: 'split' },
    { ...frame, layout: 'split', primary: null, secondary: other },
    { ...frame, layout: 'split', secondary: {} },
    { ...frame, layout: 'unknown' },
    { ...frame, secondary: other },
    { ...frame, primary: {} },
    { ...frame, primary: { url: '' } },
    { ...frame, secondary: [] },
    { ...frame, crop: null },
    { ...frame, context: null },
    { ...frame, context: [] }
  ];
  return { photo, other, frame, snapshot, invalidFrames };
};

test('incoherent canonical frames cannot be admitted', async () => {
  const { readCompleteSnapshot } = await import('./src/state/frameSelectors.js');
  const { other, frame, snapshot, invalidFrames } = incoherentFrameFixture();
  assert.ok(readCompleteSnapshot(snapshot));
  assert.ok(readCompleteSnapshot({ ...snapshot, currentFrame: { ...frame, layout: 'split', secondary: other } }));
  for (const invalid of invalidFrames) {
    assert.equal(readCompleteSnapshot({ ...snapshot, currentFrame: invalid }), null);
  }
});

test('incoherent canonical frames cannot confirm edits', async () => {
  const { snapshotHasPhotoPatch } = await import('./src/state/frameSelectors.js');
  const { photo, snapshot, invalidFrames } = incoherentFrameFixture();
  assert.equal(snapshotHasPhotoPatch(snapshot, photo.url, { rating: 8 }), true);
  for (const invalid of invalidFrames) {
    assert.equal(snapshotHasPhotoPatch({ ...snapshot, currentFrame: invalid }, photo.url, { rating: 8 }), false);
  }
});

test('complete snapshots reject unnormalizable category observations', async () => {
  const { readCompleteSnapshot } = await import('./src/state/frameSelectors.js');
  const { frame, snapshot } = incoherentFrameFixture();
  const invalid = JSON.parse('{"toString":null}');
  const observations = [
    { ...snapshot, playback: { selectedCategories: [] }, currentFrame: { ...frame, context: { categories: invalid } } },
    { ...snapshot, playback: { selectedCategories: [invalid] } },
    { ...snapshot, playback: { selectedCategories: [] }, currentFrame: { ...frame, context: { categories: [] } }, currentCategory: invalid }
  ];
  for (const observation of observations) assert.equal(readCompleteSnapshot(observation), null);
});

test('a matching photo patch still produces a fresh view for receipt guards', async () => {
  const { patchPhotoInSnapshot, snapshotHasPhotoPatch } = await import('./src/state/frameSelectors.js');
  const { photo, snapshot } = incoherentFrameFixture();
  const before = structuredClone(snapshot);
  assert.equal(snapshotHasPhotoPatch(snapshot, photo.url, { rating: 8 }), true, 'fixture already matches the patch');
  const next = patchPhotoInSnapshot(snapshot, photo.url, { rating: 8 });
  assert.notStrictEqual(next, snapshot);
  assert.equal(snapshotHasPhotoPatch(next, photo.url, { rating: 8 }), true);
  assert.equal(next.fallbackConsentRevision, snapshot.fallbackConsentRevision);
  assert.deepEqual(snapshot, before, 'matching patches do not mutate the original view');
});
