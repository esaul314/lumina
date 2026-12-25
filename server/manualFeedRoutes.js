// @ts-check
const express = require('express');
const { decodeCreate, decodeEditableMembers, decodeRestoreEntries, normalizeManualName, isManualFeedId } = require('./services/manualFeedStore.js');
const { validExclusionReasons } = require('./services/manualFeedService.js');
const { isRecord, isManualReference } = require('./domain/manualFeedIdentity.js');

const capability = 'manual-feeds-v1';
const failureStatus = { invalid: 400, 'not-found': 404, 'owner-unavailable': 503, 'unresolved-members': 409, 'name-conflict': 409, 'feed-limit': 409, 'request-conflict': 409, 'preview-conflict': 409, 'playback-conflict': 409, 'feed-in-use': 409, 'member-conflict': 409, 'member-limit': 409, 'empty-feed': 409, 'position-range': 409, 'position-unchanged': 409 };
// An unexpected async adapter may have already started a write: consume its
// rejection and return unconfirmed, never a false synchronous success.
const requireSynchronous = value => {
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw new Error('Manual feed service must be synchronous.');
  }
  return value;
};
const validName = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 80
  && !/[\p{Cc}]/u.test(value);
const validCount = value => Number.isSafeInteger(value) && value >= 1 && value <= 200;
/** Project only the reviewed reference/status fields, never arbitrary source rows. */
const projectMember = member => {
  if (!isRecord(member) || !isManualReference(member.reference)
    || typeof member.status !== 'string' || !['resolved', 'missing', 'ambiguous', 'unavailable'].includes(member.status)) throw new Error('Invalid manual feed result.');
  const reference = { source: member.reference.source, id: member.reference.id };
  if (member.status !== 'resolved') return { reference, status: member.status };
  const value = member.observation;
  if (!isRecord(value) || typeof value.position !== 'number' || !Number.isSafeInteger(value.position) || value.position < 0
    || (reference.source === 'local' && (typeof value.pool !== 'string' || !value.pool || value.pool.length > 1024))) {
    throw new Error('Invalid manual feed result.');
  }
  return { reference, status: member.status, observation: reference.source === 'local'
    ? { pool: value.pool, position: value.position } : { position: value.position } };
};
const projectMembers = value => {
  if (!Array.isArray(value) || !validCount(value.length)) throw new Error('Invalid manual feed result.');
  return value.map(projectMember);
};
const projectFeed = value => {
  if (!isRecord(value) || !isManualFeedId(value.id) || !validName(value.name)
    || typeof value.playbackEnabled !== 'boolean') throw new Error('Invalid manual feed result.');
  return { id: value.id, name: value.name, playbackEnabled: value.playbackEnabled };
};


/** Private admin routes. Caller must pass the existing origin/host boundary and
 * a real service; there is no unauthenticated or implicit storage fallback.
 * The app mounts this router only when the private manual-feed directory is configured.
 * @param {{service?: any, accessMiddleware: import('express').RequestHandler, onPlaybackChange?: (id:string) => unknown}} options */
const createManualFeedRouter = ({ service, accessMiddleware, onPlaybackChange }) => {
  if (typeof accessMiddleware !== 'function') throw new Error('Manual feed access boundary required.');
  const router = express.Router();
  router.use(accessMiddleware);
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const available = (method, res) => {
    if (typeof service?.[method] === 'function') return true;
    res.status(503).json({ code: 'unavailable', error: 'Manual feeds are unavailable.' });
    return false;
  };
  const fail = (res, error) => {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
    if (code === 'local-reference-restart-required') {
      res.setHeader('X-Lumina-Local-Reference', 'restart-required');
      return res.status(503).json({code,error:'A local photo reference may have been saved, but could not be confirmed. Local collection saves are paused. Preserve drafts, check storage, and restart Lumina before reviewing again.'});
    }
    if (typeof code === 'string' && Object.hasOwn(failureStatus, code)) {
      return res.status(failureStatus[code]).json({ code, error: code === 'feed-limit'
        ? 'Maximum of 200 saved manual feeds reached.' : code === 'feed-in-use'
          ? 'Stop using and disable this feed before deleting it.' : 'Manual feed selection or name requires review.' });
    }
    // A failed response may follow a committed write. Do not issue another.
    return res.status(503).json({ code: 'unconfirmed', error: 'The operation could not be confirmed. Retry the identical request only after review.' });
  };
  const validBody = (req, res, create = false) => {
    const {expected, ...request} = isRecord(req.body) ? req.body : {};
    const decoded = decodeCreate(create ? request : req.body);
    // ponytail: all source combinations use the same reviewed create owner.
    if (decoded && (!create || validPreviewRevision(expected))) return true;
    res.status(400).json({ code: 'invalid', error: 'Invalid manual feed request.' });
    return false;
  };
  const validRevision = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  const validPreviewRevision = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
  router.get('/', (_req, res) => {
    if (!available('list', res)) return;
    try {
      const result = requireSynchronous(service.list());
      if (!isRecord(result) || !Array.isArray(result.feeds) || result.feeds.length > 200 || typeof result.complete !== 'boolean') throw new Error('Invalid manual feed result.');
      const feeds = result.feeds.map(feed => {
        if (!isRecord(feed) || !validCount(feed.memberCount)) throw new Error('Invalid manual feed result.');
        return { ...projectFeed(feed), memberCount: feed.memberCount };
      });
      res.json({ capability, feeds, complete: result.complete });
    } catch (error) { fail(res, error); }
  });
  router.post('/prepare-local-selection', (req, res) => {
    if (!available('prepareLocalSelection', res)) return;
    const {scope,url,existingOnly,occurrence} = isRecord(req.body) ? req.body : {};
    if (typeof scope !== 'string' || !scope.startsWith('local:') || !scope.slice(6) || scope.length > 1030
      || typeof url !== 'string' || !url.trim() || url.length > 8192
      || (existingOnly !== undefined && existingOnly !== true)
      || (existingOnly === true && occurrence !== undefined)
      || (occurrence !== undefined && (!isRecord(occurrence)
        || Object.keys(occurrence).some(key => !['index','expected','savedExpected','rawExpected'].includes(key))
        || !Number.isSafeInteger(occurrence.index) || occurrence.index < 0
        || ![occurrence.expected,occurrence.savedExpected,occurrence.rawExpected]
          .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))))
      || Object.keys(req.body).some(key => !['scope','url','existingOnly','occurrence'].includes(key))) {
      return res.status(400).json({code:'invalid',error:'Invalid local selection.'});
    }
    try {
      const result = requireSynchronous(service.prepareLocalSelection({scope,url,...(existingOnly ? {existingOnly:true} : {}),
        ...(occurrence !== undefined ? {occurrence} : {})}));
      const reference = result?.reference;
      if (!isManualReference(reference) || reference.source !== 'local' || !isManualFeedId(reference.id)
        || typeof result.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(result.sourceExpected)) throw new Error('Invalid local reference.');
      res.json({capability:'local-selection-v1',reference:{source:'local',id:reference.id},sourceExpected:result.sourceExpected});
    } catch (error) { fail(res,error); }
  });
  router.post('/resolve-google-selection', (req, res) => {
    if (!available('resolveGoogleSelection', res)) return;
    try {
      const members = requireSynchronous(service.resolveGoogleSelection(req.body));
      if (!isRecord(req.body) || !Array.isArray(req.body.observations)
        || !Array.isArray(members) || !validCount(members.length) || members.length !== req.body.observations.length
        || members.some(member => !isManualReference(member) || member.source !== 'google')
        || new Set(members.map(member => member.id)).size !== members.length) throw new Error('Invalid manual feed result.');
      res.json({ capability: 'google-selection-v1', members: members.map(({ source, id }) => ({ source, id })) });
    } catch (error) { fail(res, error); }
  });
  router.post('/resolve-manual-selection', (req, res) => {
    if (!available('resolveManualSelection', res)) return;
    const {id,url,includeObservation} = isRecord(req.body) ? req.body : {};
    if (!isManualFeedId(id) || typeof url !== 'string' || !url.trim() || url.trim() !== url
      || url.length > 8192 || (includeObservation !== undefined && includeObservation !== true)
      || Object.keys(req.body).some(key => !['id','url','includeObservation'].includes(key))) {
      return res.status(400).json({code:'invalid',error:'Invalid manual selection.'});
    }
    try {
      const result = requireSynchronous(service.resolveManualSelection({id,url,...(includeObservation ? {includeObservation:true} : {})})), reference = result?.reference;
      const observation=result?.observation;
      if (!isManualReference(reference) || (reference.source === 'local'
        ? !isManualFeedId(reference.id) || typeof result.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(result.sourceExpected)
        : result.sourceExpected !== undefined)
        || (includeObservation && (!isRecord(observation) || !Number.isSafeInteger(observation.position) || observation.position < 0
          || (reference.source === 'local' && (typeof observation.pool !== 'string' || !observation.pool || observation.pool.length > 1024))))) {
        throw new Error('Invalid manual selection result.');
      }
      return res.json({capability:'manual-selection-v1',reference:{source:reference.source,id:reference.id},
        ...(reference.source === 'local' ? {sourceExpected:result.sourceExpected} : {}),
        ...(includeObservation ? {observation:reference.source === 'local'
          ? {pool:observation.pool,position:observation.position} : {position:observation.position}} : {})});
    } catch (error) { return fail(res,error); }
  });
  router.post('/preview', (req, res) => {
    if (!available('preview', res) || !validBody(req, res)) return;
    try {
      const result = requireSynchronous(service.preview(req.body)), decoded = decodeCreate(req.body);
      if (!isRecord(result) || !decoded || !validPreviewRevision(result.revision) || result.name !== decoded.name || typeof result.canCreate !== 'boolean'
        || !(result.reason === null || (typeof result.reason === 'string' && ['owner-unavailable', 'name-conflict', 'unresolved-members'].includes(result.reason)))
        || result.canCreate !== (result.reason === null)) throw new Error('Invalid manual feed result.');
      const members = projectMembers(result.members);
      if (members.length !== decoded.members.length || members.some((member, index) =>
        member.reference.source !== decoded.members[index].source || member.reference.id !== decoded.members[index].id)
        || (result.canCreate && members.some(member => member.status !== 'resolved'))) throw new Error('Invalid manual feed result.');
      res.json({ capability, name: result.name, canCreate: result.canCreate, reason: result.reason, members, revision: result.revision });
    } catch (error) { fail(res, error); }
  });
  router.post('/', (req, res) => {
    if (!available('create', res) || !validBody(req, res, true)) return;
    try {
      const decoded = decodeCreate({requestId:req.body.requestId, name:req.body.name, members:req.body.members});
      const result = requireSynchronous(service.create(req.body));
      const feed = projectFeed(result);
      if (!isRecord(result) || typeof result.reconciled !== 'boolean' || !decoded
        || (!result.reconciled && (feed.name !== decoded.name || feed.playbackEnabled))) {
        throw new Error('Invalid manual feed result.');
      }
      res.status(result.reconciled ? 200 : 201).json({ capability, ...feed, reconciled: result.reconciled });
    } catch (error) { fail(res, error); }
  });
  const projectControl = (value, id) => {
    if (!isRecord(value) || value.id !== id || typeof value.enabled !== 'boolean' || !validRevision(value.revision)) {
      throw new Error('Invalid manual feed control result.');
    }
    return { capability: 'manual-feed-playback-v1', id, enabled: value.enabled, revision: value.revision };
  };
  router.get('/:id/playback', (req, res) => {
    if (!available('readPlaybackControl', res)) return;
    if (!isManualFeedId(req.params.id)) return res.status(400).json({ code: 'invalid', error: 'Invalid manual feed ID.' });
    try {
      const result = requireSynchronous(service.readPlaybackControl(req.params.id));
      if (!result) return res.status(404).json({ code: 'not-found', error: 'Manual feed not found.' });
      return res.json(projectControl(result, req.params.id));
    } catch (error) { return fail(res, error); }
  });
  // One post-commit projection refresh, including uncertain commit outcomes.
  const mutateAndRefresh = async (res, id, operation) => {
    let refreshAttempted = false;
    try {
      const result = operation();
      if (typeof onPlaybackChange === 'function') {
        refreshAttempted = true;
        try { await onPlaybackChange(id); } catch { throw new Error('Manual feed refresh unconfirmed.'); }
      }
      return res.json(result);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
      if (!refreshAttempted && typeof onPlaybackChange === 'function'
        && !(typeof code === 'string' && Object.hasOwn(failureStatus, code))) {
        try { await onPlaybackChange(id); } catch { /* outcome remains unconfirmed */ }
      }
      return fail(res, error);
    }
  };
  router.patch('/:id/playback', async (req, res) => {
    if (!available('setPlaybackControl', res)) return;
    if (!isManualFeedId(req.params.id) || !isRecord(req.body) || typeof req.body.enabled !== 'boolean'
      || !validRevision(req.body.expectedRevision)
      || Object.keys(req.body).some(key => !['enabled', 'expectedRevision'].includes(key))) {
      return res.status(400).json({ code: 'invalid', error: 'Invalid manual feed control.' });
    }
    return mutateAndRefresh(res, req.params.id, () => {
      const result = projectControl(requireSynchronous(service.setPlaybackControl(
        req.params.id, req.body.enabled, req.body.expectedRevision
      )), req.params.id);
      if (result.enabled !== req.body.enabled) throw new Error('Invalid manual feed control result.');
      return result;
    });
  });
  router.post('/:id/members', async (req, res) => {
    if (!available('append', res)) return;
    const members = isRecord(req.body) ? decodeEditableMembers(req.body.members) : null;
    const local = members?.[0]?.source === 'local';
    if (!isManualFeedId(req.params.id) || !members || !validRevision(req.body.expectedRevision)
      || (local ? typeof req.body.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.sourceExpected) : req.body.sourceExpected !== undefined)
      || Object.keys(req.body).some(key => !['members', 'expectedRevision', 'sourceExpected'].includes(key))) {
      return res.status(400).json({ code:'invalid', error:'Invalid manual feed additions.' });
    }
    return mutateAndRefresh(res, req.params.id, () => {
      const result = requireSynchronous(service.append(req.params.id, members, req.body.expectedRevision, req.body.sourceExpected));
      if (!isRecord(result) || result.id !== req.params.id || result.added !== members.length
        || typeof result.total !== 'number' || !validCount(result.total) || result.total < result.added || !validRevision(result.revision)) {
        throw new Error('Invalid manual feed additions result.');
      }
      return {capability:'manual-feed-append-v1', id:result.id, added:result.added, total:result.total, revision:result.revision};
    });
  });
  router.post('/:id/members/restore', async (req, res) => {
    if (!available('restoreMembers', res)) return;
    const entries = isRecord(req.body) ? decodeRestoreEntries(req.body.entries) : null;
    const local = entries?.[0]?.member.source === 'local';
    if (!isManualFeedId(req.params.id) || !entries || !validRevision(req.body.expectedRevision)
      || (local ? typeof req.body.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.sourceExpected) : req.body.sourceExpected !== undefined)
      || Object.keys(req.body).some(key => !['entries','expectedRevision','sourceExpected'].includes(key))) {
      return res.status(400).json({code:'invalid',error:'Invalid manual feed restoration.'});
    }
    return mutateAndRefresh(res, req.params.id, () => {
      const result = requireSynchronous(service.restoreMembers(req.params.id,entries,req.body.expectedRevision,req.body.sourceExpected));
      if (!isRecord(result) || result.id !== req.params.id || result.restored !== entries.length
        || !validCount(result.total) || result.total < result.restored || !validRevision(result.revision)) {
        throw new Error('Invalid manual feed restoration result.');
      }
      return {capability:'manual-feed-restore-v1',id:result.id,restored:result.restored,total:result.total,revision:result.revision};
    });
  });
  router.post('/:id/members/remove', async (req, res) => {
    if (!available('removeMembers', res)) return;
    const members = isRecord(req.body) ? decodeEditableMembers(req.body.members) : null;
    const local = members?.[0]?.source === 'local', missingOnly = req.body?.missingOnly === true;
    if (!isManualFeedId(req.params.id) || !members || !validRevision(req.body.expectedRevision)
      || (req.body.missingOnly !== undefined && !missingOnly)
      || (local && !missingOnly ? typeof req.body.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.sourceExpected) : req.body.sourceExpected !== undefined)
      || Object.keys(req.body).some(key => !['members', 'expectedRevision', 'sourceExpected', 'missingOnly'].includes(key))) {
      return res.status(400).json({code:'invalid', error:'Invalid manual feed removals.'});
    }
    return mutateAndRefresh(res, req.params.id, () => {
      const result = requireSynchronous(service.removeMembers(req.params.id, members, req.body.expectedRevision, req.body.sourceExpected, missingOnly));
      if (!isRecord(result) || result.id !== req.params.id || result.removed !== members.length
        || typeof result.total !== 'number' || !validCount(result.total) || !validRevision(result.revision)) {
        throw new Error('Invalid manual feed removals result.');
      }
      return {capability:'manual-feed-remove-v1', id:result.id, removed:result.removed, total:result.total, revision:result.revision};
    });
  });
  router.post('/:id/members/replace-missing', async (req, res) => {
    if (!available('replaceMissing', res)) return;
    const oldMember = isRecord(req.body) ? decodeEditableMembers([req.body.missing]) : null;
    const newMember = isRecord(req.body) ? decodeEditableMembers([req.body.replacement]) : null;
    const local = oldMember?.[0]?.source === 'local';
    if (!isManualFeedId(req.params.id) || !oldMember || !newMember
      || oldMember[0].source !== newMember[0].source
      || oldMember[0].id === newMember[0].id || !validRevision(req.body.expectedRevision)
      || (local ? typeof req.body.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.sourceExpected)
        || req.body.observation !== undefined : req.body.sourceExpected !== undefined || !isRecord(req.body.observation)
          || req.body.observation.scope !== 'google-cache'
          || Object.keys(req.body.observation).some(key => !['scope','url'].includes(key)))
      || Object.keys(req.body).some(key => !['missing','replacement','expectedRevision','sourceExpected','observation'].includes(key))) {
      return res.status(400).json({code:'invalid',error:'Invalid manual feed replacement.'});
    }
    return mutateAndRefresh(res, req.params.id, () => {
      const result = requireSynchronous(service.replaceMissing(req.params.id,oldMember[0],newMember[0],
        req.body.expectedRevision,req.body.sourceExpected,req.body.observation));
      if (!isRecord(result) || result.id !== req.params.id || !validCount(result.total)
        || !Number.isSafeInteger(result.position) || result.position < 1 || result.position > result.total
        || !validRevision(result.revision)) throw new Error('Invalid manual feed replacement result.');
      return {capability:'manual-feed-replace-v1',id:result.id,position:result.position,total:result.total,revision:result.revision};
    });
  });
  router.post('/:id/members/move', async (req, res) => {
    if (!available('moveMember', res)) return;
    const members = isRecord(req.body) ? decodeEditableMembers([req.body.member]) : null;
    const local = members?.[0]?.source === 'local';
    if (!isManualFeedId(req.params.id) || !members || typeof req.body.position !== 'number' || !Number.isSafeInteger(req.body.position)
      || req.body.position < 1 || req.body.position > 200 || !validRevision(req.body.expectedRevision)
      || (local ? typeof req.body.sourceExpected !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.sourceExpected) : req.body.sourceExpected !== undefined)
      || Object.keys(req.body).some(key => !['member', 'position', 'expectedRevision', 'sourceExpected'].includes(key))) {
      return res.status(400).json({code:'invalid', error:'Invalid manual feed position.'});
    }
    return mutateAndRefresh(res, req.params.id, () => {
      const result = requireSynchronous(service.moveMember(req.params.id, members[0], req.body.position, req.body.expectedRevision, req.body.sourceExpected));
      if (!isRecord(result) || result.id !== req.params.id || typeof result.position !== 'number' || result.position !== req.body.position
        || typeof result.total !== 'number' || !validCount(result.total)
        || typeof result.from !== 'number' || !Number.isSafeInteger(result.from)
        || result.from < 1 || result.from > result.total || result.position > result.total
        || result.from === result.position || !validRevision(result.revision)) throw new Error('Invalid manual feed order result.');
      return {capability:'manual-feed-move-v1', id:result.id, from:result.from, position:result.position, total:result.total, revision:result.revision};
    });
  });
  router.patch('/:id', (req, res) => {
    if (!available('rename', res)) return;
    if (!isManualFeedId(req.params.id) || !isRecord(req.body) || !normalizeManualName(req.body.name)
      || !validRevision(req.body.expectedRevision)
      || Object.keys(req.body).some(key => !['name', 'expectedRevision'].includes(key))) {
      return res.status(400).json({ code: 'invalid', error: 'Invalid manual feed rename.' });
    }
    try {
      const result = requireSynchronous(service.rename(req.params.id, req.body.name, req.body.expectedRevision));
      if (!isRecord(result) || result.id !== req.params.id || result.name !== normalizeManualName(req.body.name)
        || !validRevision(result.revision)) throw new Error('Invalid manual feed rename result.');
      return res.json({ capability: 'manual-feed-rename-v1', id: result.id, name: result.name, revision: result.revision });
    } catch (error) { return fail(res, error); }
  });
  router.delete('/:id', (req, res) => {
    if (!available('deleteFeed', res)) return;
    if (!isManualFeedId(req.params.id) || !isRecord(req.body) || !validRevision(req.body.expectedRevision)
      || Object.keys(req.body).some(key => key !== 'expectedRevision')) {
      return res.status(400).json({code:'invalid', error:'Invalid manual feed deletion.'});
    }
    try {
      const result = requireSynchronous(service.deleteFeed(req.params.id, req.body.expectedRevision));
      if (!isRecord(result) || result.id !== req.params.id) throw new Error('Invalid manual feed deletion result.');
      return res.json({capability:'manual-feed-delete-v1', id:result.id});
    } catch (error) { return fail(res, error); }
  });
  router.get('/:id/cache', (req, res) => {
    if (!available('inspectCache', res)) return;
    if (!isManualFeedId(req.params.id)) return res.status(400).json({ code:'invalid', error:'Invalid manual feed identifier.' });
    try {
      const result = requireSynchronous(service.inspectCache(req.params.id));
      if (!result) return res.status(404).json({ code:'not-found', error:'Manual feed not found.' });
      if (!isRecord(result) || result.id !== req.params.id || !validCount(result.total) || result.total < 1
        || ![result.nonempty,result.missing,result.unavailable].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 200)
        || result.nonempty + result.missing + result.unavailable !== result.total
        || !Number.isSafeInteger(result.localNotChecked) || result.localNotChecked < 0
        || result.localNotChecked > result.unavailable) throw new Error('Invalid local cache observation.');
      return res.json({capability:'manual-feed-cache-v1',id:result.id,total:result.total,
        nonempty:result.nonempty,missing:result.missing,unavailable:result.unavailable,localNotChecked:result.localNotChecked});
    } catch (error) { return fail(res, error); }
  });
  router.get('/:id', (req, res) => {
    if (!available('read', res)) return;
    if (!isManualFeedId(req.params.id)) {
      return res.status(400).json({ code: 'invalid', error: 'Invalid manual feed identifier.' });
    }
    try {
      const result = requireSynchronous(service.read(req.params.id));
      if (!result) return res.status(404).json({ code: 'not-found', error: 'Manual feed not found.' });
      const feed = projectFeed(result);
      if (feed.id !== req.params.id) throw new Error('Invalid manual feed result.');
      const members = projectMembers(result.members);
      if (!(result.visibleCount === null && result.exclusionReasons === null
        || (Number.isSafeInteger(result.visibleCount) && result.visibleCount >= 0 && result.visibleCount <= members.length
          && members.every(member => member.status === 'resolved')
          && validExclusionReasons(result.exclusionReasons, members.length - result.visibleCount)))) {
        throw new Error('Invalid manual feed visibility.');
      }
      const scheduledCount = result.scheduledCount ?? null;
      if (!(scheduledCount === null || (Number.isSafeInteger(scheduledCount)
        && scheduledCount >= 0 && Number.isSafeInteger(result.visibleCount)
        && scheduledCount <= result.visibleCount))) throw new Error('Invalid schedule preview.');
      return res.json({ capability, ...feed, members, visibleCount: result.visibleCount,
        exclusionReasons: result.exclusionReasons, scheduledCount });
    } catch (error) { return fail(res, error); }
  });
  return router;
};

module.exports = { createManualFeedRouter };
