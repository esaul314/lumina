import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeRecoveryReport,encodeRecoveryReport,formatUndoResults,reportOutcome,recoveryOwnership,sameRecoveryOwnership} from './src/state/batchRecovery.js';
const view = {target:{field:'rating',value:'7'},undo:{generation:'private-root-generation'},rows:[{url:'https://example.test/a',title:'A',status:'saved',undoBefore:'4',undoExpected:{generation:'private-undo-generation'},observed:{expected:{revision:'private-token'},batchGuard:{generation:'private-row-generation'},comment:'private-comment'}},{url:'https://example.test/b',title:'B',status:'unconfirmed'}]};
test('recovery retains only explicit historical hints, never write tokens',()=>{
  const encoded=encodeRecoveryReport(view), result=decodeRecoveryReport(encoded);
  assert.deepEqual(result.rows.map(row=>row.outcome),['saved','unconfirmed']);
  assert.doesNotMatch(encoded,/private-token|private-comment|private-root-generation|private-undo-generation|private-row-generation|expected|revision|generation|batchGuard|undoBefore/);
});
test('an in-flight save remains unconfirmed while later items need review',()=>{
  const rows=[{url:'a',title:'A',status:'saved'}, {url:'b',title:'B',status:'saving'}, {url:'c',title:'C',status:'ready'}];
  assert.deepEqual(decodeRecoveryReport(encodeRecoveryReport({target:view.target,rows})).rows.map(row=>row.outcome),
    ['saved','unconfirmed','review']);
});
test('rejects malformed, oversized, duplicate, injected and unsupported reports',()=>{
  const good=JSON.parse(encodeRecoveryReport(view));
  for (const bad of [null,'', '{', 'x'.repeat(65537),JSON.stringify({...good,version:4}),
    JSON.stringify({...good,rows:[good.rows[0],good.rows[0]]}),
    JSON.stringify({...good,rows:[{...good.rows[0],expected:{revision:'bad'}}]}),
    JSON.stringify({...good,target:{field:'rating',value:7}}),JSON.stringify({...good,target:{field:'comment',value:'7'}})]) {
    assert.throws(()=>decodeRecoveryReport(bad));
  }
});

test('previous reports keep their uncertainty and re-review does not erase it',()=>{
  const old={version:1,target:view.target,rows:[{url:'https://example.test/a',title:'A',saved:true},{url:'https://example.test/b',title:'B',saved:false}]};
  const decoded=decodeRecoveryReport(JSON.stringify(old));
  assert.equal(decoded.version,3);assert.deepEqual(decoded.rows.map(row=>row.outcome),['saved','review']);
  const rows=[{url:'a',title:'A',status:'ready',previousOutcome:'unconfirmed'},
    {url:'b',title:'B',status:'needs-review',previousOutcome:'conflict'},
    {url:'c',title:'C',status:'saved',previousOutcome:'unconfirmed'},
    {url:'d',title:'D',status:'conflict',previousOutcome:'unconfirmed'}];
  assert.deepEqual(decodeRecoveryReport(encodeRecoveryReport({target:view.target,rows})).rows.map(row=>row.outcome),['unconfirmed','conflict','saved','unconfirmed']);
});

test('confirmed saves take priority, then earlier uncertainty, then conflict',()=>{
  const inputs=[
    {status:'saved',previousOutcome:'unconfirmed'},
    {status:'reported',previousOutcome:'conflict'},
    {status:'conflict',previousOutcome:'unconfirmed'},
    {status:'ready',previousOutcome:'conflict'},
    {status:'unconfirmed',previousOutcome:'review'},
    {status:'matching',previousOutcome:'review'}
  ];
  assert.deepEqual(inputs.map(reportOutcome),['saved','saved','unconfirmed','conflict','unconfirmed','review']);
});

test('recovery reports retain source observations without write tokens',()=>{
  const observed={editable:true,count:2,expected:{owners:'private-owner-token',revision:'private-revision'},occurrences:[
    {pool:'Nature',position:1}, {pool:'Travel',position:3}]};
  const encoded=encodeRecoveryReport({target:view.target,rows:[{url:'a',title:'A',status:'unconfirmed',observed}]});
  const report=decodeRecoveryReport(encoded);
  assert.equal(report.version,3);
  assert.deepEqual(report.rows[0].ownership,{kind:'local',locations:[['Nature',1],['Travel',3]]});
  assert.doesNotMatch(encoded,/private-owner-token|private-revision|expected|generation|revision/);
});

test('a re-saved report keeps the original owner observation rather than refreshing it',()=>{
  const old={kind:'local',locations:[['Nature',1]]};
  const row={url:'a',title:'A',status:'ready',reportOwnership:old,
    observed:{editable:true,count:1,occurrences:[{pool:'Travel',position:2}]}};
  assert.deepEqual(decodeRecoveryReport(encodeRecoveryReport({target:view.target,rows:[row]})).rows[0].ownership,old);
  row.reportOwnership=null;
  assert.equal(decodeRecoveryReport(encodeRecoveryReport({target:view.target,rows:[row]})).rows[0].ownership,null);
});

test('older reports retain unknown ownership; oversized observations fall back to an older report without tokens',()=>{
  const old={version:2,target:view.target,rows:[{url:'a',title:'A',outcome:'unconfirmed'}]};
  assert.equal(decodeRecoveryReport(JSON.stringify(old)).rows[0].ownership,null);
  const rows=Array.from({length:20},(_,i)=>({url:String(i)+'x'.repeat(2900),title:'A',status:'ready',observed:{
    editable:true,count:20,occurrences:Array.from({length:20},(_,n)=>({pool:'P'.repeat(200),position:n+1}))}}));
  const encoded=encodeRecoveryReport({target:view.target,rows});
  assert.equal(JSON.parse(encoded).version,2);
  assert.ok(encoded.length<=65536);
  assert.ok(decodeRecoveryReport(encoded).rows.every(row=>row.ownership===null));
});

test('source observations detect changes without claiming durable identity',()=>{
  const local={editable:true,count:1,occurrences:[{pool:'Nature',position:1}]};
  const original=recoveryOwnership(local);
  assert.equal(sameRecoveryOwnership(original,recoveryOwnership(local)),true);
  assert.equal(sameRecoveryOwnership(original,recoveryOwnership({...local,occurrences:[{pool:'Nature',position:2}]})),false);
  assert.equal(sameRecoveryOwnership(original,recoveryOwnership({editable:true,owner:'google',count:1,occurrences:[{}]})),false);
  assert.equal(recoveryOwnership({editable:true,owner:'google',count:2,occurrences:[{},{}]}),null);
  assert.equal(recoveryOwnership({...local,occurrences:[{pool:'Nature'}]}),null);
});

test('v3 reports reject malformed or invented source-observation shapes',()=>{
  const row={url:'a',title:'A',outcome:'review',ownership:{kind:'local',locations:[['A',1]]}};
  const report={version:3,target:view.target,rows:[row]};
  assert.doesNotThrow(()=>decodeRecoveryReport(JSON.stringify(report)));
  for (const ownership of [{kind:'google',locations:[['A',1]]}, {kind:'local',locations:[['A',0]]},
    {kind:'local',locations:[['A',1],['A',1]]}, {kind:'local',locations:[['A',1]],token:'x'},
    {kind:'unknown',locations:[]}]) {
    assert.throws(()=>decodeRecoveryReport(JSON.stringify({...report,rows:[{...row,ownership}]})));
  }
});

test('Undo results are an escaped private snapshot, never a write authorization',()=>{
  const statuses=['restored','conflict','protected','unconfirmed','restoring',undefined,'new-unknown-status'];
  const rows=statuses.map((undoStatus,index)=>({url:'https://example.test/'+index,title:index ? 'Photo '+index : 'Photo\nForged outcome',
    undoBefore:index ? '4' : 'null',undoStatus,expected:'private-expected-token',observed:{comment:'private-comment',
      batchGuard:{generation:'private-generation',capability:'private-capability'}}}));
  rows.push({url:'https://example.test/same',title:'Already matched'});
  const report=formatUndoResults({target:{field:'rating',value:'7'},rows,undo:{generation:'private-root-generation'}});
  for (const message of ['historical snapshot','Store securely','not an importable recovery report','may have applied',
    'URLs do not prove identity','Original batch target: score 7','Value before batch: unrated',
    'Restore confirmed','Conflict: restore not confirmed','Not attempted: draft or save in progress',
    'Unconfirmed: restore may have applied','In flight: restore may have applied','Not attempted',
    'Status unavailable; review current value','No restore needed']) assert.ok(report.includes(message),message);
  assert.match(report,/Photo\\nForged outcome/);
  assert.doesNotMatch(report,/Photo\nForged outcome|private-expected-token|private-comment|private-generation|private-capability|private-root-generation/);
  assert.throws(()=>decodeRecoveryReport(report),'an informational Undo snapshot is not an actionable recovery report');
});
test('Undo result text escapes line separators and direction controls',()=>{
  const report=formatUndoResults({target:{field:'rating',value:'3'},rows:[{
    title:'A\u2028Forged\u202e',url:'fixture:/\u0085photo',undoBefore:'2',undoStatus:'toString'}]});
  assert.ok(report.includes('A\\u2028Forged\\u202e'));
  assert.ok(report.includes('fixture:/\\u0085photo'));
  assert.doesNotMatch(report,/[\u0085\u2028\u202e]/);
  assert.match(report,/Status unavailable; review current value/);
});
test('Undo results describe membership values without exposing write preconditions',()=>{
  const report=formatUndoResults({target:{field:'loved',value:'false'},rows:[
    {url:'fixture:a',title:'A',undoBefore:'true',undoStatus:'restored',undoExpected:{revision:'private-revision'}}]});
  assert.match(report,/Original batch target: not permanent/);
  assert.match(report,/Value before batch: permanent/);
  assert.doesNotMatch(report,/private-revision|undoExpected/);
});
