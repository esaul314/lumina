const test = require('node:test');
const assert = require('node:assert/strict');
const {inspectPhotoLinkSources,observePhotoLinkSources} = require('./photoLinks.js');
const local={source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google={source:'google',id:'synthetic-google'};
const owners=()=>({local:{status:'available',collections:{Scenic:[{url:'https://private.invalid/local',
  title:' Local current title ',localReferenceId:local.id,comment:'PRIVATE-NOTE'}]}},
  google:{status:'available',items:[{id:google.id,url:'/api/google-photos/media/synthetic-google',
    title:' Google current title ',googlePickerSessionId:'PRIVATE-SESSION',identitySourceUrls:[]}]}});

test('a review includes only current bounded labels alongside the existing source tokens',()=>{
  const source=owners(),before=structuredClone(source),view=inspectPhotoLinkSources(local,google,source);
  assert.deepEqual(view.descriptions,{local:{title:'Local current title',pool:'Scenic'},google:{title:'Google current title'}});
  assert.deepEqual(view.observation,observePhotoLinkSources(local,google,source));
  assert.doesNotMatch(JSON.stringify(view),/PRIVATE-NOTE|PRIVATE-SESSION|private\.invalid|api\/google/);
  assert.deepEqual(source,before);
});

test('review labels are bounded and source ambiguity still fails closed',()=>{
  const source=owners();source.local.collections.Scenic[0].title='X'.repeat(500);
  delete source.google.items[0].title;
  const view=inspectPhotoLinkSources(local,google,source);
  assert.equal(view.descriptions.local.title.length,200);
  assert.equal(view.descriptions.google.title,'Untitled photo');
  source.google.items.push({...source.google.items[0]});
  assert.equal(inspectPhotoLinkSources(local,google,source),null);
});

test('a blank pool has an honest bounded display fallback',()=>{
  const source=owners();source.local.collections['   ']=source.local.collections.Scenic;
  delete source.local.collections.Scenic;
  assert.equal(inspectPhotoLinkSources(local,google,source).descriptions.local.pool,'Unknown pool');
});
