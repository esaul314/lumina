import { useEffect, useRef, useState } from 'react';
import { galleryObservationSourceLabel } from '../../state/permanentGallery.js';
import { formatCacheSummary, formatReferenceSummary, readReferenceSummary, validStoredReferences, manualFeedRetryKey, encodeManualFeedRetry, decodeManualFeedRetry, nextBatchAdditionUndo, parseManualPreviewRevision } from '../../state/manualFeedSummary.js';

const endpoint = '/api/admin/manual-feeds';
const localReferenceRestartMessage = 'A local photo reference may have been saved, but could not be confirmed. Local collection saves are paused. Preserve drafts, check storage, and restart Lumina before reviewing again.';
const localReferenceFailure = error => error?.code === 'local-reference-restart-required' ? localReferenceRestartMessage : null;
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
const isLocalScope = scope => typeof scope === 'string' && scope.startsWith('local:') && scope.length > 6;
const boundedReadSignal = signal => {
  const deadline = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal,deadline]) : deadline;
};
const request = async (path, options = {}) => {
  const read = options.method === undefined || options.method === 'GET';
  const response = await fetch(path, { cache:'no-store', ...options,
    ...(read ? {signal:boundedReadSignal(options.signal)} : {}) });
  if (!response.ok) {
    if (path === endpoint + '/prepare-local-selection' && response.status === 503
      && response.headers?.get('X-Lumina-Local-Reference') === 'restart-required') {
      throw Object.assign(new Error(localReferenceRestartMessage), {code:'local-reference-restart-required'});
    }
    throw new Error('Request unconfirmed.');
  }
  return response.json();
};

const readFeedControl = async (id, signal) => {
  const data = await request(`${endpoint}/${encodeURIComponent(id)}/playback`, {signal});
  if (signal?.aborted) throw signal.reason;
  if (data?.capability !== 'manual-feed-playback-v1' || data.id !== id
    || typeof data.enabled !== 'boolean' || typeof data.revision !== 'string'
    || !data.revision || data.revision.length > 128) throw new Error('Control unavailable.');
  return data;
};

// ponytail: keep preview failure choices separate from the effectful preparation.
const previewFailureMessage = (error, current, preparesLocal, duplicate, mixed) => {
  const recovery = localReferenceFailure(error);
  if (recovery) return recovery;
  if (error?.code === 'source-changed') return error.message;
  if (!current) return `Selection changed. Review it and preview again.${preparesLocal ? ' Some photo references may already have been saved.' : ''}`;
  if (!duplicate && preparesLocal) return 'Local preparation or preview was not confirmed. Check the photos before retrying; some photo references may already have been saved.'
    + (mixed ? ' If a local photo has duplicate rows, try selecting it alone and choosing Review matching local rows. Then add other eligible photos after reviewing the saved feed; check the resulting order.' : '');
  return 'Preview unavailable. Check the name and photo references, then retry.' + (preparesLocal ? ' Some photo references may already have been saved.' : '');
};

const resolveSelection = async (items, signal) => {
  const observations = items.map(item => ({scope:item.observedScopeId, url:item.url}));
  const result = await request(endpoint + '/resolve-google-selection', {method:'POST',headers:{'Content-Type':'application/json'},
    signal,body:JSON.stringify({observations})});
  if (signal?.aborted) throw signal.reason;
  if (result?.capability !== 'google-selection-v1' || !validMembers(result.members, observations.length)) {
    throw new Error('Selection unavailable.');
  }
  return result.members;
};
const prepareLocalSelection = async (item, existingOnly = false, signal, occurrence) => {
  const result = await request(endpoint + '/prepare-local-selection', {method:'POST',
    headers:{'Content-Type':'application/json'},signal,body:JSON.stringify({scope:item.observedScopeId,url:item.url,
      ...(existingOnly ? {existingOnly:true} : {}),...(occurrence ? {occurrence} : {})})});
  if (signal?.aborted) throw signal.reason;
  if (result?.capability !== 'local-selection-v1' || result.reference?.source !== 'local'
    || !validId(result.reference.id) || typeof result.sourceExpected !== 'string'
    || !/^[a-f0-9]{64}$/.test(result.sourceExpected)) throw new Error('Local preparation unconfirmed.');
  return result;
};
// ponytail: resolve the displayed source and its guard in the same owner read.
const resolveScopedSelection = async item => {
  const id = item.observedScopeId.slice('manual:'.length);
  const result = await request(endpoint + '/resolve-manual-selection', {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id,url:item.url,includeObservation:true})});
  const reference=result?.reference, observation=result?.observation;
  if (result?.capability !== 'manual-selection-v1' || !reference || !['local','google'].includes(reference.source)
    || typeof reference.id !== 'string' || !reference.id.trim()
    || (reference.source === 'local' ? !validId(reference.id) || !/^[a-f0-9]{64}$/.test(result.sourceExpected)
      : result.sourceExpected !== undefined)
    || !observation || !Number.isSafeInteger(observation.position) || observation.position<0
    || (reference.source==='local' && (typeof observation.pool!=='string' || !observation.pool))) {
    throw new Error('Source feed selection changed.');
  }
  return {members:[reference],...(result.sourceExpected ? {sourceExpected:result.sourceExpected} : {}),
    manualSource:{selectedPool:item.pool || 'unknown',pool:reference.source==='local' ? observation.pool : 'Google Photos',
      position:observation.position}};
};

// A Gallery selection is URL-based; a current same-URL member is not proof it
// is the photo selected earlier. The user must explicitly choose the current one.
const multipleManualSources = (items,members) => items.flatMap((item,index)=>isManualScope(item.observedScopeId)
  ? [{title:item.title || 'Untitled photo',selectedPool:item.pool || 'unknown',pool:'Google Photos',currentId:members[index].id}] : []);

function ManualSourceReview({sources, checked, onChange}) {
  return <div>
    {sources.map((source,index)=><div key={index}><p>{source.title && source.title+' · '}Earlier selection: {source.selectedPool}.
      Current saved-feed member: {source.pool}{source.position !== undefined && ', row '+(source.position+1)}.</p>
      {source.currentId && <details><summary>Current Google reference</summary><code style={{overflowWrap:'anywhere'}}>{source.currentId}</code></details>}</div>)}
    <p>A different photo may now share a URL, even in the same pool; row positions can change.</p>
    <label><input type="checkbox" checked={checked} onChange={event=>onChange(event.target.checked)} />
      Use the current saved-feed member or members, even if different from the earlier selection</label>
  </div>;
}

const undoActionLabel = ({kind}) => ({
  rename:'rename', add:'addition', remove:'removal', move:'photo move', 'batch-add':'photo added from batch'
})[kind];

// ponytail: a row choice is an observation, not a new photo identity.
const chosenLocalOccurrence = (choice, item, key, epoch) => {
  if (!choice || choice.key !== key || choice.epoch !== epoch || choice.selected === ''
    || typeof item?.observedScopeId !== 'string') return null;
  const row = choice.view.occurrences[Number(choice.selected)];
  if (!row || row.pool !== item.observedScopeId.slice(6)) return null;
  return {index:row.index,expected:row.expected,savedExpected:row.savedExpected,rawExpected:choice.view.rawExpected};
};

const projectLocalRowChoice = ({choiceState,item,key,epoch}) => {
  const choice = choiceState?.choice;
  const occurrence = choice?.kind === 'choose-local-row' ? chosenLocalOccurrence(choice,item,key,epoch) : null;
  const needsChoice = choice?.kind === 'checking-local-rows' || (choice?.kind === 'choose-local-row' && !occurrence);
  return {occurrence, needsChoice};
};

const validMovePosition = ({position,from,total}) => {
  const value = Number(position);
  return Number.isSafeInteger(value) && value >= 1 && value <= total && value !== from;
};

function ManualFeedControl({ feed, selected, onPlay, onStop, fallbackCategory, onObserved, onRenamed, onDeleted, onDeletionUnconfirmed, beginDeletion, endDeletion, onDuplicate, duplicateLocked, refresh, catalogRequest, catalogRevision, items, eligible, addEligible, localEligible, batchEligible, active, currentKey, selectionEpoch, localChoiceRef }) {
  const [status, setStatus] = useState('');
  const [showCacheCheck, setShowCacheCheck] = useState(false);
  const [referenceIssues, setReferenceIssues] = useState(null);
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
  const referenceAbort = useRef(null), referenceGeneration = useRef(null), seenCatalog = useRef(catalogRevision);
  const mounted = useRef(true), latestItems = useRef(items);
  activeRef.current = active; latestItems.current = items;
  useEffect(() => {
    if (!active) {
      reviewEpoch.current++; batchAbort.current?.abort(); referenceAbort.current?.abort();
      setLastUndo(null); setMembershipReview(null); setMissingReview(null); setReplacementReview(null); setReferenceIssues(null);
      if (referenceGeneration.current !== null) { referenceGeneration.current = null; setStatus('Reference check cleared. Check references again.'); }
    }
  }, [active]);
  useEffect(() => {
    if (seenCatalog.current === catalogRevision) return;
    seenCatalog.current = catalogRevision;
    if (referenceGeneration.current !== null && referenceGeneration.current < catalogRevision) {
      referenceAbort.current?.abort(); referenceGeneration.current = null; setReferenceIssues(null);
      setStatus('Feed list refresh requested; check references again.');
    }
  }, [catalogRevision]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; batchAbort.current?.abort(); referenceAbort.current?.abort(); };
  }, []);
  const readControl = signal => readFeedControl(feed.id, signal);
  const localChoiceChanged = review => review.localChoice !== undefined && localChoiceRef.current !== review.localChoice;
  const selectionReviewStale = review => currentKey.current !== review.key
    || selectionEpoch.current !== review.selectionGeneration || localChoiceChanged(review);
  const checkReferences = async signal => readReferenceSummary(await request(path, {signal}), feed.id);
  const perform = async action => {
    if (busy.current) return;
    busy.current = true; referenceGeneration.current = null; setPending(true); setStatus(''); setReferenceIssues(null);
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
    if (!beginDeletion(feed.id)) {
      setDeleteRevision(null);
      setStatus('A deletion for this feed is already awaiting confirmation. Wait before trying again.');
      return;
    }
    try {
      const result = await request(path, {method:'DELETE',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({expectedRevision:deleteRevision})});
      if (result?.capability !== 'manual-feed-delete-v1' || result.id !== feed.id) throw new Error('Deletion unconfirmed.');
      onDeleted(feed.id);
      await refresh();
    } catch {
      setDeleteRevision(null);
      setStatus('Deletion not confirmed. Choose a different restart category, then refresh and review before trying again.');
      onDeletionUnconfirmed(feed);
      await refresh();
    } finally { endDeletion(feed.id); }
  });
  const reviewMembership = mode => perform(async () => {
    const key = selectionKey(items), actionEpoch = reviewEpoch.current, selectionGeneration=selectionEpoch.current;
    const choiceState = mode === 'add' && localEligible ? localChoiceRef.current : undefined;
    const {occurrence, needsChoice} = projectLocalRowChoice({choiceState,item:items[0],key,epoch:selectionGeneration});
    const selectionIsCurrent = () => activeRef.current && reviewEpoch.current === actionEpoch
      && !selectionReviewStale({key,selectionGeneration,localChoice:choiceState});
    if (needsChoice) {
      setStatus('Choose a current local row before adding.'); return;
    }
    try {
      const control = await readControl(), current = await request(path);
      if (current?.capability !== 'manual-feeds-v1' || current.id !== feed.id || !validStoredReferences(current.members)) {
        throw new Error('Feed unavailable.');
      }
      if (mode === 'add' && batchEligible) {
        if (!selectionIsCurrent()) { setStatus('Selection changed. Review it again.'); return; }
        if (current.members.length >= 200) { setStatus('This feed has reached the 200-photo limit.'); return; }
        setMembershipReview({mode:'add-batch',key,selectionGeneration,revision:control.revision,total:current.members.length,
          items:items.map(({observedScopeId,observedScope,title,url}) => ({observedScopeId,observedScope,title,url})),
          sourceLabels:items.map(galleryObservationSourceLabel),
          present:current.members.map(({reference}) => referenceKey(reference))});
        return;
      }
      if (!selectionIsCurrent()) { setStatus('Selection changed. Review it again.'); return; }
      const scoped = items.length === 1 && isManualScope(items[0].observedScopeId) ? await resolveScopedSelection(items[0]) : null;
      if (!selectionIsCurrent()) { setStatus('Selection changed. Review it again.'); return; }
      const prepared = localEligible ? await prepareLocalSelection(items[0],mode !== 'add',undefined,occurrence) : scoped?.sourceExpected ? scoped : null;
      const selectedMembers = scoped ? scoped.members : prepared ? [prepared.reference] : await resolveSelection(items);
      const manualSources=scoped?.manualSource ? [scoped.manualSource] : items.length>1 ? multipleManualSources(items,selectedMembers) : [];
      if (!selectionIsCurrent()) {
        setStatus('Selection changed. Review it again; a photo reference may already have been saved.'); return;
      }
      const present = new Set(current.members.map(({reference}) => JSON.stringify([reference.source,reference.id])));
      if (mode === 'move') {
        const member = selectedMembers[0], from = current.members.findIndex(({reference}) =>
          reference.source === member.source && reference.id === member.id) + 1;
        if (!from) { setStatus('The selected photo is not in this feed.'); return; }
        setMembershipReview({mode, key, selectionGeneration, revision:control.revision, member, from, position:String(from), total:current.members.length,
          sourceExpected:prepared?.sourceExpected,manualSources,sourceConfirmed:false});
        return;
      }
      const members = selectedMembers.filter(member =>
        present.has(JSON.stringify([member.source,member.id])) === (mode === 'remove'));
      const total = current.members.length + (mode === 'add' ? members.length : -members.length);
      if (total > 200) { setStatus('This feed would exceed the 200-photo limit.'); return; }
      const selectedKeys = new Set(members.map(referenceKey));
      const removedEntries = mode === 'remove' ? current.members.flatMap(({reference},index) =>
        selectedKeys.has(referenceKey(reference)) ? [{member:{source:reference.source,id:reference.id},position:index + 1}] : []) : [];
      if (mode === 'remove' && removedEntries.length !== members.length) throw new Error('Feed selection changed.');
      setMembershipReview({mode, key, selectionGeneration, revision:control.revision, members, removedEntries,
        other:selectedMembers.length - members.length, total, sourceExpected:prepared?.sourceExpected,
        localChoice:choiceState,manualSources,sourceConfirmed:false});
    } catch (error) { setStatus(localReferenceFailure(error) ?? (localEligible && mode === 'add'
      ? 'Local preparation or review was not confirmed. Its reference may already have been saved; refresh and review before trying again.'
      : localEligible && (mode === 'remove' || mode === 'move')
        ? 'Could not review this local photo. It must already have a saved reference; refresh and try again.'
        : 'Could not review this selection. Refresh the feed and try again.')); }
  });
  const addSelectedBatch = async review => {
    const controller = new AbortController(), present = new Set(review.present);
    const deadline = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    batchAbort.current = controller;
    let added = 0, skipped = 0, total = review.total, revision = review.revision, stopped = false;
    // ponytail: the stage also identifies an add whose result is unconfirmed.
    let currentIndex = -1, stage = 'idle', lastAddition = null;
    const rows = review.items.map(({title,observedScopeId},index) => ({
      title:typeof title === 'string' && title.trim() ? title : 'Untitled photo',
      scope:typeof review.sourceLabels?.[index] === 'string' && review.sourceLabels[index].trim() ? review.sourceLabels[index]
        : observedScopeId === 'google-cache' ? 'Google Photos' : 'Local pool', status:'not-attempted'
    }));
    const mark = (index, status) => { rows[index] = {...rows[index],status}; setBatchResult([...rows]); };
    const notAdded = index => isLocalScope(review.items[index]?.observedScopeId) ? 'preparation-unconfirmed' : 'source-unconfirmed';
    setBatchResult([...rows]);
    const stale = () => controller.signal.aborted || !activeRef.current || currentKey.current !== review.key
      || selectionEpoch.current !== review.selectionGeneration;
    try {
      if ((await readControl(deadline())).revision !== revision) throw new Error('Feed changed.');
      // ponytail: existing one-photo guards avoid a long transaction and never replay an uncertain add.
      for (const [index,item] of review.items.entries()) {
        if (stale() || total >= 200) { stopped = true; break; }
        currentIndex = index; stage = 'preparing';
        const sourceSignal = deadline();
        const prepared = isLocalScope(item.observedScopeId)
          ? await prepareLocalSelection(item, false, sourceSignal)
          : {reference:(await resolveSelection([item], sourceSignal))[0]};
        if (stale()) { mark(index,notAdded(index)); stage = 'idle'; stopped = true; break; }
        const key = referenceKey(prepared.reference);
        if (present.has(key)) { skipped++; mark(index,'already'); stage = 'idle'; continue; }
        stage = 'adding';
        const appendSignal = deadline();
        const result = await request(path + '/members', {method:'POST',headers:{'Content-Type':'application/json'},signal:appendSignal,
          body:JSON.stringify({members:[prepared.reference],expectedRevision:revision,sourceExpected:prepared.sourceExpected})});
        if (appendSignal.aborted) throw appendSignal.reason;
        if (result?.capability !== 'manual-feed-append-v1' || result.id !== feed.id || result.added !== 1
          || result.total !== total + 1 || typeof result.revision !== 'string' || !result.revision || result.revision.length > 128) {
          throw new Error('Add unconfirmed.');
        }
        stage = 'idle'; added++; total = result.total; revision = result.revision; present.add(key); mark(index,'added');
        lastAddition = {kind:'batch-add',members:[prepared.reference],sourceExpected:prepared.sourceExpected,rowIndex:index,total,revision,
          reviewKey:review.key,selectionGeneration:review.selectionGeneration,previous:lastAddition};
      }
      if (stale()) stopped = true;
      if (!stopped && (await readControl(deadline())).revision !== revision) throw new Error('Feed changed.');
      if (stale()) stopped = true;
      if (!stopped && lastAddition) setLastUndo(lastAddition);
      setStatus(stopped ? `${added} confirmed added, ${skipped} already in this feed. Remaining photos, if any, were not attempted. Refresh and review again; references may have been saved.`
        : `${added} added, ${skipped} already in this feed. Original photos are unchanged.`);
    } catch (error) {
      if (stage === 'adding') mark(currentIndex,'unconfirmed');
      else if (stage === 'preparing') mark(currentIndex,notAdded(currentIndex));
      setStatus(`${added} confirmed added, ${skipped} already in this feed. ${stage === 'adding' ? 'The current photo may have been added. ' : ''}Remaining photos, if any, were not attempted. ${localReferenceFailure(error) ?? 'Refresh and review again; references may have been saved.'}`);
    } finally {
      batchAbort.current = null; setMembershipReview(null); void refresh();
    }
  };
  const changeMembership = () => perform(async () => {
    if (!membershipReview || !(membershipReview.mode === 'add-batch' ? batchEligible : addEligible)
      || selectionReviewStale(membershipReview)) {
      setStatus('Selection changed. Review it again.'); return;
    }
    if (membershipReview.mode === 'add-batch') { setLastUndo(null); await addSelectedBatch(membershipReview); return; }
    if (membershipReview.manualSources?.length && !membershipReview.sourceConfirmed) {
      setStatus('Confirm the current saved-feed member before continuing.'); return;
    }
    const {mode,revision,total} = membershipReview, moving = mode === 'move', adding = mode === 'add';
    const actionEpoch = reviewEpoch.current, actionKey = membershipReview.key;
    const currentAction = () => activeRef.current && reviewEpoch.current === actionEpoch
      && currentKey.current === actionKey && !selectionReviewStale(membershipReview);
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
      if (currentAction()) setMembershipReview(null);
      const galleryRequested = await refresh({shouldNotify:currentAction});
      if (currentAction()) {
        if (moving) setLastUndo({kind:'move',member:membershipReview.member,from:membershipReview.from,
          position,total,revision:result.revision,sourceExpected:membershipReview.sourceExpected});
        else if (adding) setLastUndo({kind:'add',members:membershipReview.members,total,
          revision:result.revision,sourceExpected:membershipReview.sourceExpected});
        else setLastUndo({kind:'remove',entries:membershipReview.removedEntries,total,
          revision:result.revision,sourceExpected:membershipReview.sourceExpected});
        const message = moving ? `Moved the selected reference to position ${position}. Original photos are unchanged.`
          : `${adding ? 'Added' : 'Removed'} ${membershipReview.members.length} photo reference${membershipReview.members.length === 1 ? '' : 's'}${adding ? '' : ' from this feed'}. Original photos are unchanged.`;
        setStatus(galleryRequested ? message : `${message} Gallery may be out of date; refresh saved feeds when ready.`);
      } else {
        setStatus('An earlier feed change finished. Review the saved feed; Gallery may be out of date.');
      }
    } catch {
      if (currentAction()) {
        setMembershipReview(null);
        setStatus(`${moving ? 'Move' : adding ? 'Add' : 'Remove'} not confirmed. Refresh the feed and review its members before trying again.`);
      } else {
        setStatus('An earlier feed change was not confirmed and may have succeeded. The saved-feed list may be out of date; refresh and review its members before trying again.');
      }
    }
  });
  const undoLast = () => perform(async () => {
    if (!lastUndo || !activeRef.current) return;
    const undo = lastUndo, actionEpoch = reviewEpoch.current, actionKey = currentKey.current, actionSelection = selectionEpoch.current;
    if (undo.kind === 'batch-add' && (undo.reviewKey !== actionKey || undo.selectionGeneration !== actionSelection)) {
      setLastUndo(null); setStatus('Selection changed. Review the saved feed before continuing.'); return;
    }
    const currentAction = () => mounted.current && activeRef.current && reviewEpoch.current === actionEpoch
      && currentKey.current === actionKey && selectionEpoch.current === actionSelection;
    const undoStatus = (message, galleryRequested) => setStatus(currentAction()
      ? `${message}${galleryRequested ? '' : ' Gallery may be out of date; refresh saved feeds when ready.'}`
      : 'An earlier Undo finished. Review the saved feed; Gallery may be out of date.');
    // ponytail: consume once; a lost response is uncertain, never replay it.
    setLastUndo(null);
    const controller = undo.kind === 'batch-add' ? new AbortController() : null;
    if (controller) batchAbort.current = controller;
    const deadline = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    let removalAttempted = false;
    try {
      if (undo.kind === 'rename') {
        const result = await request(path, {method:'PATCH',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({name:undo.name,expectedRevision:undo.revision})});
        if (result?.capability !== 'manual-feed-rename-v1' || result.id !== feed.id || result.name !== undo.name
          || typeof result.revision !== 'string' || !result.revision) throw new Error('Undo unconfirmed.');
        if (currentAction()) onRenamed(feed.id, result.name);
        const galleryRequested = await refresh({shouldNotify:currentAction});
        undoStatus('Previous feed name restored. Photos and playback setting are unchanged.',galleryRequested);
      } else if (undo.kind === 'add' || undo.kind === 'batch-add') {
        // ponytail: preserve each original source observation; never refresh away an intervening change.
        const sourceExpected = undo.sourceExpected;
        const signal = controller ? deadline() : undefined;
        removalAttempted = true;
        const result = await request(path + '/members/remove', {method:'POST',headers:{'Content-Type':'application/json'},signal,
          body:JSON.stringify({members:undo.members,expectedRevision:undo.revision,
            ...(sourceExpected ? {sourceExpected} : {})})});
        if (signal?.aborted) throw signal.reason;
        if (result?.capability !== 'manual-feed-remove-v1' || result.id !== feed.id
          || result.removed !== undo.members.length || result.total !== undo.total - undo.members.length
          || typeof result.revision !== 'string' || !result.revision) throw new Error('Undo unconfirmed.');
        const galleryRequested = await refresh({shouldNotify:currentAction});
        if (undo.kind === 'batch-add' && currentAction()) {
          setBatchResult(current => current && current.map((row,index) => index === undo.rowIndex ? {...row,status:'undone'} : row));
          setLastUndo(nextBatchAdditionUndo(undo,result));
        }
        const message = undo.kind === 'batch-add'
          ? 'Last photo added from the batch was removed from this feed. Original photos are unchanged; any prepared local reference remains.'
          : 'Feed addition undone. Original photos are unchanged; any prepared local reference remains.';
        undoStatus(message,galleryRequested);
      } else if (undo.kind === 'remove') {
        const result = await request(path + '/members/restore', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({entries:undo.entries,expectedRevision:undo.revision,
            ...(undo.sourceExpected ? {sourceExpected:undo.sourceExpected} : {})})});
        if (result?.capability !== 'manual-feed-restore-v1' || result.id !== feed.id
          || result.restored !== undo.entries.length || result.total !== undo.total + undo.entries.length
          || typeof result.revision !== 'string' || !result.revision) throw new Error('Undo unconfirmed.');
        const galleryRequested = await refresh({shouldNotify:currentAction});
        undoStatus('Feed removal undone in its original order. Original photos are unchanged.',galleryRequested);
      } else {
        const result = await request(path + '/members/move', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({member:undo.member,position:undo.from,expectedRevision:undo.revision,
            ...(undo.sourceExpected ? {sourceExpected:undo.sourceExpected} : {})})});
        if (result?.capability !== 'manual-feed-move-v1' || result.id !== feed.id || result.from !== undo.position
          || result.position !== undo.from || result.total !== undo.total || typeof result.revision !== 'string' || !result.revision) {
          throw new Error('Undo unconfirmed.');
        }
        const galleryRequested = await refresh({shouldNotify:currentAction});
        undoStatus('Previous photo order restored. Original photos are unchanged.',galleryRequested);
      }
    } catch {
      if (undo.kind === 'batch-add' && removalAttempted && currentAction()) {
        setBatchResult(current => current && current.map((row,index) => index === undo.rowIndex ? {...row,status:'undo-unconfirmed'} : row));
      }
      setStatus(currentAction()
        ? `Undo not confirmed.${removalAttempted ? ' The photo may already have been removed.' : ''} Refresh the feed and review its name, order and members before trying again.`
        : removalAttempted ? 'An earlier Undo was not confirmed and may have succeeded. The saved-feed list may be out of date; refresh and review its members before trying again.'
          : 'Undo stopped before removing a photo. Review the saved feed before trying again.');
    } finally {
      if (controller && batchAbort.current === controller) batchAbort.current = null;
    }
  });
  const reviewMissing = () => perform(async () => {
    const actionEpoch = reviewEpoch.current, actionKey = currentKey.current, actionItems = items;
    const currentAction = () => mounted.current && activeRef.current && reviewEpoch.current === actionEpoch
      && currentKey.current === actionKey && latestItems.current === actionItems;
    setReplacementReview(null);
    try {
      const control = await readControl(), current = await checkReferences();
      if (!currentAction()) { setStatus('Missing-reference review changed. Review it again.'); return; }
      const missing = current.members.flatMap(({reference,status}, index) =>
        status === 'missing' ? [{reference, position:index + 1}] : []);
      if (!missing.length) { setStatus('No missing references are currently observed.'); return; }
      setMissingReview({revision:control.revision, count:current.count, missing, selected:[]});
    } catch { setStatus('Missing references could not be reviewed. Refresh and try again.'); }
  });
  const removeMissing = () => perform(async () => {
    const review = missingReview;
    if (!review || !activeRef.current) return;
    const actionEpoch = reviewEpoch.current, actionKey = currentKey.current, actionItems = items;
    const currentAction = () => mounted.current && activeRef.current && reviewEpoch.current === actionEpoch
      && currentKey.current === actionKey && latestItems.current === actionItems;
    const clearOwnReview = () => setMissingReview(current => current === review ? null : current);
    setReplacementReview(null); setLastUndo(null);
    try {
      const members = review.missing.filter(({reference}) => review.selected.includes(referenceKey(reference)))
        .map(({reference}) => reference);
      if (!members.length || members.length >= review.count || (members.some(member => member.source === 'local') && members.length !== 1)) return;
      const current = await checkReferences();
      if (!currentAction()) { clearOwnReview(); setStatus('Missing-reference review changed; no removal was sent.'); return; }
      const stillMissing = new Set(current.members.filter(({status}) => status === 'missing')
        .map(({reference}) => JSON.stringify(reference)));
      if (members.some(reference => !stillMissing.has(JSON.stringify(reference)))) {
        clearOwnReview(); setStatus('References changed or became unavailable. Review again.'); return;
      }
      const result = await request(path + '/members/remove', {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({members,expectedRevision:review.revision,missingOnly:true})});
      if (result?.capability !== 'manual-feed-remove-v1' || result.id !== feed.id || result.removed !== members.length
        || result.total !== review.count - members.length || typeof result.revision !== 'string' || !result.revision) {
        throw new Error('Removal unconfirmed.');
      }
      clearOwnReview();
      const galleryRequested = await refresh({shouldNotify:currentAction});
      const message = 'Removed ' + members.length + ' missing reference' + (members.length === 1 ? '' : 's')
        + ' from this feed. Original photos are unchanged.';
      setStatus(currentAction()
        ? message + (galleryRequested ? '' : ' Gallery may be out of date; refresh saved feeds when ready.')
        : 'An earlier missing-reference removal finished. Review the saved feed; Gallery may be out of date.');
    } catch {
      clearOwnReview();
      setStatus(currentAction()
        ? 'Removal not confirmed. Refresh the feed and review its references before trying again.'
        : 'An earlier missing-reference removal was not confirmed and may have succeeded. Refresh the saved feed and review its references before trying again.');
    }
  });
  const reviewReplacement = entry => perform(async () => {
    setReplacementReview(null);
    const local = entry.reference.source === 'local';
    if (!missingReview || items.length !== 1 || !(local ? localEligible : items[0].observedScopeId === 'google-cache') || !activeRef.current) return;
    const key = selectionKey(items), actionEpoch = reviewEpoch.current, selectionGeneration = selectionEpoch.current;
    const choiceState = local ? localChoiceRef.current : undefined;
    const {occurrence, needsChoice} = projectLocalRowChoice({choiceState,item:items[0],key,epoch:selectionGeneration});
    const selectionIsCurrent = () => activeRef.current && actionEpoch === reviewEpoch.current
      && !selectionReviewStale({key, selectionGeneration, localChoice:choiceState});
    const changeReason = () => localChoiceChanged({localChoice:choiceState}) ? 'Row choice changed.' : 'Selection changed.';
    if (needsChoice) {
      setStatus('Choose a current local row before replacing.'); return;
    }
    try {
      const control = await readControl(), current = await checkReferences();
      if (control.revision !== missingReview.revision || current.members[entry.position - 1]?.status !== 'missing'
        || referenceKey(current.members[entry.position - 1]?.reference ?? {}) !== referenceKey(entry.reference)) {
        throw new Error('Feed changed.');
      }
      if (!selectionIsCurrent()) {
        setStatus(changeReason() + ' Review the replacement again.'); return;
      }
      const prepared = local ? await prepareLocalSelection(items[0], false, undefined, occurrence) : null;
      const replacement = prepared ? prepared.reference : (await resolveSelection(items))[0];
      if (!selectionIsCurrent()) {
        setStatus(changeReason() + (local ? ' Review it again; a photo reference may already have been saved.'
          : ' Review the replacement again.')); return;
      }
      setReplacementReview({key,selectionGeneration,localChoice:choiceState,revision:control.revision,missing:entry.reference,position:entry.position,
        total:current.count,replacement,title:items[0].title,
        ...(occurrence ? {localRow:{pool:items[0].observedScopeId.slice(6),position:occurrence.index + 1}} : {}),
        ...(local ? {sourceExpected:prepared.sourceExpected} : {observation:{scope:items[0].observedScopeId,url:items[0].url}})});
    } catch (error) {
      setStatus(localReferenceFailure(error) ?? (local ? 'Replacement review not confirmed. A photo reference may already have been saved; refresh and review before trying again.'
        : 'Replacement review not confirmed. Refresh and review before trying again.'));
    }
  });
  const replaceMissing = () => perform(async () => {
    if (!replacementReview || !activeRef.current || selectionReviewStale(replacementReview)) {
      setReplacementReview(null); setStatus('Selection changed. Review the replacement again.'); return;
    }
    const review = replacementReview;
    // ponytail: a lost acknowledgement is uncertain; never replay this replacement.
    setReplacementReview(null); setMissingReview(null); setLastUndo(null);
    try {
      const result = await request(path + '/members/replace-missing', {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({missing:review.missing,replacement:review.replacement,expectedRevision:review.revision,
            ...(review.sourceExpected ? {sourceExpected:review.sourceExpected} : {observation:review.observation})})});
      if (result?.capability !== 'manual-feed-replace-v1' || result.id !== feed.id || result.position !== review.position
        || result.total !== review.total || typeof result.revision !== 'string' || !result.revision) throw new Error('Replacement unconfirmed.');
      void refresh();
      setStatus(`Replaced the missing reference at position ${result.position}. Original photos are unchanged.`);
    } catch {
      setStatus('Replacement not confirmed. It may have succeeded; refresh the feed and review its references before trying again.');
    }
  });
  // ponytail: both read-only checks share the existing bounded observation lifecycle.
  const observeReference = (read, publish, failure) => perform(async () => {
    const epoch = reviewEpoch.current, catalogAtStart = catalogRequest.current, controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    referenceAbort.current = controller; referenceGeneration.current = catalogAtStart;
    const current = () => activeRef.current && reviewEpoch.current === epoch && catalogRequest.current === catalogAtStart;
    try {
      const result = await read(controller.signal);
      if (current() && !controller.signal.aborted) publish(result);
    } catch { if (current()) setStatus(failure); }
    finally { clearTimeout(timer); if (referenceAbort.current === controller) referenceAbort.current = null; }
  });
  const inspect = () => observeReference(checkReferences, result => {
    // ponytail: retain only the information needed for this read-only, point-in-time explanation.
    setReferenceIssues(result.members.flatMap(({reference,status},index) => status === 'resolved' ? []
      : [{position:index + 1,source:reference.source,status}]));
    setShowCacheCheck(true);
    setStatus(formatReferenceSummary(result));
  }, 'Reference status unavailable. Check the source and try again.');
  const inspectCache = () => observeReference(async signal => {
    const result = await request(path + '/cache', {signal});
    const counts = [result?.nonempty,result?.missing,result?.unavailable];
    if (result?.capability !== 'manual-feed-cache-v1' || result.id !== feed.id
      || !Number.isSafeInteger(result.total) || result.total < 1 || result.total > 200
      || counts.some(count => !Number.isSafeInteger(count) || count < 0 || count > 200)
      || counts.reduce((sum,count)=>sum+count,0) !== result.total
      || !Number.isSafeInteger(result.localNotChecked) || result.localNotChecked < 0
      || result.localNotChecked > result.unavailable) throw new Error('Invalid cache result.');
    return result;
  }, result => setStatus(formatCacheSummary(result)),
  'Local cache status unavailable.');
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
  const choiceState = localChoiceRef.current.choice;
  const localChoice = choiceState?.kind === 'choose-local-row' ? choiceState : null;
  const choosingLocal = choiceState !== null;
  const chosenForAdd = localEligible && localChoice
    ? chosenLocalOccurrence(localChoice,items[0],selectionKey(items),selectionEpoch.current) : null;
  const addLabel = !localEligible ? 'Review adding selected'
    : localChoice ? 'Prepare chosen row and review addition' : 'Prepare local photo and review addition';
  return <li>
    <p>{feed.name} · {feed.memberCount} references · {feed.playbackEnabled ? 'playback enabled' : 'playback disabled'}</p>
    <button type="button" disabled={pending} aria-label={`${feed.playbackEnabled ? 'Disable' : 'Enable'} playback for ${feed.name}`}
      onClick={() => change(!feed.playbackEnabled)}>{feed.playbackEnabled ? 'Disable playback' : 'Enable playback'}</button>
    <button type="button" disabled={pending} aria-label={`Check references for ${feed.name}`} onClick={inspect}>Check references</button>
    {showCacheCheck && <button type="button" disabled={pending} aria-label={`Check local cache for ${feed.name}`} onClick={inspectCache}>Check local cache</button>}
    {referenceIssues?.length > 0 && <details>
      <summary>Unresolved reference positions</summary>
      <p>Positions are one-based saved-feed order from the last check; they and source status may change. Missing means the current source did not contain the reference, not that the original was deleted. Ambiguous means multiple source matches prevent safe identification. Source unavailable means Lumina could not safely inspect it, not that the provider is disconnected. Check references again or inspect the source; use Review missing references below for a missing item.</p>
      <ul aria-label="Unresolved reference positions">{referenceIssues.map(({position,source,status}) => <li key={position}>
        Position {position} · {source === 'google' ? 'Google' : 'Local'} · {status === 'unavailable' ? 'source unavailable' : status}
      </li>)}</ul>
    </details>}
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
        {(reference.source === 'local' ? validId(reference.id) : validMembers([reference],1)) && <button type="button"
          disabled={pending || items.length !== 1 || !(reference.source === 'local' ? localEligible : items[0]?.observedScopeId === 'google-cache')}
          aria-label={`Review replacement of missing reference ${position} in ${feed.name}`}
          onClick={() => reviewReplacement({reference,position})}>Review selected {reference.source === 'local' ? 'local' : 'Google'} replacement</button>}
      </li>)}</ul>
      <p>Choose one local photo or reselect one photo in the Google Photos retained cache to replace a missing reference from the same source. Manual-feed selections cannot be used as Google replacements; remove the existing selection, then select it again in the Google cache. Preparing a local photo may save a reference even if you leave. Replacement does not prove the photos are the same. If playing, playback may refresh.</p>
      {replacementReview && <div>
        <p>Replace missing position {replacementReview.position} with {replacementReview.localRow
          ? <>chosen local row {replacementReview.localRow.position} in {replacementReview.localRow.pool} (Gallery selection: {replacementReview.title})</>
          : replacementReview.title}? Other references and original photos remain unchanged. There is no Undo for this replacement.</p>
        {selectionReviewStale(replacementReview) && <p role="alert">{localChoiceChanged(replacementReview)
          ? 'Row choice changed. Review the replacement again.' : 'Selection changed. Review again.'}</p>}
        <button type="button" disabled={pending || selectionReviewStale(replacementReview)} onClick={replaceMissing}>Replace reviewed reference</button>
        <button type="button" disabled={pending} onClick={() => setReplacementReview(null)}>Cancel replacement</button>
      </div>}
      <p>{missingReview.selected.length} selected. Keep at least one reference in this feed. Remove local references one at a time. Original photos, ratings and comments stay unchanged. Removing missing references has no Undo.</p>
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
      </> : membershipReview.mode === 'add-batch'
        ? <p>{membershipReview.items.length} selected photos will be processed one at a time; existing members are skipped. Earlier additions and prepared local references can remain if a later step fails or you leave. If the feed is playing, playback may update after each addition. Closing Gallery loses this progress report; check the feed before retrying.</p>
      : membershipReview.mode === 'add'
        ? <p>{membershipReview.members.length} new · {membershipReview.other} already in this feed. Photo files are not checked. References with the same URL appear once in Gallery and playback.</p>
        : <p>{membershipReview.members.length} in this feed · {membershipReview.other} not in this feed.
          Removes only references from this feed; original photos, ratings and comments stay unchanged.</p>}
      {membershipReview.manualSources?.length > 0 && <ManualSourceReview sources={membershipReview.manualSources} checked={membershipReview.sourceConfirmed}
        onChange={sourceConfirmed=>setMembershipReview(current=>({...current,sourceConfirmed}))} />}
      {selectionReviewStale(membershipReview) && <p role="alert">{localChoiceChanged(membershipReview)
        ? 'Row choice changed; cancel and review again.' : 'Selection changed; cancel and review again.'}</p>}
      {membershipReview.mode === 'remove' && membershipReview.total === 0 && <p role="alert">Keep at least one photo in this feed.</p>}
      <button type="button" disabled={pending || !(membershipReview.mode === 'add-batch' ? batchEligible : addEligible)
        || selectionReviewStale(membershipReview)
        || (membershipReview.manualSources?.length > 0 && !membershipReview.sourceConfirmed)
        || (membershipReview.mode === 'add-batch' ? false : membershipReview.mode === 'move' ? !validMovePosition(membershipReview)
          : !membershipReview.members.length || membershipReview.total === 0)} onClick={changeMembership}>
        {membershipReview.mode === 'move' ? 'Save photo order' : ['add','add-batch'].includes(membershipReview.mode) ? 'Add reviewed photos' : 'Remove from this feed'}
      </button>
      <button type="button" disabled={pending} onClick={() => setMembershipReview(null)}>
        {membershipReview.mode === 'move' ? 'Cancel order' : ['add','add-batch'].includes(membershipReview.mode) ? 'Cancel add' : 'Cancel remove'}
      </button>
    </div> : <>
      <button type="button" disabled={pending || !(addEligible || batchEligible) || (localEligible && choosingLocal && !chosenForAdd)}
        onClick={() => reviewMembership('add')} aria-label={`Review adding selection to ${feed.name}`}>{addLabel}</button>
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
    {lastUndo && active && (lastUndo.kind !== 'batch-add' || (lastUndo.reviewKey === currentKey.current
      && lastUndo.selectionGeneration === selectionEpoch.current)) && <div>
      <button type="button" disabled={pending} onClick={undoLast}
        aria-label={`Undo last ${undoActionLabel(lastUndo)} in ${feed.name}`}>
        Undo last {undoActionLabel(lastUndo)}</button>
      <small>Available until you leave this review. Feed or source changes can prevent undo; playback may refresh.{lastUndo.kind === 'batch-add' && lastUndo.previous ? ' Earlier additions can be undone one at a time. For local photos, the source must still match its state when each was added; preparing later photos can prevent this.' : ''}</small>
    </div>}
    {status && <p role="status">{status}</p>}
    {batchResult && <section aria-label="Batch result report">
      <p>Observed results for this session; refresh the feed before retrying. Closing Gallery or reloading clears this report.</p>
      <ol className="local-batch-results" aria-label="Batch results">{batchResult.map((row,index) => <li key={index}>
        {index + 1}. {row.title} · {row.scope} — {({
          'not-attempted':'Not attempted', already:'Already in feed when reviewed', added:'Added', undone:'Removed by Undo',
          unconfirmed:'Unconfirmed · may have been added', 'undo-unconfirmed':'Undo unconfirmed · may have been removed',
          'preparation-unconfirmed':'Not added · photo reference may have been saved',
          'source-unconfirmed':'Not added · source could not be confirmed'
        })[row.status]}
      </li>)}</ol>
    </section>}
  </li>;
}

// ponytail: a closed/unavailable API adds no alternate selection or persistence store.
export default function ManualFeedCreator({ items, active = true, selectedCategories = [], onPlayManual, onStopManual, fallbackCategory, onCatalogRefresh }) {
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState(false);
  const [deletionNotices, setDeletionNotices] = useState({items:[], overflow:false});
  const [catalogRevision, setCatalogRevision] = useState(0);
  const catalogRequest = useRef(0), pendingDeletions = useRef(new Set()), savedFeedsSummary = useRef(null);
  const [name, setName] = useState('');
  const [state, setState] = useState({ kind: 'idle' });
  const [retryNotice, setRetryNotice] = useState('');
  const key = selectionKey(items), currentKey = useRef(key), busy = useRef(false), localPreparation = useRef(null);
  const activeRef = useRef(active), selectionEpoch = useRef(0), localChoiceRef = useRef({choice:null});
  if (currentKey.current !== key || activeRef.current !== active) selectionEpoch.current++;
  currentKey.current = key; activeRef.current = active;
  const chooser = ['checking-local-rows','choose-local-row'].includes(state.kind) ? state : null;
  if (localChoiceRef.current.choice !== chooser) localChoiceRef.current = {choice:chooser};
  useEffect(() => {
    localPreparation.current?.abort();
    setState(current => ['checking-local-rows','choose-local-row'].includes(current.kind)
      ? {kind:'error',message:'Selection changed. Review the local rows again.'} : current);
  }, [key,active]);
  const readCatalog = async signal => {
    const response = await fetch(endpoint, { cache: 'no-store', signal:boundedReadSignal(signal) });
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
    readCatalog(controller.signal).then(next => {
      setCatalog(next);
      if (!next) {
        try { if (sessionStorage.getItem(manualFeedRetryKey) !== null) setCatalogError(true); }
        catch { /* No accessible tab record to clear. */ }
      }
    }).catch(() => {
      if (!controller.signal.aborted) setCatalogError(true);
    });
    return () => { controller.abort(); localPreparation.current?.abort(); };
  }, []);
  const refresh = async (options = {}) => {
    const request = ++catalogRequest.current; setCatalogRevision(request);
    try {
      const next = await readCatalog();
      if (request !== catalogRequest.current) return false;
      if (!next) throw new Error('Manual feeds unavailable.');
      setCatalog(next); setCatalogError(false);
      if (typeof options?.shouldNotify === 'function' && !options.shouldNotify()) return false;
      return typeof onCatalogRefresh === 'function' && onCatalogRefresh() !== false;
    } catch { if (request === catalogRequest.current) setCatalogError(true); return false; }
    finally {
      // A check begun during this refresh must not outlive its catalogue observation.
      if (request === catalogRequest.current) setCatalogRevision(++catalogRequest.current);
    }
  };
  const clearSavedRetry = () => {
    try {
      sessionStorage.removeItem(manualFeedRetryKey);
      if (sessionStorage.getItem(manualFeedRetryKey) !== null) throw new Error();
      setRetryNotice('Saved retry cleared from this tab; an unconfirmed save may still have happened.');
    } catch { setRetryNotice('Could not confirm the saved tab retry was cleared; a copy may remain.'); }
  };
  if (!catalog) return catalogError ? <section className="gallery-manual-feed" aria-label="Create manual feed">
    <p role="alert">Manual feeds unavailable. Your selection is unchanged.</p>
    <button type="button" onClick={refresh}>Retry manual feeds</button>
    <button type="button" onClick={clearSavedRetry}>Clear saved create retry</button>
    {retryNotice && <p aria-live="polite">{retryNotice}</p>}
  </section> : null;

  const onObserved = (id, enabled) => setCatalog(current => current && ({ ...current,
    feeds: current.feeds.map(feed => feed.id === id ? { ...feed, playbackEnabled: enabled } : feed) }));

  const onRenamed = (id, name) => setCatalog(current => current && ({ ...current,
    feeds: current.feeds.map(feed => feed.id === id ? { ...feed, name } : feed) }));

  const beginDeletion = id => {
    if (pendingDeletions.current.has(id)) return false;
    pendingDeletions.current.add(id); return true;
  };
  const endDeletion = id => pendingDeletions.current.delete(id);
  const rememberDeletion = ({id,name}) => setDeletionNotices(current => {
    const others = current.items.filter(item => item.id !== id);
    return {items:[...others.slice(-199),{id,name}], overflow:current.overflow || others.length >= 200};
  });
  const dismissDeletion = id => setDeletionNotices(current => ({
    ...current, items:current.items.filter(item => item.id !== id)
  }));
  const focusSavedFeeds = event => {
    if (document.activeElement === event.currentTarget) savedFeedsSummary.current?.focus();
  };
  const onDeleted = id => {
    dismissDeletion(id);
    setCatalog(current => current && ({ ...current, feeds:current.feeds.filter(feed => feed.id !== id) }));
  };

  const googleEligible = items.length > 0 && items.length <= 200 && items.every(item => validSelectionScope(item.observedScopeId));
  const localEligible = items.length === 1 && isLocalScope(items[0].observedScopeId);
  const eligible = googleEligible || localEligible;
  const localCreateEligible = items.length > 0 && items.length <= 20 && items.every(item => isLocalScope(item.observedScopeId));
  const mixedCreateEligible = items.length <= 20 && items.some(item => isLocalScope(item.observedScopeId))
    && items.some(item => item.observedScopeId === 'google-cache')
    && items.every(item => isLocalScope(item.observedScopeId) || item.observedScopeId === 'google-cache');
  const preparesLocal = localCreateEligible || mixedCreateEligible;
  const createEligible = googleEligible || preparesLocal;
  const post = async (suffix, body) => {
    const signal = AbortSignal.timeout(15_000);
    const response = await fetch(endpoint + suffix, { method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if (signal.aborted) throw signal.reason;
      const error = new Error('Request could not be confirmed.');
      if (response.status === 409 && ['name-conflict','unresolved-members','feed-limit','preview-conflict'].includes(body?.code)) error.code = body.code;
      throw error;
    }
    const result = await response.json();
    if (signal.aborted) throw signal.reason;
    return result;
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
  const reviewLocalRows = async () => {
    if (busy.current || !activeRef.current || !localEligible) return;
    const reviewKey=key, epoch=selectionEpoch.current, item=items[0], controller=new AbortController();
    const current=()=>!controller.signal.aborted && activeRef.current && currentKey.current===reviewKey && selectionEpoch.current===epoch;
    localPreparation.current=controller; busy.current=true; setState({kind:'checking-local-rows'});
    try {
      const view=await request('/api/admin/photo-occurrence?url='+encodeURIComponent(item.url),{signal:controller.signal});
      const token=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
      if (view?.url!==item.url || view.editable!==true || !token(view.rawExpected)
        || !Number.isSafeInteger(view.count) || view.count<0 || !Array.isArray(view.occurrences)
        || view.occurrences.length!==Math.min(20,view.count)
        || !view.occurrences.every(row=>row && typeof row.pool==='string' && row.pool.length<=1024
          && Number.isSafeInteger(row.index) && row.index>=0 && ['scored','unrated','unknown'].includes(row.scoreState)
          && ['true','false','unknown'].includes(row.membership)
          && (row.scoreState==='scored' ? Number.isInteger(row.savedScore) && row.savedScore>=1 && row.savedScore<=10 : row.savedScore===null)
          && token(row.expected) && token(row.savedExpected))) throw new Error('Local rows unavailable.');
      if (current()) setState({kind:'choose-local-row',key:reviewKey,epoch,view,selected:''});
    } catch {
      if (current()) setState({kind:'error',message:'Local rows could not be reviewed safely. Refresh and try again.'});
    } finally {
      if (localPreparation.current===controller) localPreparation.current=null;
      busy.current=false;
    }
  };
  const prepare = async () => {
    const draft = state.kind === 'duplicate' ? state : null;
    const choice = state.kind === 'choose-local-row' ? state : null;
    if (busy.current || (!draft && !createEligible)) return;
    const chosenOccurrence = chosenLocalOccurrence(choice, items[0], key, selectionEpoch.current);
    if (choice && (!localEligible || !activeRef.current || !chosenOccurrence)) {
      setState({kind:'error',message:'Selection changed. Review the local rows again.'}); return;
    }
    const cleanName = name.normalize('NFKC').trim();
    if (!cleanName || cleanName.length > 80 || /[\p{Cc}]/u.test(cleanName) || !globalThis.crypto?.randomUUID) {
      const message = 'Enter a valid name of up to 80 characters in a secure browser.';
      setState(draft ? {...draft, message} : choice ? {...choice,message} : {kind:'error', message}); return;
    }
    if (draft && catalog.feeds.some(feed => feed.name.normalize('NFKC').trim().toLowerCase() === cleanName.toLowerCase())) {
      setState({...draft, message:'A saved feed already has that name. Choose another.'}); return;
    }
    busy.current = true; setState({kind:'preparing'});
    const preparedKey = draft ? null : key, preparedEpoch=selectionEpoch.current;
    const selectionCurrent = () => preparedKey === null || (activeRef.current && currentKey.current === preparedKey
      && selectionEpoch.current === preparedEpoch);
    try {
      // ponytail: bind an existing local feed selection to the same store revision as its preview.
      const scoped = !draft && items.length === 1 && isManualScope(items[0].observedScopeId)
        ? {control:await readFeedControl(items[0].observedScopeId.slice('manual:'.length)),
          selection:await resolveScopedSelection(items[0])} : null;
      // SQLite's control revision covers all saved feeds, including multi-scope selections.
      const firstManual=!draft && items.length>1 ? items.find(item=>isManualScope(item.observedScopeId)) : null;
      const multipleControl=firstManual ? await readFeedControl(firstManual.observedScopeId.slice('manual:'.length)) : null;
      let members, chosenSourceExpected;
      if (draft) members = draft.members;
      else if (preparesLocal) {
        const controller = new AbortController();
        localPreparation.current = controller;
        const deadline = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const googleItems = items.filter(item => item.observedScopeId === 'google-cache');
        const googleMembers = googleItems.length ? await resolveSelection(googleItems, deadline()) : [];
        const googleByUrl = new Map(googleItems.map((item,index) => [item.url, googleMembers[index]]));
        members = [];
        // ponytail: sequential preparation stops before assigning another reference to a stale selection.
        for (const item of items) {
          if (controller.signal.aborted || !selectionCurrent()) throw new Error('Selection changed.');
          if (item.observedScopeId === 'google-cache') {
            members.push(googleByUrl.get(item.url)); continue;
          }
          const prepared=await prepareLocalSelection(item, false, deadline(), chosenOccurrence);
          if (choice) chosenSourceExpected=prepared.sourceExpected;
          members.push(prepared.reference);
        }
        if (controller.signal.aborted || !selectionCurrent()) throw new Error('Selection changed.');
      } else members = scoped ? scoped.selection.members : await resolveSelection(items, firstManual ? undefined : AbortSignal.timeout(15_000));
      const multipleSources=firstManual ? multipleManualSources(items,members) : [];
      const payload = { requestId: globalThis.crypto.randomUUID(), name: cleanName, members };
      const preview = await post('/preview', payload);
      const revision = parseManualPreviewRevision(preview?.revision,payload.members);
      if (draft?.members.some(member => member.source === 'local') && revision
        && revision.control !== draft.sourceRevision) {
        const error = new Error('Feed list changed. Cancel this copy and duplicate the feed again.');
        error.code = 'source-changed';
        throw error;
      }
      if (preview?.capability !== 'manual-feeds-v1' || preview.name !== cleanName || preview.canCreate !== true
        || preview.reason !== null || !revision || !Array.isArray(preview.members) || preview.members.length !== payload.members.length
        || preview.members.some((row, index) => row.status !== 'resolved' || row.reference?.source !== payload.members[index].source
          || row.reference?.id !== payload.members[index].id)
        || (choice && revision.local !== chosenSourceExpected)
        || (multipleControl && revision.control !== multipleControl.revision)
        || (scoped && (revision.control !== scoped.control.revision || revision.local !== (scoped.selection.sourceExpected ?? null)))) {
        throw new Error('Selection unavailable.');
      }
      if (!selectionCurrent()) throw new Error('Selection changed.');
      setState({kind:'ready', payload:{...payload, expected:preview.revision}, key:preparedKey, epoch:preparedEpoch, draft,
        manualSources:scoped?.selection.manualSource ? [scoped.selection.manualSource] : multipleSources,sourceConfirmed:false});
    } catch (error) {
      const message = previewFailureMessage(error, selectionCurrent(), preparesLocal, Boolean(draft), mixedCreateEligible);
      setState(draft ? {...draft, message} : {kind:'error', message});
    } finally { localPreparation.current = null; busy.current = false; }
  };
  const saveRetryInTab = () => {
    if (state.kind !== 'uncertain') return;
    try {
      const encoded = encodeManualFeedRetry(state.payload), previous = sessionStorage.getItem(manualFeedRetryKey);
      if (previous !== null && previous !== encoded && !window.confirm('Replace the different saved create retry in this tab?')) {
        setRetryNotice('The existing saved retry was kept.'); return;
      }
      if (sessionStorage.getItem(manualFeedRetryKey) !== previous) throw new Error();
      sessionStorage.setItem(manualFeedRetryKey,encoded);
      if (sessionStorage.getItem(manualFeedRetryKey) !== encoded) throw new Error();
      setRetryNotice('Unconfirmed create retry saved in this tab.');
    } catch { setRetryNotice('Tab retry save not confirmed; a copy may exist. Keep this page open or check saved feeds.'); }
  };
  const openRetryFromTab = () => {
    if (busy.current || ['checking-local-rows','choose-local-row','preparing','ready','saving','uncertain','duplicate'].includes(state.kind)) return;
    try {
      const payload = decodeManualFeedRetry(sessionStorage.getItem(manualFeedRetryKey));
      setName(payload.name);
      setState({kind:'uncertain',payload,key:null,epoch:null,draft:null});
      setRetryNotice('Saved retry opened. No save was sent.');
    } catch { setRetryNotice('Saved create retry is unavailable or invalid. Check saved feeds before creating another.'); }
  };
  const save = async () => {
    if (busy.current || !['ready','uncertain'].includes(state.kind)) return;
    if (state.kind === 'ready' && state.key !== null && (!activeRef.current || currentKey.current !== state.key
      || selectionEpoch.current !== state.epoch)) {
      setState({kind:'error', message:'Selection changed. Review it and preview again.'}); return;
    }
    if (state.kind === 'ready' && state.manualSources?.length && !state.sourceConfirmed) return;
    const {payload, key:preparedKey, epoch, draft} = state;
    busy.current = true; setState({kind:'saving', payload, key:preparedKey, epoch, draft});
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
        if (state.kind === 'uncertain') setState({kind:'uncertain', payload, key:preparedKey, epoch, draft, stale:true});
        else {
          const message = 'The feed list or selected source changed. Preview again before saving.';
          setState(draft ? {...draft, message} : {kind:'error', message});
        }
      } else if (state.kind !== 'uncertain' && error?.code === 'feed-limit') {
        const message = 'The limit of 200 saved feeds has been reached.';
        setState(draft ? {...draft, message} : {kind:'error', message});
      } else if (state.kind !== 'uncertain' && ['name-conflict','unresolved-members'].includes(error?.code)) {
        const message = error.code === 'name-conflict' ? 'That name was taken. Choose another.' : 'Photo references changed. Check them and preview again.';
        setState(draft ? {...draft, message} : {kind:'error', message});
      } else setState({kind:'uncertain', payload, key:preparedKey, epoch, draft});
    } finally { busy.current = false; }
  };
  const locked = ['checking-local-rows','preparing','ready','saving','uncertain'].includes(state.kind);
  return <section className="gallery-manual-feed" aria-label="Create manual feed">
    <h4>Create a manual feed</h4>
    <p>Select Google-cache photos, up to 20 local photos, or up to 20 mixed local and Google-cache photos. Saving stores references, not photo files; new feeds start with playback disabled.</p>
    <p>Current Lumina versions keep existing local-pool and Google-cache entries from normal age and size cleanup while any saved manual feed references them, including disabled feeds. Existing local Google cache files are also kept.</p>
    <p>Protected entries may exceed the size target. After the last reference is removed, a later cleanup may remove them. Missing entries and scores are not recovered, and the Google feed can still hide a retained entry.</p>
    <p>Permanent photos are protected from normal age and size retention. Neither protection prevents explicit removal or unavailable sources. If references or the local source cannot be checked safely, a crawl may stop; review saved feeds before retrying. After a rollback, refresh this page: an older backend may use earlier cleanup rules even if this page remains open. Google cache cleanup does not delete the original Google photo.</p>
    {localEligible && <p>Adding a local photo may add a persistent reference even if you discard the preview. Removing or reordering a reference does not assign one or delete the photo.</p>}
    {preparesLocal && !localEligible && <p>Preparing photos may assign persistent references; some references may already have been saved even if you discard or retry. Photos are not deleted.</p>}
    {deletionNotices.items.map(({id,name}) => <div key={id}>
      <p role="status">Deletion of “{name}” was not confirmed. It may have completed; the current saved-feed list cannot prove what happened. Check saved feeds before trying again. This notice lasts only in the open Gallery.</p>
      <button type="button" aria-label={`Dismiss deletion notice for ${name}`} onClick={event => {focusSavedFeeds(event); dismissDeletion(id);}}>Dismiss</button>
    </div>)}
    {deletionNotices.overflow && <div>
      <p role="status">Other deletions were also not confirmed. Their names are not retained here; check saved feeds before trying again.</p>
      <button type="button" onClick={event => {focusSavedFeeds(event); setDeletionNotices(current => ({...current, overflow:false}));}}>Dismiss additional deletion reminder</button>
    </div>}
    <details><summary ref={savedFeedsSummary}>Saved manual feeds</summary>
      <button type="button" onClick={refresh}>Refresh saved feeds</button>
      {catalogError && <p role="alert">Feed list could not be refreshed; the previous list may be stale.</p>}
      {!catalog.complete && <p>Only the first 200 saved feeds are shown.</p>}
      {!catalog.feeds.length ? <p>No saved feeds in this list.</p> : <ul>
        {catalog.feeds.map(feed => <ManualFeedControl key={feed.id} feed={feed}
          selected={selectedCategories.includes(`manual:${feed.id}`)} onPlay={onPlayManual} onStop={onStopManual}
          fallbackCategory={selectedCategories.length <= 1 ? fallbackCategory : null} onObserved={onObserved} onRenamed={onRenamed} onDeleted={onDeleted} onDeletionUnconfirmed={rememberDeletion} beginDeletion={beginDeletion} endDeletion={endDeletion}
          onDuplicate={duplicate} duplicateLocked={locked || state.kind === 'duplicate'} refresh={refresh} catalogRequest={catalogRequest} catalogRevision={catalogRevision} items={items} eligible={googleEligible} addEligible={eligible} localEligible={localEligible} batchEligible={preparesLocal && !localEligible} active={active} currentKey={currentKey} selectionEpoch={selectionEpoch} localChoiceRef={localChoiceRef} />)}
      </ul>}
    </details>
    {!createEligible && state.kind !== 'duplicate' && <p>Select Google photos from the retained cache or a saved manual feed, up to 20 photos from local pools, or up to 20 mixed local and retained Google photos.</p>}
    <label>Feed name <input value={name} maxLength={80} disabled={locked} onChange={event => setName(event.target.value)} /></label>
    {state.kind === 'duplicate' && <>
      <p>Snapshot of {state.source}: {state.members.length} references in saved order. Later membership or order changes to the original feed will not update this copy. Photos and ratings remain shared; playback starts disabled.</p>
      {state.message && <p role="alert">{state.message}</p>}
      <button type="button" onClick={() => setState({kind:'idle'})}>Cancel duplicate</button>
    </>}
    {localEligible && !locked && !['duplicate','choose-local-row'].includes(state.kind) &&
      <button type="button" onClick={reviewLocalRows}>Review matching local rows</button>}
    {state.kind === 'checking-local-rows' && <p role="status">Checking local rows…</p>}
    {state.kind === 'choose-local-row' && localEligible && active && state.key===key && state.epoch===selectionEpoch.current && <>
      <p>Showing {state.view.occurrences.length} of {state.view.count} matching rows across all pools. Only the first 20 are available here; choose one from the selected pool. Row positions can change and are not photo identities.</p>
      <p>Same-URL comments remain shared. Preparing this choice can save a reference even if you cancel or the feed save is unconfirmed; an unreferenced photo is not protected from cleanup.</p>
      <label>Local row <select value={state.selected} onChange={event=>setState(current=>({...current,selected:event.target.value}))}>
        <option value="">Choose a row</option>
        {state.view.occurrences.map((row,index)=>row.pool===items[0].observedScopeId.slice(6) &&
          <option key={index} value={String(index)}>{row.pool} · row {row.index+1} · score {row.scoreState==='scored'?row.savedScore:row.scoreState} · membership {row.membership}</option>)}
      </select></label>
      {state.message && <p role="alert">{state.message}</p>}
      <p>To use this row in a saved feed, choose it and open Saved manual feeds, then review the addition or missing-reference replacement.</p>
      <button type="button" disabled={!active || state.key!==key || state.epoch!==selectionEpoch.current || state.selected===''} onClick={prepare}>Prepare chosen row and preview</button>
      <button type="button" onClick={()=>setState({kind:'idle'})}>Cancel row review</button>
    </>}
    {!locked && state.kind !== 'choose-local-row' && <button type="button" disabled={state.kind !== 'duplicate' && !createEligible} onClick={prepare}>{preparesLocal && state.kind !== 'duplicate' ? (localEligible ? 'Prepare local photo and preview' : 'Prepare local photos and preview') : 'Preview manual feed'}</button>}
    {state.kind === 'preparing' && <p role="status">Checking current selection…</p>}
    {state.kind === 'ready' && <>
      <p role="status">{state.payload.name}: {state.payload.members.length} {state.key === null ? 'references in snapshot' : 'selected'}. Image availability is not verified.</p>
      {state.payload.members.some(member=>member.source === 'google') && <p>Google references use the current cached source. Matching IDs or URLs do not prove the earlier photo or account.</p>}
      {state.manualSources?.length > 0 && <ManualSourceReview sources={state.manualSources} checked={state.sourceConfirmed}
        onChange={sourceConfirmed=>setState(current=>({...current,sourceConfirmed}))} />}
      {state.key !== null && (!active || key !== state.key || selectionEpoch.current !== state.epoch) && <p role="alert">Selection changed; preview again before saving.</p>}
      <button type="button" disabled={(state.manualSources?.length && !state.sourceConfirmed)
        || (state.key !== null && (!active || key !== state.key || selectionEpoch.current !== state.epoch))} onClick={save}>Save manual feed</button>
      <button type="button" onClick={() => setState({kind:'idle'})}>Discard preview</button>
    </>}
    {state.kind === 'saving' && <p role="status">Saving…</p>}
    {state.kind === 'uncertain' && <>
      <p role="alert">Save not confirmed. The feed may already exist; retrying this exact request can create it if the first attempt did not. Without the optional tab record below, closing Gallery or reloading loses this retry state. Check saved feeds before creating another.</p>
      {state.stale && <p role="alert">The preview is now stale. The earlier save may have succeeded and later been removed; the current feed list cannot prove what happened. A saved tab copy remains until cleared.</p>}
      <button type="button" onClick={save}>Retry exact save</button>
      {state.stale && <button type="button" onClick={() => setState(state.draft ? {...state.draft, message:'Previous save remains unconfirmed. Review and preview again only if you choose.'} : {kind:'error', message:'Previous save remains unconfirmed. Review and preview again only if you choose.'})}>Discard current retry and review again</button>}
    </>}
    <details><summary>Optional saved create retry</summary>
      <p>This tab record contains the feed name and photo reference identifiers, not image bytes. Same-origin scripts can read it. Lumina does not automatically clear it, but tab closure or browser behavior can remove it; browser restoration or a copied tab can retain a copy. Opening it never sends a save; retry only when you choose.</p>
      <button type="button" disabled={state.kind !== 'uncertain'} onClick={saveRetryInTab}>Save unconfirmed retry in this tab</button>
      <button type="button" disabled={locked || ['duplicate','choose-local-row'].includes(state.kind)} onClick={openRetryFromTab}>Open saved create retry</button>
      <button type="button" onClick={clearSavedRetry}>Clear saved create retry</button>
      {retryNotice && <p aria-live="polite">{retryNotice}</p>}
    </details>
    {state.kind === 'error' && <p role="alert">{state.message}</p>}
    {state.kind === 'saved' && <p role="status">{state.name} saved with playback {state.playbackEnabled ? 'enabled' : 'disabled'}.</p>}
  </section>;
}
