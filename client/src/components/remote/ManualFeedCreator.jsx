import { useEffect, useRef, useState } from 'react';

const endpoint = '/api/admin/manual-feeds';
const selectionKey = items => JSON.stringify(items.map(({ observedScopeId, url }) => [observedScopeId, url]));
const referenceKey = reference => JSON.stringify([reference.source,reference.id]);
const validMembers = (members, count) => Array.isArray(members) && members.length === count
  && members.every(member => member && member.source === 'google' && typeof member.id === 'string'
    && member.id.length > 0 && member.id.length <= 1024 && member.id.trim() === member.id)
  && new Set(members.map(member => member.id)).size === members.length;

const validId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const isManualScope = scope => typeof scope === 'string' && scope.startsWith('manual:')
  && validId(scope.slice('manual:'.length));
const validSelectionScope = scope => scope === 'google-cache' || isManualScope(scope);
const request = async (path, options = {}) => {
  const response = await fetch(path, { cache:'no-store', ...options });
  if (!response.ok) throw new Error('Request unconfirmed.');
  return response.json();
};

const readFeedControl = async id => {
  const data = await request(`${endpoint}/${encodeURIComponent(id)}/playback`);
  if (data?.capability !== 'manual-feed-playback-v1' || data.id !== id
    || typeof data.enabled !== 'boolean' || typeof data.revision !== 'string'
    || !data.revision || data.revision.length > 128) throw new Error('Control unavailable.');
  return data;
};

const resolveSelection = async items => {
  const observations = items.map(item => ({scope:item.observedScopeId, url:item.url}));
  const result = await request(endpoint + '/resolve-google-selection', {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({observations})});
  if (result?.capability !== 'google-selection-v1' || !validMembers(result.members, observations.length)) {
    throw new Error('Selection unavailable.');
  }
  return result.members;
};
const prepareLocalSelection = async (item, existingOnly = false, signal) => {
  const result = await request(endpoint + '/prepare-local-selection', {method:'POST',
    headers:{'Content-Type':'application/json'},signal,body:JSON.stringify({scope:item.observedScopeId,url:item.url,...(existingOnly ? {existingOnly:true} : {})})});
  if (result?.capability !== 'local-selection-v1' || result.reference?.source !== 'local'
    || !validId(result.reference.id) || typeof result.sourceExpected !== 'string'
    || !/^[a-f0-9]{64}$/.test(result.sourceExpected)) throw new Error('Local preparation unconfirmed.');
  return result;
};
const validStoredReferences = members => Array.isArray(members) && members.length > 0 && members.length <= 200
  && members.every(({reference}) => reference && ['local','google'].includes(reference.source)
    && typeof reference.id === 'string' && reference.id.length > 0 && reference.id.length <= 1024
    && reference.id.trim() === reference.id)
  && new Set(members.map(({reference}) => JSON.stringify([reference.source,reference.id]))).size === members.length;

// ponytail: classify a saved scope from its owner, never from a URL or pool name.
const resolveScopedSelection = async item => {
  const id = item.observedScopeId.slice('manual:'.length), path = `${endpoint}/${encodeURIComponent(id)}`;
  const read = async () => {
    const feed = await request(path);
    if (feed?.capability !== 'manual-feeds-v1' || feed.id !== id || !validStoredReferences(feed.members)) {
      throw new Error('Source feed unavailable.');
    }
    return feed;
  };
  const source = await read();
  if (source.members.every(member => member.reference.source === 'google')) {
    return {members:await resolveSelection([item])};
  }
  if (!source.members.every(member => member.reference.source === 'local')) {
    const result = await request(endpoint + '/resolve-manual-selection', {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id,url:item.url})});
    if (result?.capability !== 'manual-selection-v1' || !result.reference || !['local','google'].includes(result.reference.source)
      || typeof result.reference.id !== 'string' || !result.reference.id.trim()
      || (result.reference.source === 'local' ? !validId(result.reference.id) || !/^[a-f0-9]{64}$/.test(result.sourceExpected)
        : result.sourceExpected !== undefined)) throw new Error('Source feed selection changed.');
    return {members:[result.reference],...(result.sourceExpected ? {sourceExpected:result.sourceExpected} : {})};
  }
  if (typeof item.pool !== 'string' || !item.pool) throw new Error('Source feed unavailable.');
  const prepared = await prepareLocalSelection({...item,observedScopeId:`local:${item.pool}`},true);
  const current = await read();
  if (!current.members.some(member => member.reference.source === 'local' && member.reference.id === prepared.reference.id
    && member.status === 'resolved' && member.observation?.pool === item.pool)) {
    throw new Error('Source feed selection changed.');
  }
  return {...prepared,members:[prepared.reference]};
};

const exclusionLabels = {'missing-url':'missing URL',rating:'rated 1',broken:'marked broken',
  source:'source policy',keyword:'excluded keyword',other:'other policy or duplicate'};
const validExclusionReasons = (value, expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value).every(([key,count]) => Object.hasOwn(exclusionLabels,key) && Number.isSafeInteger(count) && count > 0)
  && Object.values(value).reduce((total,count) => total + count,0) === expected;

const validMovePosition = ({position,from,total}) => {
  const value = Number(position);
  return Number.isSafeInteger(value) && value >= 1 && value <= total && value !== from;
};

function ManualFeedControl({ feed, selected, onPlay, onStop, fallbackCategory, onObserved, onRenamed, onDeleted, onDuplicate, duplicateLocked, refresh, items, eligible, addEligible, localEligible, batchEligible, active, currentKey }) {
  const [status, setStatus] = useState('');
  const [showCacheCheck, setShowCacheCheck] = useState(false);
  const [pending, setPending] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameObservation, setRenameObservation] = useState(null);
  const [membershipReview, setMembershipReview] = useState(null);
  const [lastUndo, setLastUndo] = useState(null);
  const [batchResult, setBatchResult] = useState(null);
  const [deleteRevision, setDeleteRevision] = useState(null);
  const [missingReview, setMissingReview] = useState(null);
  const [replacementReview, setReplacementReview] = useState(null);
  const busy = useRef(false), batchAbort = useRef(null), activeRef = useRef(active), reviewEpoch = useRef(0), path = `${endpoint}/${encodeURIComponent(feed.id)}`;
  activeRef.current = active;
  useEffect(() => { if (!active) { reviewEpoch.current++; batchAbort.current?.abort(); setLastUndo(null); setReplacementReview(null); } }, [active]);
  useEffect(() => () => batchAbort.current?.abort(), []);
  const readControl = () => readFeedControl(feed.id);
  const checkReferences = async () => {
    const data = await request(path);
    if (data?.capability !== 'manual-feeds-v1' || data.id !== feed.id
      || !Array.isArray(data.members) || data.members.some(member => !member || typeof member !== 'object'
        || !['resolved','missing','ambiguous','unavailable'].includes(member.status)
        || (member.status === 'resolved' && (!Number.isSafeInteger(member.observation?.position) || member.observation.position < 0
          || (member.reference?.source === 'local' && (typeof member.observation.pool !== 'string' || !member.observation.pool)))))
      || !validStoredReferences(data.members) || !(data.visibleCount === null && data.exclusionReasons === null
        || (Number.isSafeInteger(data.visibleCount) && data.visibleCount >= 0 && data.visibleCount <= data.members.length
          && data.members.every(member => member.status === 'resolved')
          && validExclusionReasons(data.exclusionReasons, data.members.length - data.visibleCount)))) {
      throw new Error('References unavailable.');
    }
    const countStatus = status => data.members.filter(member => member.status === status).length;
    return { members:data.members, count:data.members.length, resolved:countStatus('resolved'), missing:countStatus('missing'),
      ambiguous:countStatus('ambiguous'), unavailable:countStatus('unavailable'),
      local:data.members.filter(member => member.reference.source === 'local').length, visibleCount:data.visibleCount,
      exclusionReasons:data.exclusionReasons };
  };
  const perform = async action => {
    if (busy.current) return;
    busy.current = true; setPending(true); setStatus('');
    try { await action(); }
    finally { busy.current = false; setPending(false); }
  };
  const change = enabled => perform(async () => {
    try {
      let current = await readControl();
      if (current.enabled !== enabled) {
        current = await request(path + '/playback', {method:'PATCH',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({enabled,expectedRevision:current.revision})});
        if (current?.capability !== 'manual-feed-playback-v1' || current.id !== feed.id
          || current.enabled !== enabled || typeof current.revision !== 'string' || !current.revision) throw new Error('Control unconfirmed.');
      }
      onObserved(feed.id,enabled);
      void refresh();
      setStatus(enabled ? 'Playback enabled. Choose the feed to use it.' : 'Playback disabled.');
    } catch { setStatus('Change not confirmed. Refresh the saved-feed list and check the setting before trying again.'); }
  });
  const beginRename = () => perform(async () => {
    try {
      const control = await readControl(), current = await request(path);
      if (current?.capability !== 'manual-feeds-v1' || current.id !== feed.id || current.name !== feed.name) {
        setStatus('Feed changed. Refresh the list before renaming.'); return;
      }
      setRenameDraft(current.name);
      setRenameObservation({ name:current.name, revision:control.revision });
    } catch { setStatus('Feed name could not be read. Refresh and try again.'); }
  });
  const rename = () => perform(async () => {
    const name = renameDraft.normalize('NFKC').trim();
    if (!name || name.length > 80 || /[\p{Cc}]/u.test(name)) {
      setStatus('Enter a valid name of up to 80 characters.'); return;
    }
    const actionEpoch = reviewEpoch.current, previousName = renameObservation.name;
    setLastUndo(null);
    try {
      const result = await request(path, {method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name,expectedRevision:renameObservation.revision})});
      if (result?.capability !== 'manual-feed-rename-v1' || result.id !== feed.id || result.name !== name
        || typeof result.revision !== 'string' || !result.revision) throw new Error('Rename unconfirmed.');
      onRenamed(feed.id, result.name);
      if (name !== previousName && activeRef.current && reviewEpoch.current === actionEpoch) {
        setLastUndo({kind:'rename',name:previousName,revision:result.revision});
      }
      setRenameObservation(null);
      void refresh();
      setStatus('Feed renamed. Its photos and playback setting are unchanged.');
    } catch { setStatus('Rename not confirmed. The name may be taken or changed; refresh before trying again.'); }
  });
  const beginDelete = () => perform(async () => {
    if (selected) { setStatus('Stop using this feed before deleting it.'); return; }
    try {
      const control = await readControl(), current = await request(path);
      if (control.enabled) { setStatus('Disable playback before deleting this feed.'); return; }
      if (current?.capability !== 'manual-feeds-v1' || current.id !== feed.id || current.name !== feed.name) {
        setStatus('Feed changed. Refresh the list before deleting.'); return;
      }
      setDeleteRevision(control.revision);
    } catch { setStatus('Feed could not be reviewed. Refresh and try again.'); }
  });
  const deleteFeed = () => perform(async () => {
    try {
      const result = await request(path, {method:'DELETE',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({expectedRevision:deleteRevision})});
      if (result?.capability !== 'manual-feed-delete-v1' || result.id !== feed.id) throw new Error('Deletion unconfirmed.');
      onDeleted(feed.id);
      await refresh();
    } catch {
      setDeleteRevision(null);
      setStatus('Deletion not confirmed. Choose a different restart category, then refresh and review before trying again.');
      await refresh();
    }
  });
  const reviewMembership = mode => perform(async () => {
    const key = selectionKey(items), actionEpoch = reviewEpoch.current;
    const selectionIsCurrent = () => activeRef.current && reviewEpoch.current === actionEpoch && currentKey.current === key;
    try {
      const control = await readControl(), current = await request(path);
      if (current?.capability !== 'manual-feeds-v1' || current.id !== feed.id || !validStoredReferences(current.members)) {
        throw new Error('Feed unavailable.');
      }
      if (mode === 'add' && batchEligible) {
        if (!selectionIsCurrent()) { setStatus('Selection changed. Review it again.'); return; }
        if (current.members.length >= 200) { setStatus('This feed has reached the 200-photo limit.'); return; }
        setMembershipReview({mode:'add-local-batch',key,revision:control.revision,total:current.members.length,
          items:items.map(({observedScopeId,observedScope,title,url}) => ({observedScopeId,observedScope,title,url})),
          present:current.members.map(({reference}) => referenceKey(reference))});
        return;
      }
      if (!selectionIsCurrent()) { setStatus('Selection changed. Review it again.'); return; }
      const scoped = items.length === 1 && isManualScope(items[0].observedScopeId) ? await resolveScopedSelection(items[0]) : null;
      if (!selectionIsCurrent()) { setStatus('Selection changed. Review it again.'); return; }
      const prepared = localEligible ? await prepareLocalSelection(items[0],mode !== 'add') : scoped?.sourceExpected ? scoped : null;
      const selectedMembers = scoped ? scoped.members : prepared ? [prepared.reference] : await resolveSelection(items);
      if (!selectionIsCurrent()) {
        setStatus('Selection changed. Review it again; a photo reference may already have been saved.'); return;
      }
      const present = new Set(current.members.map(({reference}) => JSON.stringify([reference.source,reference.id])));
      if (mode === 'move') {
        const member = selectedMembers[0], from = current.members.findIndex(({reference}) =>
          reference.source === member.source && reference.id === member.id) + 1;
        if (!from) { setStatus('The selected photo is not in this feed.'); return; }
        setMembershipReview({mode, key, revision:control.revision, member, from, position:String(from), total:current.members.length, sourceExpected:prepared?.sourceExpected});
        return;
      }
      const members = selectedMembers.filter(member =>
        present.has(JSON.stringify([member.source,member.id])) === (mode === 'remove'));
      const total = current.members.length + (mode === 'add' ? members.length : -members.length);
      if (total > 200) { setStatus('This feed would exceed the 200-photo limit.'); return; }
      setMembershipReview({mode, key, revision:control.revision, members, other:selectedMembers.length - members.length, total, sourceExpected:prepared?.sourceExpected});
    } catch { setStatus(localEligible && mode === 'add'
      ? 'Local preparation or review was not confirmed. Its reference may already have been saved; refresh and review before trying again.'
      : localEligible && (mode === 'remove' || mode === 'move')
        ? 'Could not review this local photo. It must already have a saved reference; refresh and try again.'
        : 'Could not review this selection. Refresh the feed and try again.'); }
  });
  const addLocalBatch = async review => {
    const controller = new AbortController(), present = new Set(review.present);
    batchAbort.current = controller;
    let added = 0, skipped = 0, total = review.total, revision = review.revision, pendingAdd = false, stopped = false;
    let currentIndex = -1, stage = 'idle';
    const rows = review.items.map(({title,observedScope}) => ({
      title:typeof title === 'string' && title.trim() ? title : 'Untitled photo',
      scope:typeof observedScope === 'string' && observedScope.trim() ? observedScope : 'Local pool', status:'not-attempted'
    }));
    const mark = (index, status) => { rows[index] = {...rows[index],status}; setBatchResult([...rows]); };
    setBatchResult([...rows]);
    const stale = () => controller.signal.aborted || !activeRef.current || currentKey.current !== review.key;
    try {
      if ((await readControl()).revision !== revision) throw new Error('Feed changed.');
      // ponytail: existing one-photo guards avoid a long transaction and never replay an uncertain add.
      for (const [index,item] of review.items.entries()) {
        if (stale() || total >= 200) { stopped = true; break; }
        currentIndex = index; stage = 'preparing';
        const prepared = await prepareLocalSelection(item, false, controller.signal);
        if (stale()) { mark(index,'preparation-unconfirmed'); stage = 'idle'; stopped = true; break; }
        const key = referenceKey(prepared.reference);
        if (present.has(key)) { skipped++; mark(index,'already'); stage = 'idle'; continue; }
        pendingAdd = true; stage = 'adding';
        const result = await request(path + '/members', {method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
          body:JSON.stringify({members:[prepared.reference],expectedRevision:revision,sourceExpected:prepared.sourceExpected})});
        if (result?.capability !== 'manual-feed-append-v1' || result.id !== feed.id || result.added !== 1
          || result.total !== total + 1 || typeof result.revision !== 'string' || !result.revision || result.revision.length > 128) {
          throw new Error('Add unconfirmed.');
        }
        pendingAdd = false; stage = 'idle'; added++; total = result.total; revision = result.revision; present.add(key); mark(index,'added');
      }
      if (stale()) stopped = true;
      if (!stopped && (await readControl()).revision !== revision) throw new Error('Feed changed.');
      setStatus(stopped ? `${added} confirmed added, ${skipped} already in this feed. Remaining photos, if any, were not attempted. Refresh and review again; references may have been saved.`
        : `${added} added, ${skipped} already in this feed. Original photos are unchanged.`);
    } catch {
      if (stage === 'adding') mark(currentIndex,'unconfirmed');
      else if (stage === 'preparing') mark(currentIndex,'preparation-unconfirmed');
      setStatus(`${added} confirmed added, ${skipped} already in this feed. ${pendingAdd ? 'The current photo may have been added. ' : ''}Remaining photos, if any, were not attempted. Refresh and review again; references may have been saved.`);
    } finally {
      batchAbort.current = null; setMembershipReview(null); void refresh();
    }
  };
  const changeMembership = () => perform(async () => {
    if (!membershipReview || !(membershipReview.mode === 'add-local-batch' ? batchEligible : addEligible) || currentKey.current !== membershipReview.key) {
      setStatus('Selection changed. Review it again.'); return;
    }
    if (membershipReview.mode === 'add-local-batch') { setLastUndo(null); await addLocalBatch(membershipReview); return; }
    const {mode,revision,total} = membershipReview, moving = mode === 'move', adding = mode === 'add';
    const actionEpoch = reviewEpoch.current;
    setLastUndo(null);
    const position = Number(membershipReview.position);
    if (moving && !validMovePosition(membershipReview)) {
      setStatus('Choose a different position within this feed.'); return;
    }
    try {
      const suffix = moving ? '/members/move' : adding ? '/members' : '/members/remove';
      const payload = moving ? {member:membershipReview.member,position,expectedRevision:revision,...(membershipReview.sourceExpected ? {sourceExpected:membershipReview.sourceExpected} : {})}
        : {members:membershipReview.members,expectedRevision:revision,...(membershipReview.sourceExpected ? {sourceExpected:membershipReview.sourceExpected} : {})};
      const result = await request(path + suffix,
        {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      if (moving) {
        if (result?.capability !== 'manual-feed-move-v1' || result.id !== feed.id || result.from !== membershipReview.from
          || result.position !== position || result.total !== total || typeof result.revision !== 'string' || !result.revision) {
          throw new Error('Order change unconfirmed.');
        }
      } else {
        const count = adding ? result.added : result.removed;
        if (result?.capability !== (adding ? 'manual-feed-append-v1' : 'manual-feed-remove-v1') || result.id !== feed.id
          || count !== membershipReview.members.length || result.total !== total
          || typeof result.revision !== 'string' || !result.revision) throw new Error('Membership change unconfirmed.');
      }
      setMembershipReview(null);
      await refresh();
      if (activeRef.current && reviewEpoch.current === actionEpoch) {
        if (moving) setLastUndo({kind:'move',member:membershipReview.member,from:membershipReview.from,
          position,total,revision:result.revision,sourceExpected:membershipReview.sourceExpected});
        else if (adding) setLastUndo({kind:'add',members:membershipReview.members,total,
          revision:result.revision,sourceExpected:membershipReview.sourceExpected});
      }
      setStatus(moving ? `Moved the selected reference to position ${position}. Original photos are unchanged.`
        : `${adding ? 'Added' : 'Removed'} ${membershipReview.members.length} photo reference${membershipReview.members.length === 1 ? '' : 's'}${adding ? '' : ' from this feed'}. Original photos are unchanged.`);
    } catch {
      setMembershipReview(null);
      setStatus(`${moving ? 'Move' : adding ? 'Add' : 'Remove'} not confirmed. Refresh the feed and review its members before trying again.`);
    }
  });
  const undoLast = () => perform(async () => {
    if (!lastUndo || !activeRef.current) return;
    const undo = lastUndo;
    // ponytail: consume once; a lost response is uncertain, never replay it.
    setLastUndo(null);
    try {
      if (undo.kind === 'rename') {
        const result = await request(path, {method:'PATCH',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({name:undo.name,expectedRevision:undo.revision})});
        if (result?.capability !== 'manual-feed-rename-v1' || result.id !== feed.id || result.name !== undo.name
          || typeof result.revision !== 'string' || !result.revision) throw new Error('Undo unconfirmed.');
        onRenamed(feed.id, result.name);
        void refresh();
        setStatus('Previous feed name restored. Photos and playback setting are unchanged.');
      } else if (undo.kind === 'add') {
        const result = await request(path + '/members/remove', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({members:undo.members,expectedRevision:undo.revision,
            ...(undo.sourceExpected ? {sourceExpected:undo.sourceExpected} : {})})});
        if (result?.capability !== 'manual-feed-remove-v1' || result.id !== feed.id
          || result.removed !== undo.members.length || result.total !== undo.total - undo.members.length
          || typeof result.revision !== 'string' || !result.revision) throw new Error('Undo unconfirmed.');
        await refresh();
        setStatus('Feed addition undone. Original photos are unchanged; any prepared local reference remains.');
      } else {
        const result = await request(path + '/members/move', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({member:undo.member,position:undo.from,expectedRevision:undo.revision,
            ...(undo.sourceExpected ? {sourceExpected:undo.sourceExpected} : {})})});
        if (result?.capability !== 'manual-feed-move-v1' || result.id !== feed.id || result.from !== undo.position
          || result.position !== undo.from || result.total !== undo.total || typeof result.revision !== 'string' || !result.revision) {
          throw new Error('Undo unconfirmed.');
        }
        await refresh();
        setStatus('Previous photo order restored. Original photos are unchanged.');
      }
    } catch {
      setStatus('Undo not confirmed. Refresh the feed and review its name, order and members before trying again.');
    }
  });
  const reviewMissing = () => perform(async () => {
    setReplacementReview(null);
    try {
      const control = await readControl(), current = await checkReferences();
      const missing = current.members.flatMap(({reference,status}, index) =>
        status === 'missing' ? [{reference, position:index + 1}] : []);
      if (!missing.length) { setStatus('No missing references are currently observed.'); return; }
      setMissingReview({revision:control.revision, count:current.count, missing, selected:[]});
    } catch { setStatus('Missing references could not be reviewed. Refresh and try again.'); }
  });
  const removeMissing = () => perform(async () => {
    setReplacementReview(null);
    try {
      const members = missingReview.missing.filter(({reference}) => missingReview.selected.includes(referenceKey(reference)))
        .map(({reference}) => reference);
      if (!members.length || members.length >= missingReview.count || (members.some(member => member.source === 'local') && members.length !== 1)) return;
      const current = await checkReferences();
      const stillMissing = new Set(current.members.filter(({status}) => status === 'missing')
        .map(({reference}) => JSON.stringify(reference)));
      if (members.some(reference => !stillMissing.has(JSON.stringify(reference)))) {
        setMissingReview(null); setStatus('References changed or became unavailable. Review again.'); return;
      }
      const result = await request(path + '/members/remove', {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({members,expectedRevision:missingReview.revision,...(members[0].source === 'local' ? {missingOnly:true} : {})})});
      if (result?.capability !== 'manual-feed-remove-v1' || result.id !== feed.id || result.removed !== members.length
        || result.total !== missingReview.count - members.length || typeof result.revision !== 'string' || !result.revision) {
        throw new Error('Removal unconfirmed.');
      }
      setMissingReview(null); void refresh();
      setStatus(`Removed ${members.length} missing reference${members.length === 1 ? '' : 's'} from this feed. Original photos are unchanged.`);
    } catch {
      setMissingReview(null);
      setStatus('Removal not confirmed. Refresh the feed and review its references before trying again.');
    }
  });
  const reviewReplacement = entry => perform(async () => {
    setReplacementReview(null);
    if (!missingReview || !localEligible || items.length !== 1 || !activeRef.current) return;
    const key = selectionKey(items), actionEpoch = reviewEpoch.current;
    try {
      const control = await readControl(), current = await checkReferences();
      if (control.revision !== missingReview.revision || current.members[entry.position - 1]?.status !== 'missing'
        || referenceKey(current.members[entry.position - 1]?.reference ?? {}) !== referenceKey(entry.reference)) {
        throw new Error('Feed changed.');
      }
      if (!activeRef.current || actionEpoch !== reviewEpoch.current || currentKey.current !== key) {
        setStatus('Selection changed. Review the replacement again.'); return;
      }
      const prepared = await prepareLocalSelection(items[0]);
      if (!activeRef.current || actionEpoch !== reviewEpoch.current || currentKey.current !== key) {
        setStatus('Selection changed. Review it again; a photo reference may already have been saved.'); return;
      }
      setReplacementReview({key,revision:control.revision,missing:entry.reference,position:entry.position,
        total:current.count,replacement:prepared.reference,sourceExpected:prepared.sourceExpected,title:items[0].title});
    } catch {
      setStatus('Replacement review not confirmed. A photo reference may already have been saved; refresh and review before trying again.');
    }
  });
  const replaceMissing = () => perform(async () => {
    if (!replacementReview || !activeRef.current || currentKey.current !== replacementReview.key) {
      setReplacementReview(null); setStatus('Selection changed. Review the replacement again.'); return;
    }
    const review = replacementReview;
    // ponytail: a lost acknowledgement is uncertain; never replay this replacement.
    setReplacementReview(null); setMissingReview(null); setLastUndo(null);
    try {
      const result = await request(path + '/members/replace-missing-local', {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({missing:review.missing,replacement:review.replacement,expectedRevision:review.revision,sourceExpected:review.sourceExpected})});
      if (result?.capability !== 'manual-feed-replace-local-v1' || result.id !== feed.id || result.position !== review.position
        || result.total !== review.total || typeof result.revision !== 'string' || !result.revision) throw new Error('Replacement unconfirmed.');
      void refresh();
      setStatus(`Replaced the missing reference at position ${result.position}. Original photos are unchanged.`);
    } catch {
      setStatus('Replacement not confirmed. It may have succeeded; refresh the feed and review its references before trying again.');
    }
  });
  const inspect = () => perform(async () => {
    try {
      const result = await checkReferences();
      const reasons = result.exclusionReasons && Object.entries(result.exclusionReasons)
        .map(([reason,count]) => `${count} ${exclusionLabels[reason]}`).join(' · ');
      setShowCacheCheck(true);
      setStatus(`${result.resolved} of ${result.count} references resolved. Missing: ${result.missing} · ambiguous: ${result.ambiguous} · source unavailable: ${result.unavailable}. ${result.visibleCount === null ? 'Feed visibility unavailable.' : `${result.visibleCount} of ${result.count} currently visible in this feed alone.`}${reasons ? ` Excluded: ${reasons}.` : ''} This does not verify photo files or provider connectivity; time, preferences and other feeds can change playback.`);
    } catch { setStatus('Reference status unavailable.'); }
  });
  const inspectCache = () => perform(async () => {
    try {
      const result = await request(path + '/cache');
      const counts = [result?.nonempty,result?.missing,result?.unavailable];
      if (result?.capability !== 'manual-feed-cache-v1' || result.id !== feed.id
        || !Number.isSafeInteger(result.total) || result.total < 1 || result.total > 200
        || counts.some(count => !Number.isSafeInteger(count) || count < 0 || count > 200)
        || counts.reduce((sum,count)=>sum+count,0) !== result.total) throw new Error('Invalid cache result.');
      setStatus(`${result.nonempty} of ${result.total} references have nonempty local cache files. Missing or empty: ${result.missing} · check unavailable: ${result.unavailable}. This does not validate image content, provider access or future playback; a missing cache file does not mean the original is deleted.`);
    } catch { setStatus('Local cache status unavailable.'); }
  });
  const play = () => perform(async () => {
    try {
      const result = await checkReferences();
      if (result.resolved !== result.count) { setStatus('Some references are unavailable or ambiguous; nothing selected.'); return; }
      const selection = await onPlay(feed.id);
      setStatus(selection.hasPhotos
        ? 'Selected for this session. Photo files and restart persistence are not confirmed.'
        : 'Selected, but no playable photos are currently observed. Restart persistence is not confirmed.');
    } catch (error) { setStatus(error?.status === 409 ? 'Selection changed elsewhere. Reload this page and review before trying again.'
      : 'Selection not confirmed. Check current playback before trying again; it may have changed.'); }
  });
  const stop = () => perform(async () => {
    try { await onStop(feed.id); setStatus('Selection changed for this session; restart persistence is not confirmed.'); }
    catch (error) { setStatus(error?.status === 409 ? 'Selection changed elsewhere. Reload this page and review before trying again.'
      : 'Selection not confirmed. Check current playback before trying again; it may have changed.'); }
  });
  return <li>
    <p>{feed.name} · {feed.memberCount} references · {feed.playbackEnabled ? 'playback enabled' : 'playback disabled'}</p>
    <button type="button" disabled={pending} aria-label={`${feed.playbackEnabled ? 'Disable' : 'Enable'} playback for ${feed.name}`}
      onClick={() => change(!feed.playbackEnabled)}>{feed.playbackEnabled ? 'Disable playback' : 'Enable playback'}</button>
    <button type="button" disabled={pending} aria-label={`Check references for ${feed.name}`} onClick={inspect}>Check references</button>
    {showCacheCheck && <button type="button" disabled={pending} aria-label={`Check local cache for ${feed.name}`} onClick={inspectCache}>Check local cache</button>}
    {missingReview ? <div>
      <p>These references were not found in their current Lumina source. This can be temporary and does not prove the photos are deleted.</p>
      <ul>{missingReview.missing.map(({reference,position}) => <li key={referenceKey(reference)} style={{overflowWrap:'anywhere'}}>
        <label><input type="checkbox" aria-label={`Select missing reference ${position}`} disabled={pending}
          checked={missingReview.selected.includes(referenceKey(reference))} onChange={event => {
            const checked = event.target.checked;
            setMissingReview(current => ({...current, selected:checked ? [...current.selected,referenceKey(reference)]
              : current.selected.filter(key => key !== referenceKey(reference))}));
          }} />
          Position {position} · {reference.source === 'google' ? 'Google ID' : 'Local reference'}: {reference.id}</label>
        {reference.source === 'local' && validId(reference.id) && <button type="button" disabled={pending || !localEligible}
          aria-label={`Review replacement of missing reference ${position} in ${feed.name}`}
          onClick={() => reviewReplacement({reference,position})}>Review selected local replacement</button>}
      </li>)}</ul>
      <p>Choose one local photo in the selection to replace a missing local reference. Preparing it may save a reference even if you leave; it does not prove the photos are the same. If playing, playback may refresh.</p>
      {replacementReview && <div>
        <p>Replace missing position {replacementReview.position} with {replacementReview.title}? Other references and original photos remain unchanged.</p>
        {currentKey.current !== replacementReview.key && <p role="alert">Selection changed. Review again.</p>}
        <button type="button" disabled={pending || currentKey.current !== replacementReview.key} onClick={replaceMissing}>Replace reviewed reference</button>
        <button type="button" disabled={pending} onClick={() => setReplacementReview(null)}>Cancel replacement</button>
      </div>}
      <p>{missingReview.selected.length} selected. Keep at least one reference in this feed. Remove local references one at a time. Original photos, ratings and comments stay unchanged.</p>
      <button type="button" disabled={pending || !missingReview.selected.length || missingReview.selected.length >= missingReview.count
        || (missingReview.selected.length > 1 && missingReview.missing.some(({reference}) => reference.source === 'local' && missingReview.selected.includes(referenceKey(reference))))}
        onClick={removeMissing}>Remove selected missing references</button>
      <button type="button" disabled={pending} onClick={() => { setMissingReview(null); setReplacementReview(null); }}>Cancel missing reference review</button>
    </div> : <button type="button" disabled={pending} aria-label={`Review missing references for ${feed.name}`}
      onClick={reviewMissing}>Review missing references</button>}
    <button type="button" disabled={pending || duplicateLocked} aria-label={`Duplicate ${feed.name}`} onClick={() => onDuplicate(feed.id)}>Duplicate</button>
    {renameObservation ? <div>
      <label>New feed name <input aria-label={`New name for ${renameObservation.name}`} value={renameDraft}
        maxLength={80} disabled={pending} onChange={event => setRenameDraft(event.target.value)} /></label>
      <button type="button" disabled={pending} onClick={rename}>Save name</button>
      <button type="button" disabled={pending} onClick={() => setRenameObservation(null)}>Cancel rename</button>
    </div> : <button type="button" disabled={pending} onClick={beginRename} aria-label={`Rename ${feed.name}`}>Rename</button>}
    <details>
      <summary>Delete saved feed</summary>
      <p>Deletes only this feed and its references, not the original photos, ratings or comments.
        Stop using it, choose a different restart category and disable playback first.</p>
      {deleteRevision ? <>
        <button type="button" disabled={pending || duplicateLocked} onClick={deleteFeed} aria-label={`Confirm deletion of ${feed.name}`}>Confirm delete feed</button>
        <button type="button" disabled={pending} onClick={() => setDeleteRevision(null)}>Cancel deletion</button>
      </> : <button type="button" disabled={pending || duplicateLocked} onClick={beginDelete} aria-label={`Review deletion of ${feed.name}`}>Review deletion</button>}
    </details>
    {membershipReview ? <div>
      {membershipReview.mode === 'move' ? <>
        <p>Selected photo: position {membershipReview.from} of {membershipReview.total}.</p>
        <label>Move to position <input type="number" min="1" max={membershipReview.total} value={membershipReview.position}
          disabled={pending} onChange={event => setMembershipReview({...membershipReview,position:event.target.value})} /></label>
        <p>Previous/Next use stored order for visible photos; smart playback remains weighted. Saving may change the current photo.</p>
      </> : membershipReview.mode === 'add-local-batch'
        ? <p>{membershipReview.items.length} selected local photos will be processed one at a time; existing members are skipped. Earlier additions and photo references can remain if a later step fails or you leave. If the feed is playing, playback may update after each addition. Closing Gallery loses this progress report; check the feed before retrying.</p>
      : membershipReview.mode === 'add'
        ? <p>{membershipReview.members.length} new · {membershipReview.other} already in this feed. Photo files are not checked. References with the same URL appear once in Gallery and playback.</p>
        : <p>{membershipReview.members.length} in this feed · {membershipReview.other} not in this feed.
          Removes only references from this feed; original photos, ratings and comments stay unchanged.</p>}
      {currentKey.current !== membershipReview.key && <p role="alert">Selection changed; cancel and review again.</p>}
      {membershipReview.mode === 'remove' && membershipReview.total === 0 && <p role="alert">Keep at least one photo in this feed.</p>}
      <button type="button" disabled={pending || !(membershipReview.mode === 'add-local-batch' ? batchEligible : addEligible) || currentKey.current !== membershipReview.key
        || (membershipReview.mode === 'add-local-batch' ? false : membershipReview.mode === 'move' ? !validMovePosition(membershipReview)
          : !membershipReview.members.length || membershipReview.total === 0)} onClick={changeMembership}>
        {membershipReview.mode === 'move' ? 'Save photo order' : ['add','add-local-batch'].includes(membershipReview.mode) ? 'Add reviewed photos' : 'Remove from this feed'}
      </button>
      <button type="button" disabled={pending} onClick={() => setMembershipReview(null)}>
        {membershipReview.mode === 'move' ? 'Cancel order' : ['add','add-local-batch'].includes(membershipReview.mode) ? 'Cancel add' : 'Cancel remove'}
      </button>
    </div> : <>
      <button type="button" disabled={pending || !(addEligible || batchEligible)} onClick={() => reviewMembership('add')}
        aria-label={`Review adding selection to ${feed.name}`}>{localEligible ? 'Prepare local photo and review addition' : 'Review adding selected'}</button>
      <button type="button" disabled={pending || !addEligible} onClick={() => reviewMembership('remove')}
        aria-label={`Review removing selection from ${feed.name}`}>Review removing selected</button>
      <button type="button" disabled={pending || !addEligible || items.length !== 1} onClick={() => reviewMembership('move')}
        aria-label={`Review ordering selection in ${feed.name}`}>Move one selected photo</button>
      {eligible && items.length !== 1 && <small>Select exactly one photo to change its position.</small>}
    </>}
    {selected ? <button type="button" disabled={pending || typeof onStop !== 'function'} onClick={stop}
      aria-label={`Stop using ${feed.name}`}>Stop using{fallbackCategory ? ` · switch to ${fallbackCategory} if needed` : ''}</button>
      : <button type="button" disabled={pending || !feed.playbackEnabled || typeof onPlay !== 'function'} onClick={play}
        aria-label={`Play only ${feed.name}`}>Play only this feed</button>}
    {lastUndo && active && <div>
      <button type="button" disabled={pending} onClick={undoLast}
        aria-label={`Undo last ${lastUndo.kind === 'rename' ? 'rename' : lastUndo.kind === 'add' ? 'addition' : 'photo move'} in ${feed.name}`}>
        Undo last {lastUndo.kind === 'rename' ? 'rename' : lastUndo.kind === 'add' ? 'addition' : 'move'}</button>
      <small>Available until you leave this review. Feed or source changes can prevent undo; playback may refresh.</small>
    </div>}
    {status && <p role="status">{status}</p>}
    {batchResult && <section aria-label="Local batch result report">
      <p>Observed results for this session; refresh the feed before retrying. Closing Gallery or reloading clears this report.</p>
      <ol className="local-batch-results" aria-label="Local batch results">{batchResult.map((row,index) => <li key={index}>
        {index + 1}. {row.title} · {row.scope} — {({
          'not-attempted':'Not attempted', already:'Already in feed when reviewed', added:'Added',
          unconfirmed:'Unconfirmed · may have been added',
          'preparation-unconfirmed':'Not added · photo reference may have been saved'
        })[row.status]}
      </li>)}</ol>
    </section>}
  </li>;
}

// ponytail: a closed/unavailable API adds no alternate selection or persistence store.
export default function ManualFeedCreator({ items, active = true, selectedCategories = [], onPlayManual, onStopManual, fallbackCategory, onCatalogRefresh }) {
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState(false);
  const catalogRequest = useRef(0);
  const [name, setName] = useState('');
  const [state, setState] = useState({ kind: 'idle' });
  const key = selectionKey(items), currentKey = useRef(key), busy = useRef(false), localPreparation = useRef(null);
  const activeRef = useRef(active);
  currentKey.current = key; activeRef.current = active;
  useEffect(() => { if (!active) localPreparation.current?.abort(); }, [active]);
  const readCatalog = async signal => {
    const response = await fetch(endpoint, { cache: 'no-store', signal });
    if (response.status === 404) return null; // Pilot not enabled on this server.
    if (!response.ok) throw new Error('Manual feeds unavailable.');
    const data = await response.json();
    if (data?.capability !== 'manual-feeds-v1' || !Array.isArray(data.feeds) || data.feeds.length > 200
      || typeof data.complete !== 'boolean' || data.feeds.some(feed => !validId(feed.id) || typeof feed.name !== 'string'
        || !Number.isSafeInteger(feed.memberCount) || feed.memberCount < 1 || feed.memberCount > 200
        || typeof feed.playbackEnabled !== 'boolean')) throw new Error('Manual feeds unavailable.');
    return data;
  };
  useEffect(() => {
    const controller = new AbortController();
    readCatalog(controller.signal).then(setCatalog).catch(() => {
      if (!controller.signal.aborted) setCatalogError(true);
    });
    return () => { controller.abort(); localPreparation.current?.abort(); };
  }, []);
  const refresh = async () => {
    const request = ++catalogRequest.current;
    try {
      const next = await readCatalog();
      if (request !== catalogRequest.current) return;
      if (!next) throw new Error('Manual feeds unavailable.');
      setCatalog(next); setCatalogError(false); if (next) onCatalogRefresh?.();
    } catch { if (request === catalogRequest.current) setCatalogError(true); }
  };
  if (!catalog) return catalogError ? <section className="gallery-manual-feed" aria-label="Create manual feed">
    <p role="alert">Manual feeds unavailable. Your selection is unchanged.</p>
    <button type="button" onClick={refresh}>Retry manual feeds</button>
  </section> : null;

  const onObserved = (id, enabled) => setCatalog(current => current && ({ ...current,
    feeds: current.feeds.map(feed => feed.id === id ? { ...feed, playbackEnabled: enabled } : feed) }));

  const onRenamed = (id, name) => setCatalog(current => current && ({ ...current,
    feeds: current.feeds.map(feed => feed.id === id ? { ...feed, name } : feed) }));

  const onDeleted = id => setCatalog(current => current && ({ ...current,
    feeds: current.feeds.filter(feed => feed.id !== id) }));

  const googleEligible = items.length > 0 && items.length <= 200 && items.every(item => validSelectionScope(item.observedScopeId));
  const localEligible = items.length === 1 && typeof items[0].observedScopeId === 'string'
    && items[0].observedScopeId.startsWith('local:') && items[0].observedScopeId.length > 6;
  const eligible = googleEligible || localEligible;
  const localCreateEligible = items.length > 0 && items.length <= 20 && items.every(item =>
    typeof item.observedScopeId === 'string' && item.observedScopeId.startsWith('local:') && item.observedScopeId.length > 6);
  const createEligible = googleEligible || localCreateEligible;
  const post = async (suffix, body) => {
    const response = await fetch(endpoint + suffix, { method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = new Error('Request could not be confirmed.');
      if (response.status === 409 && ['name-conflict','unresolved-members','feed-limit','preview-conflict'].includes(body?.code)) error.code = body.code;
      throw error;
    }
    return response.json();
  };
  const duplicate = async id => {
    if (busy.current) return;
    busy.current = true; setState({kind:'preparing'});
    try {
      const control = await readFeedControl(id);
      const feed = await request(`${endpoint}/${encodeURIComponent(id)}`);
      if (feed?.capability !== 'manual-feeds-v1' || feed.id !== id || typeof feed.name !== 'string'
        || !validStoredReferences(feed.members) || feed.members.some(member => member.status !== 'resolved')) throw new Error('Feed unavailable.');
      // ponytail: an explicit snapshot reuses the existing create and retry path.
      setName(feed.name.length <= 75 ? `${feed.name} copy` : '');
      setState({kind:'duplicate', source:feed.name, members:feed.members.map(member => member.reference), sourceRevision:control.revision});
    } catch { setState({kind:'error', message:'Cannot duplicate this feed: its photo references must be available and unambiguous.'}); }
    finally { busy.current = false; }
  };
  const prepare = async () => {
    const draft = state.kind === 'duplicate' ? state : null;
    if (busy.current || (!draft && !createEligible)) return;
    const cleanName = name.normalize('NFKC').trim();
    if (!cleanName || cleanName.length > 80 || /[\p{Cc}]/u.test(cleanName) || !globalThis.crypto?.randomUUID) {
      const message = 'Enter a valid name of up to 80 characters in a secure browser.';
      setState(draft ? {...draft, message} : {kind:'error', message}); return;
    }
    if (draft && catalog.feeds.some(feed => feed.name.normalize('NFKC').trim().toLowerCase() === cleanName.toLowerCase())) {
      setState({...draft, message:'A saved feed already has that name. Choose another.'}); return;
    }
    busy.current = true; setState({kind:'preparing'});
    const preparedKey = draft ? null : key;
    try {
      // ponytail: bind an existing local feed selection to the same store revision as its preview.
      const scoped = !draft && items.length === 1 && isManualScope(items[0].observedScopeId)
        ? {control:await readFeedControl(items[0].observedScopeId.slice('manual:'.length)),
          selection:await resolveScopedSelection(items[0])} : null;
      let members;
      if (draft) members = draft.members;
      else if (localCreateEligible) {
        const controller = new AbortController();
        localPreparation.current = controller;
        members = [];
        // ponytail: sequential preparation stops before assigning another reference to a stale selection.
        for (const item of items) {
          if (controller.signal.aborted || !activeRef.current || currentKey.current !== preparedKey) throw new Error('Selection changed.');
          members.push((await prepareLocalSelection(item, false, controller.signal)).reference);
        }
        if (controller.signal.aborted || !activeRef.current || currentKey.current !== preparedKey) throw new Error('Selection changed.');
      } else members = scoped ? scoped.selection.members : await resolveSelection(items);
      const payload = { requestId: globalThis.crypto.randomUUID(), name: cleanName, members };
      const preview = await post('/preview', payload);
      if (draft?.members.some(member => member.source === 'local') && typeof preview?.revision === 'string'
        && !preview.revision.startsWith(`${draft.sourceRevision}.`)) {
        const error = new Error('Feed list changed. Cancel this copy and duplicate the feed again.');
        error.code = 'source-changed';
        throw error;
      }
      if (preview?.capability !== 'manual-feeds-v1' || preview.name !== cleanName || preview.canCreate !== true
        || preview.reason !== null || typeof preview.revision !== 'string' || !preview.revision || preview.revision.length > 128 || !Array.isArray(preview.members) || preview.members.length !== payload.members.length
        || preview.members.some((row, index) => row.status !== 'resolved' || row.reference?.source !== payload.members[index].source
          || row.reference?.id !== payload.members[index].id)
        || (scoped && preview.revision !== `${scoped.control.revision}${scoped.selection.sourceExpected ? `.${scoped.selection.sourceExpected}` : ''}`)) {
        throw new Error('Selection unavailable.');
      }
      if (preparedKey !== null && currentKey.current !== preparedKey) throw new Error('Selection changed.');
      setState({kind:'ready', payload:{...payload, expected:preview.revision}, key:preparedKey, draft});
    } catch (error) {
      const message = error?.code === 'source-changed' ? error.message
        : preparedKey !== null && currentKey.current !== preparedKey
        ? `Selection changed. Review it and preview again.${localCreateEligible ? ' Some photo references may already have been saved.' : ''}` : !draft && localCreateEligible ? 'Local preparation or preview was not confirmed. Check the photos before retrying; some photo references may already have been saved.' : 'Preview unavailable. Check the name and photo references, then retry.';
      setState(draft ? {...draft, message} : {kind:'error', message});
    } finally { localPreparation.current = null; busy.current = false; }
  };
  const save = async () => {
    if (busy.current || !['ready','uncertain'].includes(state.kind)) return;
    if (state.kind === 'ready' && state.key !== null && currentKey.current !== state.key) {
      setState({kind:'error', message:'Selection changed. Review it and preview again.'}); return;
    }
    const {payload, key:preparedKey, draft} = state;
    busy.current = true; setState({kind:'saving', payload, key:preparedKey, draft});
    try {
      const result = await post('', payload);
      if (result?.capability !== 'manual-feeds-v1' || !validId(result.id) || typeof result.name !== 'string'
        || !result.name.trim() || result.name.length > 80 || typeof result.playbackEnabled !== 'boolean'
        || typeof result.reconciled !== 'boolean'
        || (!result.reconciled && (result.name !== payload.name || result.playbackEnabled))) throw new Error('Save unconfirmed.');
      setState({kind:'saved', name:result.name, playbackEnabled:result.playbackEnabled});
      // ponytail: a delayed catalogue read must not hold the confirmed-save guard.
      void refresh();
    } catch (error) {
      if (error?.code === 'preview-conflict') {
        if (state.kind === 'uncertain') setState({kind:'uncertain', payload, key:preparedKey, draft, stale:true});
        else {
          const message = 'The feed list changed. Preview again before saving.';
          setState(draft ? {...draft, message} : {kind:'error', message});
        }
      } else if (state.kind !== 'uncertain' && error?.code === 'feed-limit') {
        const message = 'The limit of 200 saved feeds has been reached.';
        setState(draft ? {...draft, message} : {kind:'error', message});
      } else if (draft && state.kind !== 'uncertain' && ['name-conflict','unresolved-members'].includes(error?.code)) {
        const message = error.code === 'name-conflict' ? 'That name was taken. Choose another.' : 'Photo references changed. Check them and preview again.';
        setState({...draft, message});
      } else setState({kind:'uncertain', payload, key:preparedKey, draft});
    } finally { busy.current = false; }
  };
  const locked = ['preparing','ready','saving','uncertain'].includes(state.kind);
  return <section className="gallery-manual-feed" aria-label="Create manual feed">
    <h4>Create a manual feed</h4>
    <p>Select Google-cache photos or up to 20 local photos. Saving stores references, not photo files; new feeds start with playback disabled.</p>
    <p>A local pool’s retention rules may remove a photo. A feed reference does not keep it in the source pool.</p>
    {localEligible && <p>Adding a local photo may add a persistent reference even if you discard the preview. Removing or reordering a reference does not assign one or delete the photo.</p>}
    {localCreateEligible && !localEligible && <p>Preparing photos may assign persistent references; some references may already have been saved even if you discard or retry. Photos are not deleted.</p>}
    <details><summary>Saved manual feeds</summary>
      <button type="button" onClick={refresh}>Refresh saved feeds</button>
      {catalogError && <p role="alert">Feed list could not be refreshed; the previous list may be stale.</p>}
      {!catalog.complete && <p>Only the first 200 saved feeds are shown.</p>}
      {!catalog.feeds.length ? <p>No saved feeds in this list.</p> : <ul>
        {catalog.feeds.map(feed => <ManualFeedControl key={feed.id} feed={feed}
          selected={selectedCategories.includes(`manual:${feed.id}`)} onPlay={onPlayManual} onStop={onStopManual}
          fallbackCategory={selectedCategories.length <= 1 ? fallbackCategory : null} onObserved={onObserved} onRenamed={onRenamed} onDeleted={onDeleted}
          onDuplicate={duplicate} duplicateLocked={locked || state.kind === 'duplicate'} refresh={refresh} items={items} eligible={googleEligible} addEligible={eligible} localEligible={localEligible} batchEligible={localCreateEligible && !localEligible} active={active} currentKey={currentKey} />)}
      </ul>}
    </details>
    {!createEligible && state.kind !== 'duplicate' && <p>Select Google photos from the retained cache or a saved manual feed, or up to 20 photos from local pools.</p>}
    <label>Feed name <input value={name} maxLength={80} disabled={locked} onChange={event => setName(event.target.value)} /></label>
    {state.kind === 'duplicate' && <>
      <p>Snapshot of {state.source}: {state.members.length} references in saved order. Later membership or order changes to the original feed will not update this copy. Photos and ratings remain shared; playback starts disabled.</p>
      {state.message && <p role="alert">{state.message}</p>}
      <button type="button" onClick={() => setState({kind:'idle'})}>Cancel duplicate</button>
    </>}
    {!locked && <button type="button" disabled={state.kind !== 'duplicate' && !createEligible} onClick={prepare}>{localCreateEligible && state.kind !== 'duplicate' ? (localEligible ? 'Prepare local photo and preview' : 'Prepare local photos and preview') : 'Preview manual feed'}</button>}
    {state.kind === 'preparing' && <p role="status">Checking current selection…</p>}
    {state.kind === 'ready' && <>
      <p role="status">{state.payload.name}: {state.payload.members.length} {state.key === null ? 'references in snapshot' : 'selected'}. Image availability is not verified.</p>
      {state.key !== null && key !== state.key && <p role="alert">Selection changed; preview again before saving.</p>}
      <button type="button" disabled={state.key !== null && key !== state.key} onClick={save}>Save manual feed</button>
      <button type="button" onClick={() => setState({kind:'idle'})}>Discard preview</button>
    </>}
    {state.kind === 'saving' && <p role="status">Saving…</p>}
    {state.kind === 'uncertain' && <>
      <p role="alert">Save not confirmed. Retry this exact request; it may already be saved. Closing Gallery or reloading loses this retry state—check the feed list before creating another.</p>
      {state.stale && <p role="alert">The preview is now stale. The earlier save may have succeeded and later been removed; the current feed list cannot prove what happened.</p>}
      <button type="button" onClick={save}>Retry exact save</button>
      {state.stale && <button type="button" onClick={() => setState(state.draft ? {...state.draft, message:'Previous save remains unconfirmed. Review and preview again only if you choose.'} : {kind:'error', message:'Previous save remains unconfirmed. Review and preview again only if you choose.'})}>Discard retry and review again</button>}
    </>}
    {state.kind === 'error' && <p role="alert">{state.message}</p>}
    {state.kind === 'saved' && <p role="status">{state.name} saved with playback {state.playbackEnabled ? 'enabled' : 'disabled'}.</p>}
  </section>;
}
