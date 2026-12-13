const test = require('node:test');
const assert = require('node:assert/strict');
const { GOOGLE_SOURCE_UNDO, REMOVE_REVIEWED_SOURCE_ROW, hasGoogleSourceUndo, associateReviewedGoogleSource, undoReviewedGoogleSource, keepReviewedGoogleSource } = require('./googleSourceReview.js');
const { publicPhoto, publicSnapshot } = require('./snapshot.js');

const source = {googleBaseUrl:'https://lh3.googleusercontent.com/NEW_PRIVATE',googlePickerSessionId:'NEW_SESSION',googleBaseUrlFetchedAt:42};
const mediaDigest = 'a'.repeat(64);
const row = {id:'fixture',url:'/api/google-photos/media/fixture',googleBaseUrl:'OLD_PRIVATE',googlePickerSessionId:null,
  rating:7,extra:{keep:true},mediaFile:{baseUrl:'OLD_NESTED',caption:'keep'}};

test('reviewed source reversal restores exactly the prior access fields and keeps newer unrelated edits',()=>{
  const before=structuredClone(row), associated=associateReviewedGoogleSource(row,source,mediaDigest);
  assert.ok(associated);assert.deepEqual(row,before);assert.notEqual(associated,row);
  assert.equal(associated.googleBaseUrl,source.googleBaseUrl);assert.equal(associated.extra,row.extra);
  assert.equal(hasGoogleSourceUndo(associated),true);
  const restored=undoReviewedGoogleSource({...JSON.parse(JSON.stringify(associated)),rating:9});
  assert.deepEqual(restored,{...row,rating:9});assert.equal(Object.hasOwn(restored,'googleBaseUrlFetchedAt'),false);
  assert.equal(restored.googlePickerSessionId,null);assert.deepEqual(row,before);
});

test('reviewed source reversal refuses changed source, unknown receipts and repeated association',()=>{
  const associated=associateReviewedGoogleSource(row,source,mediaDigest);
  for(const changed of [
    {...associated,googleBaseUrl:'NEWER'}, {...associated,googlePickerSessionId:'OTHER'},
    {...associated,googleBaseUrlFetchedAt:43}, {...associated,id:'different'}, {...associated,source:'local'},
    {...associated,url:'/different'}, {...associated,baseUrl:'changed'}, {...associated,mediaFile:{...associated.mediaFile,baseUrl:'different'}},
    {...associated,[GOOGLE_SOURCE_UNDO]:{version:2}},
    {...associated,[GOOGLE_SOURCE_UNDO]:{...associated[GOOGLE_SOURCE_UNDO],before:{intruder:'no'}}},
    {...associated,[GOOGLE_SOURCE_UNDO]:{...associated[GOOGLE_SOURCE_UNDO],before:{googleBaseUrl:{bad:true}}}},
    {...associated,[GOOGLE_SOURCE_UNDO]:{...associated[GOOGLE_SOURCE_UNDO],before:{googleBaseUrlFetchedAt:-1}}}
  ]) { assert.equal(undoReviewedGoogleSource(changed),null); assert.equal(keepReviewedGoogleSource(changed),null); }
  assert.equal(associateReviewedGoogleSource(associated,source,mediaDigest),null);
  assert.equal(associateReviewedGoogleSource(row,source,'bad-digest'),null);
  assert.equal(associateReviewedGoogleSource({...row,[GOOGLE_SOURCE_UNDO]:null},source,mediaDigest),null);
  assert.equal(associateReviewedGoogleSource({...row,googlePickerSessionId:{bad:true}},source,mediaDigest),null);
  for(const invalid of [{}, {...source,googleBaseUrl:''}, {...source,googlePickerSessionId:''}, {...source,googleBaseUrlFetchedAt:NaN}, {...source,extra:1}]) {
    assert.equal(associateReviewedGoogleSource(row,invalid,mediaDigest),null);
  }
});

test('reviewed source keep removes only a valid receipt and retains later unrelated edits',()=>{
  const associated=associateReviewedGoogleSource(row,source,mediaDigest), input={...associated,rating:9};
  const kept=keepReviewedGoogleSource(JSON.parse(JSON.stringify(input)));
  assert.deepEqual(kept,{...row,...source,rating:9});assert.equal(hasGoogleSourceUndo(kept),false);
  assert.equal(hasGoogleSourceUndo(input),true);assert.equal(keepReviewedGoogleSource(kept),null);
});

test('reviewed missing image retains the prior source without inventing bytes',()=>{
  const associated=associateReviewedGoogleSource(row,source,'absent');assert.ok(associated);
  assert.equal(associated[GOOGLE_SOURCE_UNDO].mediaDigest,'absent');
  assert.deepEqual(undoReviewedGoogleSource(associated),row);
  assert.deepEqual(keepReviewedGoogleSource(associated),{...row,...source});
});

test('review receipt snapshots are detached from mutable nested source aliases',()=>{
  const input=structuredClone(row), associated=associateReviewedGoogleSource(input,source,mediaDigest);
  input.mediaFile.baseUrl='newer';
  assert.equal(undoReviewedGoogleSource(associated),null);
  assert.equal(associated[GOOGLE_SOURCE_UNDO].expected.mediaFile.baseUrl,'OLD_NESTED');
});

test('public photo and snapshots omit private review receipts without losing user metadata',()=>{
  const associated=associateReviewedGoogleSource(row,source,mediaDigest), before=structuredClone(associated);
  const visible=publicPhoto({...associated,source:'google_photos'});
  assert.equal(Object.hasOwn(visible,GOOGLE_SOURCE_UNDO),false);
  assert.equal(visible.rating,7);assert.deepEqual(visible.extra,{keep:true});
  assert.equal(Object.hasOwn(publicPhoto({url:'/local', [GOOGLE_SOURCE_UNDO]:{before:'PRIVATE'}}),GOOGLE_SOURCE_UNDO),false);
  const snapshot=publicSnapshot({activePhoto:associated,photosList:[associated],currentFrame:{primary:associated,secondary:null}});
  assert.doesNotMatch(JSON.stringify(snapshot),/OLD_PRIVATE|NEW_PRIVATE|NEW_SESSION|OLD_NESTED|luminaGoogleSourceUndo/);
  assert.deepEqual(associated,before);
});


test('rowless source review removes only its exact new row and keeps later edits on explicit keep',()=>{
  const fresh={id:'rowless',url:'/api/google-photos/media/rowless',title:'Chosen fixture',...source};
  const pending=associateReviewedGoogleSource(fresh,source,mediaDigest,true);
  assert.ok(pending);assert.equal(pending[GOOGLE_SOURCE_UNDO].before,null);
  assert.equal(undoReviewedGoogleSource(JSON.parse(JSON.stringify(pending))),REMOVE_REVIEWED_SOURCE_ROW);
  assert.deepEqual(keepReviewedGoogleSource(pending),fresh);
  const edited={...pending,rating:9};
  assert.equal(undoReviewedGoogleSource(edited),null,'undo must not delete a later rating');
  assert.deepEqual(keepReviewedGoogleSource(edited),{...fresh,rating:9});
  for(const changed of [{...pending,id:'other'},{...pending,googleBaseUrl:'changed'},
    {...pending,[GOOGLE_SOURCE_UNDO]:{...pending[GOOGLE_SOURCE_UNDO],expected:{...fresh,googleBaseUrl:'changed'}}}]) {
    assert.equal(undoReviewedGoogleSource(changed),null);assert.equal(keepReviewedGoogleSource(changed),null);
  }
  assert.equal(associateReviewedGoogleSource(fresh,source,mediaDigest,'yes'),null);
});
