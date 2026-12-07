const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveManualMembers } = require('./manualFeedIdentity.js');

test('ordered source-qualified references resolve without leaking rows or treating positions as IDs', () => {
  const local = { status: 'available', collections: {
    OldName: [{ url: 'same', localReferenceId: 'l1', rating: 8, comment: 'PRIVATE' }, { url: 'unassigned' }]
  } };
  const google = { status: 'available', items: [{ id: 'l1', url: 'changed-provider-url' }] };
  const owners = { local, google }, before = structuredClone(owners);
  const refs = [{ source: 'google', id: 'l1' }, { source: 'local', id: 'l1' }, { source: 'local', id: 'l1' }];
  assert.deepEqual(resolveManualMembers(refs, owners), [
    { reference: refs[0], status: 'resolved', observation: { position: 0 } },
    { reference: refs[1], status: 'resolved', observation: { pool: 'OldName', position: 0 } },
    { reference: refs[2], status: 'resolved', observation: { pool: 'OldName', position: 0 } }
  ]);
  assert(!JSON.stringify(resolveManualMembers(refs, owners)).includes('PRIVATE'));
  assert.deepEqual(owners, before);
  const renamed = { ...owners, local: { status: 'available', collections: { NewName: local.collections.OldName } } };
  assert.equal(resolveManualMembers([refs[1]], renamed)[0].observation.pool, 'NewName');
});

test('same URL cannot replace an expired reference and duplicate opaque IDs are ambiguous', () => {
  const target = { source: 'local', id: 'original' };
  const owners = { local: { status: 'available', collections: { A: [{ url: 'same', localReferenceId: 'replacement' }] } },
    google: { status: 'available', items: [] } };
  assert.equal(resolveManualMembers([target], owners)[0].status, 'missing');
  owners.local.collections.B = [{ url: 'other', localReferenceId: 'original' }, { url: 'another', localReferenceId: 'original' }];
  assert.equal(resolveManualMembers([target], owners)[0].status, 'ambiguous');
  owners.local.collections.B = Array.from({ length: 2000 }, () => ({ localReferenceId: 'original' }));
  assert.equal(resolveManualMembers([target], owners)[0].status, 'ambiguous');
});

test('unknown owners or malformed rows never imply missing; malformed references fail closed', () => {
  const local = { source: 'local', id: 'x' }, google = { source: 'google', id: 'x' };
  assert.deepEqual(resolveManualMembers([local, google], {}), [
    { reference: local, status: 'unavailable' }, { reference: google, status: 'unavailable' }
  ]);
  for (const collections of [null, [], { A: null }, { A: [null] }, { A: [{ localReferenceId: 7 }] }]) {
    assert.equal(resolveManualMembers([local], { local: { status: 'available', collections } })[0].status, 'unavailable');
  }
  for (const items of [null, {}, [null], [{ id: 0 }]]) {
    assert.equal(resolveManualMembers([google], { google: { status: 'available', items } })[0].status, 'unavailable');
  }
  for (const ref of [null, {}, { source: 'LOCAL', id: 'x' }, { source: 'local', id: '' },
    { source: 'local', id: ' x' }, { source: 'local', id: 'x', url: 'same' },
    { source: { toString: () => assert.fail('must not coerce') }, id: 'x' }]) {
    assert.equal(resolveManualMembers([ref], {})[0].status, 'invalid');
  }
});

test('missing and ambiguous Google IDs never resolve by URL or across sources', () => {
  const target = { source: 'google', id: 'g1' };
  const local = { status: 'available', collections: { A: [{ localReferenceId: 'g1', url: 'same' }] } };
  assert.equal(resolveManualMembers([target], { local, google: { status: 'available', items: [{ id: 'g2', url: 'same' }] } })[0].status, 'missing');
  assert.equal(resolveManualMembers([target], { local, google: { status: 'available', items: [{ id: 'g1' }, { id: 'g1' }] } })[0].status, 'ambiguous');
});

test('only owned manual feeds retain their order; other pools keep their existing shuffle', () => {
  const {buildBalancedFeed}=require('./selectors.js'), key='manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const rows=prefix=>[1,2,3].map(n=>({url:prefix+n,rating:8}));
  const collections={ordinary:rows('o'),[key]:rows('c')}, external={[key]:rows('m')};
  const original=structuredClone({collections,external});
  const manual=buildBalancedFeed({selectedCategories:[key],collections,externalCollections:external,rng:()=>0});
  assert.deepEqual(manual.map(row=>row.url),['m1','m2','m3']);
  const weighted=manual.map((row,index)=>({...row,rating:[10,2,8][index]}));
  assert.equal(require('./selectors.js').selectWeightedRandomPhoto({photos:weighted,rng:()=>0.45}).url,'m1');
  const ordinary=buildBalancedFeed({selectedCategories:['ordinary'],collections,externalCollections:external,rng:()=>0});
  assert.deepEqual(ordinary.map(row=>row.url),['o2','o3','o1']);
  const curatedOnly=buildBalancedFeed({selectedCategories:[key],collections,externalCollections:{},rng:()=>0});
  assert.deepEqual(curatedOnly.map(row=>row.url),['c2','c3','c1']);
  const mixed=buildBalancedFeed({selectedCategories:[key,'ordinary'],collections,externalCollections:external,rng:()=>0});
  assert.deepEqual(mixed.filter(row=>row.category===key).map(row=>row.url),['m1','m2','m3']);
  assert.deepEqual(mixed.filter(row=>row.category==='ordinary').map(row=>row.url),['o2','o3','o1']);
  assert.deepEqual({collections,external},original);
});

test('manual preview explanations share the playback filter and preserve its evaluation order', () => {
  const {filterVisiblePhotos,photoVisibilityExclusion,matchesExcludedKeywords}=require('./selectors.js');
  const {isDisallowedUnsplashPhoto}=require('../utils/photoPolicy.js');
  const oldFilter=(photos,excluded)=>photos.filter(photo=>!!(photo && photo.url && photo.rating!==1
    && !photo.isBroken && !isDisallowedUnsplashPhoto(photo) && !matchesExcludedKeywords(excluded,photo)));
  const photos=[null,{}, {url:'a',rating:1,isBroken:true}, {url:'b',isBroken:true},
    {url:'c',source:'unsplash',plus:true}, {url:'d',title:'Secret Garden'}, {url:'e',rating:6}];
  assert.deepEqual(photos.map(photo=>photoVisibilityExclusion(photo,['secret'])),
    ['missing-url','missing-url','rating','broken','source','keyword',null]);
  assert.deepEqual(filterVisiblePhotos(photos,['secret']),oldFilter(photos,['secret']));
  const probe=()=>{
    const reads=[];
    const photo=Object.fromEntries(['url','rating','isBroken','source','title','author','category'].map(key=>[key,undefined]));
    for(const key of Object.keys(photo)) Object.defineProperty(photo,key,{get(){reads.push(key);return key==='url'?'example':undefined;}});
    return {photo,reads};
  };
  const before=probe(),after=probe();
  assert.deepEqual(oldFilter([before.photo],['term']).length,filterVisiblePhotos([after.photo],['term']).length);
  assert.deepEqual(after.reads,before.reads);
  const failure=new Error('fixture getter');
  const throwing={get url(){throw failure;}};
  assert.throws(()=>oldFilter([throwing],[]),error=>error===failure);
  assert.throws(()=>filterVisiblePhotos([throwing],[]),error=>error===failure);
});

test('local feed reference becomes missing if pool retention removes its source row', () => {
  const { pruneExpiredPhotos } = require('./poolRetention.js');
  const photo = { url: 'fixture', localReferenceId: 'fixture-id', addedAt: '2020-01-01T00:00:00Z', loved: false };
  const reference = { source: 'local', id: 'fixture-id' };
  const owner = rows => ({ local: { status: 'available', collections: { Fixture: rows } } });
  assert.equal(resolveManualMembers([reference], owner([photo]))[0].status, 'resolved');
  const retained = pruneExpiredPhotos('2026-12-07T00:00:00Z', { retentionDays: 30 })([photo]);
  assert.equal(resolveManualMembers([reference], owner(retained))[0].status, 'missing');
});
