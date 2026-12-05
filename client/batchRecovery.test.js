import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeRecoveryReport,encodeRecoveryReport} from './src/state/batchRecovery.js';
const view = {target:{field:'rating',value:'7'},rows:[{url:'https://example.test/a',title:'A',status:'saved',observed:{expected:{revision:'private-token'},comment:'private-comment'}},{url:'https://example.test/b',title:'B',status:'unconfirmed'}]};
test('recovery retains only explicit historical hints, never write tokens',()=>{
  const encoded=encodeRecoveryReport(view), result=decodeRecoveryReport(encoded);
  assert.deepEqual(result.rows.map(row=>row.saved),[true,false]);
  assert.doesNotMatch(encoded,/private-token|private-comment|expected|revision/);
});
test('rejects malformed, oversized, duplicate, injected and unsupported reports',()=>{
  const good=JSON.parse(encodeRecoveryReport(view));
  for (const bad of [null,'', '{', 'x'.repeat(65537),JSON.stringify({...good,version:2}),
    JSON.stringify({...good,rows:[good.rows[0],good.rows[0]]}),
    JSON.stringify({...good,rows:[{...good.rows[0],expected:{revision:'bad'}}]}),
    JSON.stringify({...good,target:{field:'rating',value:7}}),JSON.stringify({...good,target:{field:'comment',value:'7'}})]) {
    assert.throws(()=>decodeRecoveryReport(bad));
  }
});
