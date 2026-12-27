// @ts-check
// @ts-expect-error Express declarations are not installed in the project.
const express = require('express');
const { types: { isPromise } } = require('node:util');
const { isRecord, isManualFeedId, isManualReference } = require('./domain/manualFeedIdentity.js');
const { readPhotoLink, readPhotoLinks, validPhotoLinkPreviews } = require('./domain/photoLinks.js');

/** @typedef {{body:unknown, params:Record<string,string>}} LinkRequest */
/** @typedef {{setHeader:(name:string,value:string)=>unknown, status:(code:number)=>LinkResponse, json:(value:unknown)=>unknown}} LinkResponse */
/** @typedef {(req:LinkRequest,res:LinkResponse,next:()=>void)=>unknown} LinkAccess */

/** @param {unknown} value @returns {value is string} */
const validToken = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
/** @param {unknown} value @returns {value is string|null} */
const validRevision = value => value === null || isManualFeedId(value);
/** @param {unknown} value @param {string[]} keys @returns {value is Record<string,unknown>} */
const exactKeys = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));
/** @param {unknown} local @param {unknown} google */
const validPair = (local, google) => isManualReference(local) && local.source === 'local' && isManualFeedId(local.id)
  && isManualReference(google) && google.source === 'google';
/** @param {unknown} value */
const validDescriptions = value => {
  const label = (/** @type {unknown} */ text) => typeof text === 'string' && text.length <= 400 && Boolean(text.trim());
  return exactKeys(value,['local','google']) && exactKeys(value.local,['title','pool'])
    && exactKeys(value.google,['title']) && label(value.local.title) && label(value.local.pool) && label(value.google.title);
};

/** @param {unknown} value */
const validSavedScore = value => exactKeys(value,['state','value']) && (value.state === 'scored'
  ? typeof value.value === 'number' && Number.isInteger(value.value) && value.value >= 1 && value.value <= 10
  : ['unrated','unknown'].includes(/** @type {string} */ (value.state)) && value.value === null);
/** @param {unknown} value */
const validSavedScores = value => exactKeys(value,['local','google']) && validSavedScore(value.local) && validSavedScore(value.google);

// A route must not mistake an async adapter for a completed write.
/** @template T @param {T} value @returns {T} */
const synchronous = value => {
  if (value && (typeof value === 'object' || typeof value === 'function')
    && (isPromise(value) || ('then' in value && typeof value.then === 'function'))) {
    // Consume already-running native promise rejections without invoking lazy thenables.
    if (isPromise(value)) Promise.prototype.then.call(value, () => {}, () => {});
    throw new Error('Photo link service must be synchronous.');
  }
  return value;
};
/** @param {ReturnType<typeof readPhotoLink>} link */
const projectLink = link => ({ id: link.id, local: link.local, google: link.google });

/** Private link endpoints use the existing same-origin access boundary.
 * @param {{service?:any, accessMiddleware:LinkAccess, isActive?:()=>boolean}} options */
function createPhotoLinkRouter({ service, accessMiddleware, isActive = () => true }) {
  if (typeof accessMiddleware !== 'function') throw new Error('Photo link access boundary required.');
  if (typeof isActive !== 'function') throw new Error('Photo link lifecycle check required.');
  const router = express.Router();
  const invalid = (/** @type {LinkResponse} */ res) => res.status(400).json({code:'invalid',error:'Invalid photo link request.'});
  const unavailable = (/** @type {LinkResponse} */ res) => res.status(503).json({code:'unconfirmed',error:'Photo links are unavailable or the change could not be confirmed. Review before retrying.'});
  router.use(accessMiddleware);
  router.use((/** @type {LinkRequest} */ _req, /** @type {LinkResponse} */ res, /** @type {()=>void} */ next) => {
    res.setHeader('Cache-Control', 'no-store');
    return isActive() === true ? next() : unavailable(res);
  });
  const available = (/** @type {string} */ method, /** @type {LinkResponse} */ res) => {
    if (typeof service?.[method] === 'function') return true;
    unavailable(res); return false;
  };

  router.get('/', (/** @type {LinkRequest} */ _req, /** @type {LinkResponse} */ res) => {
    if (!available('read', res)) return;
    try {
      const value = synchronous(service.read());
      if (value === undefined) throw new Error('Missing link document.');
      const document = readPhotoLinks(value);
      res.json({capability:'photo-links-v1',revision:document.revision,links:document.links.map(projectLink)});
    } catch { unavailable(res); }
  });

  router.post('/preview', (/** @type {LinkRequest} */ req, /** @type {LinkResponse} */ res) => {
    if (!available('preview', res)) return;
    if (!exactKeys(req.body, ['local','google']) || !validPair(req.body.local, req.body.google)) return invalid(res);
    try {
      const result = synchronous(service.preview(req.body.local, req.body.google));
      if (result?.status === 'unavailable') return res.status(409).json({code:'source-unavailable',error:'Source review is unavailable.'});
      const descriptions = result?.descriptions;
      if (result?.status !== 'ready' || !validRevision(result.revision)
        || ![result.localExpected,result.googleExpected,result.sourcePairFingerprint].every(validToken)
        || !validDescriptions(descriptions)) throw new Error('Invalid link preview.');
      return res.json({capability:'photo-link-preview-v1',status:'ready',revision:result.revision,
        localExpected:result.localExpected,googleExpected:result.googleExpected,sourcePairFingerprint:result.sourcePairFingerprint,descriptions});
    } catch { return unavailable(res); }
  });

  router.post('/', (/** @type {LinkRequest} */ req, /** @type {LinkResponse} */ res) => {
    if (!available('link', res)) return;
    if (!exactKeys(req.body, ['link','expected','localExpected','googleExpected']) || !validRevision(req.body.expected)
      || !validToken(req.body.localExpected) || !validToken(req.body.googleExpected)) return invalid(res);
    let link;
    try { link = readPhotoLink(req.body.link); } catch { return invalid(res); }
    try {
      const result = synchronous(service.link({...req.body,link}));
      if (['conflict','duplicate','full','source-changed'].includes(result?.status)) {
        return res.status(409).json({code:result.status,error:'Photo link requires a fresh review.'});
      }
      if (!['created','existing'].includes(result?.status)) throw new Error('Invalid link result.');
      const document = readPhotoLinks(result.document), saved = document.links.find(item => item.id === link.id);
      if (!document.revision || !saved || JSON.stringify(saved) !== JSON.stringify(link)) throw new Error('Invalid link result.');
      return res.status(result.status === 'created' ? 201 : 200).json({
        capability:'photo-link-save-v1',id:link.id,status:result.status,revision:document.revision
      });
    } catch { return unavailable(res); }
  });

  router.get('/:id/status', (/** @type {LinkRequest} */ req, /** @type {LinkResponse} */ res) => {
    if (!available('status', res)) return;
    if (!isManualFeedId(req.params.id)) return invalid(res);
    try {
      const result = synchronous(service.status(req.params.id));
      if (result?.status === 'missing') return res.status(404).json({code:'missing',error:'Photo link not found.'});
      if (!['observed','needs-review'].includes(result?.status)
        || (result.descriptions !== null && !validDescriptions(result.descriptions))
        || (result.status === 'observed' && !result.descriptions)) throw new Error('Invalid link status.');
      return res.json({capability:'photo-link-status-v1',id:req.params.id,status:result.status,descriptions:result.descriptions});
    } catch { return unavailable(res); }
  });

  // A separate user-invoked read; ordinary status never returns image addresses.
  router.post('/:id/review', (/** @type {LinkRequest} */ req, /** @type {LinkResponse} */ res) => {
    if (!available('reviewSaved', res)) return;
    if (!isManualFeedId(req.params.id) || !exactKeys(req.body,['expected']) || !isManualFeedId(req.body.expected)) return invalid(res);
    try {
      const result = synchronous(service.reviewSaved(req.params.id, req.body.expected));
      if (result?.status === 'missing') return res.status(404).json({code:'missing',error:'Photo link not found.'});
      if (['conflict','source-changed'].includes(result?.status)) {
        return res.status(409).json({code:result.status,error:'The link or source changed. Show saved links and review again.'});
      }
      if (result?.status !== 'ready' || !validDescriptions(result.descriptions) || !validPhotoLinkPreviews(result.previews)) {
        throw new Error('Invalid saved link review.');
      }
      return res.json({capability:'photo-link-saved-review-v1',id:req.params.id,status:'ready',
        descriptions:result.descriptions,previews:result.previews});
    } catch { return unavailable(res); }
  });

  // Scores are a separate, user-invoked read; they do not return preview addresses.
  router.post('/:id/compare-scores', (/** @type {LinkRequest} */ req, /** @type {LinkResponse} */ res) => {
    if (!available('reviewScores', res)) return;
    if (!isManualFeedId(req.params.id) || !exactKeys(req.body,['expected']) || !isManualFeedId(req.body.expected)) return invalid(res);
    try {
      const result = synchronous(service.reviewScores(req.params.id, req.body.expected));
      if (isActive() !== true) return unavailable(res);
      const status = result?.status;
      if (status === 'missing') return res.status(404).json({code:'missing',error:'Photo link not found.'});
      if (['conflict','source-changed'].includes(status)) {
        return res.status(409).json({code:status,error:'The link or source changed. Show saved links and review again.'});
      }
      if (status !== 'ready' || !validDescriptions(result.descriptions) || !validSavedScores(result.scores)) {
        throw new Error('Invalid saved score comparison.');
      }
      // Copy validated primitives so adapter serialization hooks cannot add fields.
      const descriptions={local:{title:result.descriptions.local.title,pool:result.descriptions.local.pool},
        google:{title:result.descriptions.google.title}};
      const scores={local:{state:result.scores.local.state,value:result.scores.local.value},
        google:{state:result.scores.google.state,value:result.scores.google.value}};
      if (!validDescriptions(descriptions) || !validSavedScores(scores) || isActive() !== true) return unavailable(res);
      return res.json({capability:'photo-link-scores-v1',id:req.params.id,status:'ready',descriptions,scores});
    } catch { return unavailable(res); }
  });

  router.delete('/:id', (/** @type {LinkRequest} */ req, /** @type {LinkResponse} */ res) => {
    if (!available('unlink', res)) return;
    if (!isManualFeedId(req.params.id) || !exactKeys(req.body,['expected']) || !validRevision(req.body.expected)) return invalid(res);
    try {
      const result = synchronous(service.unlink(req.params.id, req.body.expected));
      if (result?.status === 'conflict') return res.status(409).json({code:'conflict',error:'Photo link changed. Review it again.'});
      if (!['removed','missing'].includes(result?.status) || result.document === undefined) throw new Error('Invalid unlink result.');
      const document = readPhotoLinks(result.document);
      if (document.links.some(link => link.id === req.params.id) || (result.status === 'removed' && !document.revision)) throw new Error('Invalid unlink result.');
      return res.json({capability:'photo-link-remove-v1',id:req.params.id,status:result.status,revision:document.revision});
    } catch { return unavailable(res); }
  });

  return router;
}

module.exports = { createPhotoLinkRouter };
