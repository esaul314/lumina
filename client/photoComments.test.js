import test from 'node:test';
import assert from 'node:assert/strict';
import { canRetainComment, COMMENT_DRAFT_LIMIT, findCommentEntry, updateCommentEntries } from './src/state/photoComments.js';

const url = '/fixture/photo';
const result = (comment = 'Saved note', generation = 'a'.repeat(64)) => ({ key: `url:${url}`, comment, generation });
const update = (entries, type, fields = {}) => updateCommentEntries(entries, { url, type, ...fields });
const entry = entries => findCommentEntry(entries, url);
const read = (entries, observed = result()) => {
  const request = Symbol('read');
  return update(update(entries, 'read', { request }), 'loaded', { request, result: observed });
};
const unconfirmed = entries => {
  const request = Symbol('save');
  return update(update(entries, 'saving', { request }), 'save-error', { request, error: 'Unconfirmed fixture save' });
};

test('a failed clear remains uncertain through held, failed and successful reads until explicitly cancelled', () => {
  let entries = unconfirmed(read([]));
  assert.equal(entry(entries).uncertain, true);
  const request = Symbol('held read');
  entries = update(entries, 'read', { request });
  assert.equal(entry(entries).uncertain, true);
  entries = update(entries, 'read-error', { request });
  assert.equal(entry(entries).uncertain, true);
  entries = read(entries, result(''));
  assert.equal(entry(entries).uncertain, true);
  assert.equal(entry(entries).draft, '');
  const unchanged = update(entries, 'recover-draft', { draft: 'Recovered note' });
  assert.strictEqual(unchanged, entries, 'unconfirmed saves block note recovery');
  entries = update(entries, 'cancel');
  assert.equal(entry(entries).uncertain, false);
  entries = read(entries, result(''));
  entries = update(entries, 'recover-draft', { draft: 'Recovered note' });
  assert.equal(entry(entries).draft, 'Recovered note');
});

test('confirmed saves and deliberate conflict reconciliation resolve earlier uncertainty', () => {
  let entries = unconfirmed(read([]));
  const request = Symbol('retry');
  entries = update(entries, 'saving', { request });
  entries = update(entries, 'saved', { request, result: result('Saved note'), draft: 'Saved note' });
  assert.equal(entry(entries).uncertain, false);
  entries = unconfirmed(entries);
  const conflict = Symbol('conflicting retry');
  entries = update(entries, 'saving', { request: conflict });
  entries = update(entries, 'conflict', { request: conflict, result: result('Newer note', 'b'.repeat(64)) });
  assert.equal(entry(entries).uncertain, true);
  entries = update(entries, 'reconcile', { draft: 'keep' });
  assert.equal(entry(entries).uncertain, false);
  assert.equal(entry(entries).saved, 'Newer note');
});

test('a clean-looking but unconfirmed entry cannot be evicted from the bounded session', () => {
  const entries = Array.from({ length: COMMENT_DRAFT_LIMIT }, (_, index) => ({
    url: `/fixture/${index}`, draft: 'same', saved: 'same', status: 'ready', error: '', expanded: false, uncertain: true
  }));
  assert.equal(canRetainComment(entries, '/fixture/new'), false);
  entries[15] = { ...entries[15], uncertain: false };
  assert.equal(canRetainComment(entries, '/fixture/new'), true);
  const next = updateCommentEntries(entries, { url: '/fixture/new', type: 'read', request: Symbol('read') });
  assert.equal(next.length, COMMENT_DRAFT_LIMIT);
  assert.equal(findCommentEntry(next, '/fixture/15'), undefined, 'only the clean entry is evicted');
  assert.equal(findCommentEntry(next, '/fixture/0').uncertain, true);
  assert.ok(findCommentEntry(next, '/fixture/new'));
});


test('an unconfirmed comment save retains its dirty draft and uncertainty',()=>{
  let entries=read([]);
  entries=update(entries,'edit',{draft:'Fictional draft'});
  entries=unconfirmed(entries);
  assert.equal(entry(entries).saved,'Saved note');
  assert.equal(entry(entries).draft,'Fictional draft');
  assert.equal(entry(entries).uncertain,true);
  entries=read(entries,result('Fictional draft'));
  assert.equal(entry(entries).draft,'Fictional draft');
  assert.equal(entry(entries).uncertain,true,'a read alone does not prove the earlier save outcome');
});
