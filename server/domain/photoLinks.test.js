const test = require('node:test');
const assert = require('node:assert/strict');
const { readPhotoLinks, planPhotoLink, planPhotoUnlink } = require('./photoLinks.js');

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const local = n => ({source:'local', id:id(n)});
const google = n => ({source:'google', id:`google-${n}`});
const link = n => ({id:id(n), local:local(n + 100), google:google(n), sourcePairFingerprint:'a'.repeat(64)});
const doc = (revision, links) => ({version:1, revision, links});

test('an absent owner is empty; malformed or ambiguous stored links fail closed', () => {
  assert.deepEqual(readPhotoLinks(undefined), doc(null, []));
  const valid = doc(id(1), [link(2)]), before = structuredClone(valid);
  assert.deepEqual(readPhotoLinks(valid), valid);
  assert.deepEqual(valid, before);
  const duplicatePair = {...link(2),id:id(3)};
  for (const invalid of [null, [], {}, doc(null,[link(2)]), doc(id(1),[link(2),link(2)]),
    doc(id(1),[link(2),duplicatePair]), {...valid, extra:true},
    doc(id(1),[{...link(2), sourcePairFingerprint:'not-a-fingerprint'}]),
    doc(id(1),[{...link(2), local:{source:'local',id:'not-a-uuid'}}]),
    doc(id(1),[{...link(2), google:{source:'google',id:' padded '}}]),
    doc(id(1),[{...link(2), note:'PRIVATE'}]), {version:2,revision:id(1),links:[]}]) {
    assert.throws(() => readPhotoLinks(invalid), /links/i);
  }
});

test('one explicit pair is added immutably; repeats never invent or merge records', () => {
  const empty = readPhotoLinks(undefined), first = link(2), before = structuredClone(empty);
  const created = planPhotoLink(first, null, id(3), empty);
  assert.equal(created.status, 'created');
  assert.deepEqual(created.document, doc(id(3),[first]));
  assert.deepEqual(empty,before);
  assert.equal(planPhotoLink(first, null, id(4), created.document).status, 'existing');
  const samePair = {...first,id:id(5)};
  assert.equal(planPhotoLink(samePair, id(3), id(4), created.document).status, 'duplicate');
  const idReuse = {...link(6), id:first.id};
  assert.equal(planPhotoLink(idReuse, id(3), id(4), created.document).status, 'conflict');
  assert.deepEqual(created.document,doc(id(3),[first]));
});

test('stale link requests are refused without changing either source or metadata', () => {
  const first=link(2), current=doc(id(3),[first]), before=structuredClone(current);
  assert.equal(planPhotoLink(link(4),null,id(5),current).status,'conflict');
  assert.equal(planPhotoUnlink(first.id,null,id(5),current).status,'conflict');
  assert.deepEqual(current,before);
  assert.throws(() => planPhotoLink({...link(4),sourcePairFingerprint:'x'},id(3),id(5),current),/links/i);
});

test('unlink removes only the selected relationship and retains a fresh empty revision', () => {
  const first=link(2), second=link(4), initial=doc(id(3),[first,second]);
  const removed=planPhotoUnlink(first.id,id(3),id(5),initial);
  assert.equal(removed.status,'removed');
  assert.deepEqual(removed.document,doc(id(5),[second]));
  const last=planPhotoUnlink(second.id,id(5),id(6),removed.document);
  assert.deepEqual(last.document,doc(id(6),[]));
  assert.equal(planPhotoLink(link(7),null,id(8),last.document).status,'conflict', 'a stale first-use create cannot replay after unlink');
  assert.equal(planPhotoUnlink(second.id,id(5),id(8),last.document).status,'missing');
  assert.deepEqual(initial,doc(id(3),[first,second]));
});


test('a photo can participate in multiple explicit pairs without inferred links', () => {
  const first = link(2), another = { ...link(4), local: first.local };
  const created = planPhotoLink(another, id(3), id(5), doc(id(3), [first]));
  assert.equal(created.status, 'created');
  assert.deepEqual(created.document.links, [first, another]);
});

test('sparse link arrays do not pass direct-call validation', () => {
  assert.throws(() => readPhotoLinks(doc(id(1), Array(1))), /links/i);
});
