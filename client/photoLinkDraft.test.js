import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyPhotoLinkDraft, updatePhotoLinkDraft, photoLinkPreviewSources } from './src/state/permanentGallery.js';

const local = {url:'/same',title:'Local photo',pool:'Scenic',exclusions:[]};
const google = {url:'/same',title:'Google photo',pool:'Google Photos',exclusions:[]};
const capture = (draft,photo,scopeId,scope) => updatePhotoLinkDraft(draft,{type:'capture',photo,scopeId,scope});

test('a local and Google observation with the same URL occupy independent draft slots', () => {
  const empty=emptyPhotoLinkDraft(), before=structuredClone(empty);
  const first=capture(empty,local,'local:Scenic','Scenic');
  const pair=capture(first,google,'google-cache','Google Photos');
  assert.equal(pair.local.title,'Local photo');
  assert.equal(pair.google.title,'Google photo');
  assert.equal(pair.local.url,pair.google.url);
  assert.equal(pair.local.observedScopeId,'local:Scenic');
  assert.equal(pair.google.observedScopeId,'google-cache');
  assert.match(pair.notice,/no link.*saved/i);
  assert.deepEqual(empty,before);
  assert.equal(first.google,null);
});

test('combined views retain only a valid source-qualified observation', () => {
  const first=capture(emptyPhotoLinkDraft(),{...local,sourceScopeId:'local:Scenic'},'all-saved','All saved');
  const pair=capture(first,{...google,sourceScopeId:'google-cache'},'permanent','Permanent');
  assert.equal(pair.local.observedScopeId,'local:Scenic');
  assert.equal(pair.google.observedScopeId,'google-cache');
  assert.equal(pair.local.observedViewScopeId,'all-saved');
  assert.equal(pair.google.observedViewScopeId,'permanent');
  const unqualified=capture(pair,local,'permanent','Permanent');
  assert.deepEqual(unqualified.local,pair.local);
  assert.deepEqual(unqualified.google,pair.google);
  assert.match(unqualified.notice,/unchanged/i);
});

test('a local pool named Google Photos remains local', () => {
  const photo={...local,pool:'Google Photos'};
  const draft=capture(emptyPhotoLinkDraft(),photo,'local:Google Photos','Google Photos');
  assert.equal(draft.local.observedScopeId,'local:Google Photos');
  assert.equal(draft.google,null);
});

test('unsupported, malformed or contradictory observations do not change either slot', () => {
  const pair=capture(capture(emptyPhotoLinkDraft(),local,'local:Scenic','Scenic'),google,'google-cache','Google Photos');
  const cases=[
    [local,'slideshow','Slideshow'],
    [local,'manual:00000000-0000-4000-8000-000000000101','Saved feed'],
    [{...local,pool:'Other'},'local:Scenic','Scenic'],
    [{...google,pool:'Other'},'google-cache','Google Photos'],
    [{...local,sourceScopeId:'local:Other'},'local:Scenic','Scenic'],
    [{...local,url:''},'local:Scenic','Scenic'],
    [{...local,url:'x'.repeat(8193)},'local:Scenic','Scenic'],
    [null,'local:Scenic','Scenic'],
    [local,'local:Scenic','']
  ];
  for (const [photo,scopeId,scope] of cases) {
    const result=capture(pair,photo,scopeId,scope);
    assert.deepEqual(result.local,pair.local);
    assert.deepEqual(result.google,pair.google);
    assert.match(result.notice,/unchanged/i);
  }
});

test('replace, remove and clear are explicit immutable draft operations', () => {
  const pair=capture(capture(emptyPhotoLinkDraft(),local,'local:Scenic','Scenic'),google,'google-cache','Google Photos');
  const before=structuredClone(pair);
  const replaced=capture(pair,{...local,url:'/different',title:'Another local'},'local:Scenic','Scenic');
  assert.equal(replaced.local.title,'Another local');
  assert.deepEqual(replaced.google,pair.google);
  const removed=updatePhotoLinkDraft(replaced,{type:'remove',source:'local'});
  assert.equal(removed.local,null);
  assert.deepEqual(removed.google,pair.google);
  const invalid=updatePhotoLinkDraft(removed,{type:'remove',source:'unknown'});
  assert.equal(invalid.local,null);
  assert.deepEqual(invalid.google,pair.google);
  const cleared=updatePhotoLinkDraft(removed,{type:'clear'});
  assert.equal(cleared.local,null);
  assert.equal(cleared.google,null);
  assert.deepEqual(pair,before);
});

test('the draft keeps only existing display fields, not arbitrary private metadata', () => {
  const photo={...local,privateComment:'PRIVATE-NOTE',googlePickerSessionId:'PRIVATE-SESSION'};
  const draft=capture(emptyPhotoLinkDraft(),photo,'local:Scenic','Scenic');
  assert.doesNotMatch(JSON.stringify(draft),/PRIVATE-NOTE|PRIVATE-SESSION/);
});


test('review preview sources are explicit, bounded and preserve the selected draft', () => {
  const draft={local:{url:'https://images.unsplash.com/photo-123?q=80&w=2560&auto=format&fit=crop'},
    google:{url:'/api/google-photos/media/fixture_1?w=2560&h=1440'}};
  const before=structuredClone(draft), origin='https://gallery.fixture.invalid';
  assert.deepEqual(photoLinkPreviewSources(draft,origin),{
    local:'https://images.unsplash.com/photo-123?q=80&w=512&auto=format&fit=crop',
    google:'/api/google-photos/thumbnail/fixture_1'
  });
  assert.deepEqual(draft,before);
});

test('review previews refuse unsafe local and non-cache Google addresses', () => {
  const unsafe=['javascript:alert(1)','data:image/png;base64,a','//example.invalid/photo',
    '/api/photos?category=change','https://user:pass@example.invalid/photo',
    'https://example.invalid/ab\ncd','https://example.invalid/ab\u0000cd',
    'https://example.invalid/ab\u007fcd',' https://example.invalid/photo ',null,42];
  for(const url of unsafe) assert.equal(photoLinkPreviewSources({local:{url}},'https://gallery.fixture.invalid').local,null);
  for(const url of ['/api/google-photos/media/id?w=2560&h=1440&extra=1',
    '/api/google-photos/media/id', 'https://example.invalid/photo', null, 42]) {
    assert.equal(photoLinkPreviewSources({google:{url}}).google,null);
  }
  assert.deepEqual(photoLinkPreviewSources(null),{local:null,google:null});
  assert.equal(photoLinkPreviewSources({local:{url:'https://example.invalid/photo'}},'https://gallery.fixture.invalid').local,'https://example.invalid/photo');
});


test('local review refuses ambiguous, same-origin and app media destinations', () => {
  const origin='https://gallery.fixture.invalid';
  const ambiguous='https:/api/google-photos/media/fixture?w=2560&h=1440';
  assert.equal(new URL(ambiguous,origin).origin,origin);
  for(const url of [ambiguous,origin+'/api/google-photos/media/fixture?w=2560&h=1440',
    origin+'/another-route', 'https://other.fixture.invalid/api/google-photos/media/fixture?w=2560&h=1440',
    'https://other.fixture.invalid/%61pi/google-photos/media/fixture?w=2560&h=1440']) {
    assert.equal(photoLinkPreviewSources({local:{url}},origin).local,null);
  }
  assert.equal(photoLinkPreviewSources({local:{url:'https://images.fixture.invalid/photo.jpg'}},origin).local,
    'https://images.fixture.invalid/photo.jpg');
});
