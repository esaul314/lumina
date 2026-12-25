import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyPhotoLinkDraft, updatePhotoLinkDraft } from './src/state/permanentGallery.js';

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
