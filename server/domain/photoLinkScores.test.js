const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectPhotoLinkScores, inspectPhotoLinkSources } = require('./photoLinks.js');
const { normalizeCachedMediaItem } = require('../services/googlePhotosCache.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000202'};
const google = {source:'google',id:'fixture-google'};
const sameUrl = 'https://fixture.invalid/shared';
const googleRow = rating => ({...normalizeCachedMediaItem({id:google.id, rating,
  title:'Google fixture', googlePickerSessionId:'PRIVATE-SESSION', googleBaseUrl:'https://provider.invalid/private'}), identitySourceUrls:[]});
const owners = () => ({
  local:{status:'available',collections:{A:[
    {url:sameUrl,title:'First local',rating:2,localReferenceId:'00000000-0000-4000-8000-000000000101'},
    {url:sameUrl,title:'Second local',rating:8,localReferenceId:local.id,comment:'PRIVATE-NOTE'}
  ]}},
  google:{status:'available',items:[googleRow(4)]}
});

test('score comparison uses the exact referenced rows, without exposing their raw fields',()=>{
  const source=owners(),before=structuredClone(source);
  const result=inspectPhotoLinkScores(local,google,source);
  assert.ok(result);
  assert.deepEqual(result.descriptions,{local:{title:'Second local',pool:'A'},google:{title:'Google fixture'}});
  assert.deepEqual(result.scores,{local:{state:'scored',value:8},google:{state:'scored',value:4}});
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE-NOTE|PRIVATE-SESSION|provider\.invalid|fixture\.invalid|api\/google/);
  assert.deepEqual(source,before,'the source owners are not mutated');
  assert.doesNotMatch(JSON.stringify(inspectPhotoLinkSources(local,google,source)),/scores|rating/,'ordinary source review remains score-free');
});

test('score comparison preserves scored, unrated and invalid distinctions without coercion',()=>{
  const cases=[{input:1,state:'scored',value:1},{input:10,state:'scored',value:10},
    {input:null,state:'unrated',value:null},{input:undefined,state:'unrated',value:null},
    {input:'8',state:'unknown',value:null},{input:0,state:'unknown',value:null},
    {input:11,state:'unknown',value:null},{input:1.5,state:'unknown',value:null}];
  for (const item of cases) {
    const source=owners();
    if (item.input === undefined) delete source.local.collections.A[1].rating;
    else source.local.collections.A[1].rating=item.input;
    source.google.items[0]=googleRow(item.input);
    const result=inspectPhotoLinkScores(local,google,source);
    assert.ok(result);assert.deepEqual(result.scores.local,{state:item.state,value:item.value});
    assert.deepEqual(result.scores.google,{state:item.state,value:item.value});
  }
});

test('score comparison refuses missing, ambiguous and unavailable source references',()=>{
  const missing=owners();missing.local.collections.A.pop();assert.equal(inspectPhotoLinkScores(local,google,missing),null);
  const duplicate=owners();duplicate.local.collections.A.push({...duplicate.local.collections.A[1]});
  assert.equal(inspectPhotoLinkScores(local,google,duplicate),null);
  const duplicateGoogle=owners();duplicateGoogle.google.items.push({...duplicateGoogle.google.items[0]});
  assert.equal(inspectPhotoLinkScores(local,google,duplicateGoogle),null);
  const unavailable=owners();unavailable.google={status:'unavailable'};
  assert.equal(inspectPhotoLinkScores(local,google,unavailable),null);
  const nonJson=owners();nonJson.local.collections.A[1].rating=undefined;
  assert.equal(inspectPhotoLinkScores(local,google,nonJson),null,'an explicit non-JSON value remains unavailable');
});
