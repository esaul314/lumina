import test from 'node:test';
import assert from 'node:assert/strict';
import { galleryThumbnailUrl, localGoogleThumbnailPath, galleryWallhavenPageUrl, emptyGallerySelection, updateGallerySelection, isOtherGalleryObservation, galleryObservationSourceLabel, readGalleryQuery, permanentGalleryRequest } from './src/state/permanentGallery.js';

test('thumbnail projection changes only the known Unsplash display variant', () => {
  const base = 'https://images.unsplash.com/photo-1470071459604-3b5ec3a7fe05?q=80&w=2560&auto=format&fit=crop';
  assert.equal(galleryThumbnailUrl(base), base.replace('w=2560', 'w=512'));
  for (const url of [
    base + '&s=signature', base + '#fragment', base + '\n', base + '\r\n', base.replace('https:', 'http:'),
    base.replace('images.unsplash.com', 'images.unsplash.com.evil.example'),
    base.replace('images.unsplash.com', 'other.example'), base.replace('w=2560', 'w=1024'),
    base.replace('q=80&w=2560', 'w=2560&q=80'), '/api/google-photos/media/example',
    '/fixtures/example.svg', '', 'not a URL'
  ]) assert.equal(galleryThumbnailUrl(url), url, url);
});

test('Wallhaven projection uses only matching full-path IDs and preserves ambiguous URLs', () => {
  for (const extension of ['jpg', 'png']) {
    const original = `https://w.wallhaven.cc/full/ab/wallhaven-abcdef.${extension}`;
    assert.equal(galleryThumbnailUrl(original), 'https://th.wallhaven.cc/lg/ab/abcdef.jpg');
    for (const unchanged of [
      original + '?token=secret', original + '#fragment', original + '\n',
      original.replace('/full/ab/', '/full/cd/'),
      original.replace('w.wallhaven.cc', 'w.wallhaven.cc.evil.example'),
      original.replace('https:', 'http:'), original.replace('abcdef', 'abcde'),
      original.replace('abcdef', 'ABCDEF'), original.replace(extension, 'gif')
    ]) assert.equal(galleryThumbnailUrl(unchanged), unchanged, unchanged);
  }
});


test('Wallhaven page clue accepts only the existing exact public image form', () => {
  for (const extension of ['jpg', 'png']) {
    const original=`https://w.wallhaven.cc/full/ab/wallhaven-abcdef.${extension}`;
    assert.equal(galleryWallhavenPageUrl(original),'https://wallhaven.cc/w/abcdef');
    for (const other of [original+'?token=secret',original+'#x',original+'\n',
      original.replace('/full/ab/','/full/cd/'),original.replace('w.wallhaven.cc','w.wallhaven.cc.evil.example'),
      original.replace('https:','http:'),original.replace('abcdef','ABCDEF'),
      original.replace('abcdef','abcde'),original.replace(extension,'gif')]) {
      assert.equal(galleryWallhavenPageUrl(other),null,other);
    }
  }
  for (const other of ['/fixtures/photo.svg','https://images.unsplash.com/photo-fixture','javascript:alert(1)','']) {
    assert.equal(galleryWallhavenPageUrl(other),null,other);
  }
});


test('selection retains canonical scope separately from its display label', () => {
  const photo = { url: '/api/google-photos/media/abc?w=2560', title: 'Photo', pool: 'Google Photos', exclusions: [] };
  const first = updateGallerySelection(emptyGallerySelection(), { type: 'add', photos: [photo],
    scope: 'Google Photos · retained cache', scopeId: 'google-cache' });
  assert.equal(first.items[0].observedScope, 'Google Photos · retained cache');
  assert.equal(first.items[0].observedScopeId, 'google-cache');
  const duplicate = updateGallerySelection(first, { type: 'add', photos: [photo], scope: 'Local', scopeId: 'local:Scenic' });
  assert.equal(duplicate.items.length, 1);
  assert.equal(duplicate.items[0].observedScopeId, 'google-cache');
  const second = updateGallerySelection(duplicate, { type: 'add', photos: [{ ...photo, url: '/local' }],
    scope: 'Local', scopeId: 'local:Scenic' });
  assert.deepEqual(second.items.map(item => item.observedScopeId), ['google-cache', 'local:Scenic']);
});

test('selection warns when the source changes within the same combined view', () => {
  const local={url:'/fixture',title:'Local',pool:'Scenic',sourceScopeId:'local:Scenic',exclusions:[]};
  const google={...local,title:'Google',pool:'Google Photos',sourceScopeId:'google-cache'};
  const selection=updateGallerySelection(emptyGallerySelection(),{
    type:'add',photos:[local],scope:'All saved sources',scopeId:'all-saved'
  });
  const selected=selection.items[0];
  assert.equal(selected.observedScopeId,'local:Scenic');
  assert.equal(isOtherGalleryObservation(selected,local,'all-saved'),false);
  assert.equal(isOtherGalleryObservation(selected,google,'all-saved'),true);
  assert.equal(isOtherGalleryObservation(selected,local,'local:Scenic'),true);
  assert.equal(isOtherGalleryObservation(undefined,google,'all-saved'),false);
  const removed=updateGallerySelection(selection,{type:'remove',url:google.url});
  const reselected=updateGallerySelection(removed,{
    type:'add',photos:[google],scope:'All saved sources',scopeId:'all-saved'
  });
  assert.equal(selection.items[0].observedScopeId,'local:Scenic','the original observation is not silently changed');
  assert.equal(reselected.items[0].observedScopeId,'google-cache');
  assert.equal(isOtherGalleryObservation(reselected.items[0],google,'all-saved'),false);
});

test('combined-view source captions use the retained source and pool pair', () => {
  const selected={observedViewScopeId:'all-saved',observedScope:'All saved sources',pool:'Google Photos'};
  assert.equal(galleryObservationSourceLabel({...selected,observedScopeId:'local:Google Photos'}),'Google Photos · local pool');
  assert.equal(galleryObservationSourceLabel({...selected,observedScopeId:'google-cache'}),'Google Photos · retained cache');
  assert.equal(galleryObservationSourceLabel({...selected,observedScopeId:'local:Other'}),'Source not identified');
  assert.equal(galleryObservationSourceLabel({...selected,observedScopeId:'google-cache',pool:'Other'}),'Source not identified');
  assert.equal(galleryObservationSourceLabel({...selected,observedScopeId:undefined}),'Source not identified');
  assert.equal(galleryObservationSourceLabel({...selected,pool:'',observedScopeId:'local:'}),'Source not identified');
  assert.equal(galleryObservationSourceLabel({...selected,pool:'  ',observedScopeId:'local:  '}),'Source not identified');
  assert.equal(galleryObservationSourceLabel({...selected,pool:undefined,observedScopeId:'google-cache'}),'Source not identified');
  const pool='Café / Gallery · 2';
  assert.equal(galleryObservationSourceLabel({...selected,pool,observedScopeId:'local:'+pool}),pool+' · local pool');
  assert.equal(galleryObservationSourceLabel({...selected,observedViewScopeId:undefined,observedScope:'My saved feed'}),'My saved feed');
});

test('local Google thumbnail checks never fall back to an external or media URL', () => {
  const original = '/api/google-photos/media/fixture_123-A?w=2560&h=1440';
  assert.equal(localGoogleThumbnailPath(original), '/api/google-photos/thumbnail/fixture_123-A');
  for (const url of [original + '&c=1', original + '#x', original + '\n',
    '/api/google-photos/media/%2e%2e?w=2560&h=1440',
    'https://other.test/api/google-photos/media/fixture?w=2560&h=1440',
    '/api/google-photos/media/fixture?w=100&h=100', '', 'not a URL']) {
    assert.equal(localGoogleThumbnailPath(url), null, url);
  }
});

test('Google cache cards use a same-origin thumbnail while preserving original identity', () => {
  const original = '/api/google-photos/media/fixture_123-A?w=2560&h=1440';
  assert.equal(galleryThumbnailUrl(original), '/api/google-photos/thumbnail/fixture_123-A');
  for (const url of [
    '/api/google-photos/media/fixture_123-A?w=100&h=100',
    '/api/google-photos/media/fixture_123-A?w=2560&h=1440&c=1',
    '/api/google-photos/media/fixture_123-A?w=2560&h=1440#x',
    '/api/google-photos/media/%2e%2e?w=2560&h=1440',
    'https://other.test/api/google-photos/media/fixture?w=2560&h=1440'
  ]) assert.equal(galleryThumbnailUrl(url), url);
});

const request = { page: 1, scope:'local:Japan', q:'', sort:'stored', creationYear:'any', addedYear:'any',
  score:'any', scoreMin:'any', scoreMax:'any', membership:'any', orientation:'any',
  source:'any', exclusion:'all', commentPresence:'any' };
const response = { ...request, pages:2, addedYears:['2021','2020'] };

test('each echoed query field must match, even defaults after a reset', () => {
  for (const [key, value] of Object.entries({ scope:'local:Other', sort:'title', creationYear:'2020',
    score:'1', scoreMin:'1', scoreMax:'10', membership:'true', orientation:'portrait',
    source:'wallhaven', exclusion:'broken', commentPresence:'present', q:'other', page:2 })) {
    assert.throws(() => readGalleryQuery({ ...response, [key]:value }, request), undefined, key);
  }
  assert.equal(readGalleryQuery(response, request), response);
});

test('server normalization, clamped pages and private-mode acknowledgements', () => {
  const normalized = { ...request, q:'  ＪＡＰＡＮ  Snow  ', page:7 };
  assert.doesNotThrow(() => readGalleryQuery({ ...response, q:'japan snow', page:2 }, normalized));
  for (const field of ['privateCommentSearch','privateCrawlSearch']) {
    assert.throws(() => readGalleryQuery(response, { ...request, [field]:true }));
    assert.throws(() => readGalleryQuery({ ...response, [field]:true }, request));
    assert.throws(() => readGalleryQuery({ ...response, [field]:'true' }, request));
    assert.doesNotThrow(() => readGalleryQuery({ ...response, [field]:true }, { ...request, [field]:true }));
  }
});


test('year suggestions must be a complete, valid server response', () => {
  for (const addedYears of [undefined, null, '2020', [2020], ['20'], ['2020', '2020']]) {
    assert.throws(() => readGalleryQuery({ ...response, addedYears }, request), /acquisition-year/i);
  }
  assert.doesNotThrow(() => readGalleryQuery({ ...response, addedYears:[] }, request));
});


test('creation-day query stays in a POST body and requires an echoed filter', () => {
  const dated={...request,creationDay:'2026-09-10'};
  const plan=permanentGalleryRequest(1,dated);
  assert.equal(plan.options.method,'POST');assert.equal(plan.path,'/api/admin/permanent-gallery');
  assert.equal(JSON.parse(plan.options.body).creationDay,'2026-09-10');
  assert.throws(()=>readGalleryQuery(response,dated),/creation.day/i);
  assert.doesNotThrow(()=>readGalleryQuery({...response,creationDay:'2026-09-10'},dated));
});

test('missing-file slideshow filter requires the server to acknowledge it', () => {
  const focused={...request,scope:'google-cache',localFile:'missing',inSlideshow:'only'};
  const result={...response,scope:'google-cache',localFile:'missing',unavailableLocalFiles:0};
  assert.throws(()=>readGalleryQuery(result,focused),/slideshow/i);
  assert.doesNotThrow(()=>readGalleryQuery({...result,inSlideshow:'only'},focused));
});
