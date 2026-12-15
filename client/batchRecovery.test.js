import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeRecoveryReport,encodeRecoveryReport,reportOutcome} from './src/state/batchRecovery.js';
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
  for (const bad of [null,'', '{', 'x'.repeat(65537),JSON.stringify({...good,version:3}),
    JSON.stringify({...good,rows:[good.rows[0],good.rows[0]]}),
    JSON.stringify({...good,rows:[{...good.rows[0],expected:{revision:'bad'}}]}),
    JSON.stringify({...good,target:{field:'rating',value:7}}),JSON.stringify({...good,target:{field:'comment',value:'7'}})]) {
    assert.throws(()=>decodeRecoveryReport(bad));
  }
});

test('previous reports keep their uncertainty and re-review does not erase it',()=>{
  const old={version:1,target:view.target,rows:[{url:'https://example.test/a',title:'A',saved:true},{url:'https://example.test/b',title:'B',saved:false}]};
  const decoded=decodeRecoveryReport(JSON.stringify(old));
  assert.equal(decoded.version,2);assert.deepEqual(decoded.rows.map(row=>row.outcome),['saved','review']);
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
