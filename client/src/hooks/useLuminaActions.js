import { useMemo, useRef, useState } from 'react';
import { requestJson } from '../api/jsonClient';
import {
  createPool,
  deletePool,
  getStateSnapshot,
  nextPhoto,
  patchPool,
  patchPoolFeedSource,
  patchPhoto,
  patchState,
  previewPhoto,
  prevPhoto,
  saveTumblrApiKey,
  saveUseApiToken,
  selectCategoriesGuarded,
  setScreensaverActive,
  startRecrawlJob,
  startVisionAnalysisJob
} from '../api/luminaClient';
import {
  getConfirmedPhotoPatch,
  readCompleteSnapshot,
  patchPhotoInSnapshot
} from '../state/frameSelectors';
import {
  applyObservedFeedSource,
  applyPoolObservation,
  readPoolObservation,
  readFeedSourceReceipt,
  readFeedSourceSnapshot
} from '../state/feedMutations';
import { getSelectedCategories, normalizeCategorySelection } from '../state/categorySelection';
import {
  beginStatePatchObservation,
  buildFieldPatch,
  buildWidgetVisibilityPatch,
  finishStatePatchObservation,
  hasNewerStatePatchObservation,
  hasRequestedStateFields,
  reconcileStatePatch
} from '../state/actionPlans';

const describePhotoEdit = (title, detail) => `${title || 'Selected photo'}: ${detail}`;
const describeCrop = ({ cropPercent, cropPositionY, title }) =>
  describePhotoEdit(title, cropPercent !== undefined ? `zoom ${cropPercent}%` : `vertical position ${cropPositionY}%`);
const selectionPrecondition = expectedSelection => expectedSelection !== undefined ? { expectedSelection } : {};

export function useLuminaActions(setState, socket, markPhotoPending, observedSnapshot, applyOfflinePhotoSnapshot, applyConfirmedPhotoPatch) {
  const [photoEditFailures, setPhotoEditFailures] = useState([]);
  const [settingsSyncUncertain, setSettingsSyncUncertain] = useState(false);
  const [navigationUnconfirmed, setNavigationUnconfirmed] = useState(false);
  const nextPhotoEditId = useRef(0);
  const nextSettingsId = useRef(0), pendingSettings = useRef([]);
  const requestPhotoState = onPending => {
    const request = onPending?.();
    if (socket?.connected && (typeof onPending !== 'function' || request !== undefined)) socket.emit('request-state-sync', request);
  };
  const refreshPhotoState = async onPending => {
    // ponytail: connected photo actions use the ordered socket snapshot, not a stale GET.
    if (socket?.connected) return requestPhotoState(onPending);
    try {
      const signal = AbortSignal.timeout(15_000);
      const snapshot = await getStateSnapshot({ signal });
      if (signal.aborted) throw signal.reason;
      // If the socket reconnected during the read, its current snapshot wins.
      if (socket?.connected) return requestPhotoState(onPending);
      const confirmed = readCompleteSnapshot(snapshot);
      if (!confirmed) throw new Error('Photo snapshot unavailable.');
      if (applyOfflinePhotoSnapshot) applyOfflinePhotoSnapshot(observedSnapshot, confirmed);
      else setState(confirmed);
    } catch {
      // The photo action was acknowledged; retry the observation, not the write.
      requestPhotoState(onPending);
    }
  };
  const navigate = async advance => {
    try { await advance({ signal: AbortSignal.timeout(15_000) }); }
    catch (error) {
      setNavigationUnconfirmed(true);
      requestPhotoState(markPhotoPending);
      throw error;
    }
    await refreshPhotoState(markPhotoPending);
  };

  const applySnapshotPatch = (updater) => {
    setState((current) => (current ? updater(current) : current));
  };

  const applyPhotoPatch = async (url, patch) => {
    if (!socket?.connected) return refreshPhotoState(markPhotoPending);
    if (applyConfirmedPhotoPatch) return applyConfirmedPhotoPatch(observedSnapshot, url, patch);
    setState(current => current === observedSnapshot ? patchPhotoInSnapshot(current, url, patch) : current);
  };

  const runAction = async (action, fallback = null) => {
    try {
      return await action();
    } catch (error) {
      console.error('[LuminaActions] Action failed:', error);
      if (typeof fallback === 'function') {
        return fallback();
      }
      return null;
    }
  };

  const applyStatePatch = (buildPatch, submit = patchState) => (value) => {
    const patch = buildPatch(value), id = ++nextSettingsId.current;
    pendingSettings.current = beginStatePatchObservation(pendingSettings.current,id,patch);
    return runAction(async () => {
      let latestSync = null, observationExpired = false;
      const observeSync = snapshot => {
        if (snapshot && typeof snapshot === 'object' && typeof snapshot.allowOpenAiFallback === 'boolean') latestSync = snapshot;
      };
      let expiry;
      const stopObserving = () => { observationExpired = true; socket?.off('state-sync', observeSync); };
      try {
        expiry = AbortSignal.timeout(15_000);
        socket?.on('state-sync', observeSync);
        expiry.addEventListener('abort', stopObserving, { once: true });
        const nextState = await submit(patch, { signal: expiry });
        if (expiry.aborted) throw expiry.reason;
        const receipt = nextState?.state || nextState;
        const confirmed = readCompleteSnapshot(receipt);
        if (!confirmed || !hasRequestedStateFields(receipt,patch)) {
          throw new Error('Settings response unavailable.');
        }
        const observation = pendingSettings.current.find(entry => entry.id===id);
        const newerPending = hasNewerStatePatchObservation(pendingSettings.current,id);
        if (observation?.overlapped) setSettingsSyncUncertain(true);
        // ponytail: a later overlapping write makes this older receipt ambiguous.
        if (observation?.superseded || newerPending) {
          if (observation?.superseded && !newerPending && socket?.connected) socket.emit('request-state-sync');
          return;
        }
        // ponytail: resolve a disagreement with the existing same-socket read, never replay the write.
        if (observationExpired || latestSync && reconcileStatePatch(latestSync,confirmed,patch) !== latestSync) {
          // A requested snapshot may be lost; keep the uncertainty visible until dismissed.
          setSettingsSyncUncertain(true);
          if (socket?.connected) socket.emit('request-state-sync');
          return;
        }
        setState(current => current === observedSnapshot ? confirmed
          : reconcileStatePatch(current,confirmed,patch));
        if (observation?.overlapped && socket?.connected) socket.emit('request-state-sync');
        // ponytail: callers may keep a draft when an overlapping save is uncertain.
        return observation && !observation.overlapped ? confirmed : null;
      } catch (error) {
        const observation = pendingSettings.current.find(entry => entry.id===id);
        setSettingsSyncUncertain(true);
        if (observation?.overlapped && !hasNewerStatePatchObservation(pendingSettings.current,id) && socket?.connected) {
          socket.emit('request-state-sync');
        }
        throw error;
      } finally {
        pendingSettings.current = finishStatePatchObservation(pendingSettings.current,id);
        expiry?.removeEventListener('abort', stopObserving);
        socket?.off('state-sync', observeSync);
      }
    });
  };

  const patchStateField = (field) => applyStatePatch(buildFieldPatch(field));

  const saveLayoutPreference = async (field, value, observedState) => {
    const nextState = await patchState({ [field]: value }, { signal: AbortSignal.timeout(15_000) });
    const confirmed = readCompleteSnapshot(nextState);
    if (!confirmed || confirmed[field] !== value) throw new Error('Display preference not confirmed');
    // ponytail: a later socket observation owns the view over this older receipt.
    setState(current => current === observedState ? confirmed : current);
    return nextState;
  };

  // Apply only the confirmed flag; never replace an unrelated/newer snapshot.
  const applyCredentialFlag = (flag, observedState, configured) => {
    setState(current => current && current[flag] === observedState?.[flag]
      ? { ...current, [flag]: configured } : current);
  };

  // Keep failed intents for explicit retry or, after a stale selection, review.
  const runPhotoEdit = (label, action, existingId, description, guarded = false) => {
    const id = existingId ?? ++nextPhotoEditId.current;
    if (existingId !== undefined) setPhotoEditFailures(rows => rows.map(row => row.id === id ? { ...row, pending: true } : row));
    void (async () => {
      try {
        await action();
        setPhotoEditFailures(rows => rows.filter(row => row.id !== id));
      } catch (error) {
        setPhotoEditFailures(rows => {
          const selectionChanged = ['PHOTO_SELECTION_CHANGED', 'PHOTO_SELECTION_UNAVAILABLE'].includes(error?.payload?.code);
          const failure = { id, label, action, description, guarded, selectionChanged, pending: false };
          return rows.some(row => row.id === id) ? rows.map(row => row.id === id ? failure : row) : [...rows, failure];
        });
      }
    })();
  };

  return useMemo(() => ({
    settingsSyncUncertain,
    dismissSettingsSyncUncertain: () => setSettingsSyncUncertain(false),
    navigationUnconfirmed,
    dismissNavigationUnconfirmed: () => setNavigationUnconfirmed(false),
    photoEditFailures,
    retryPhotoEdit: ({ id, label, action, description, guarded }) => {
      if (guarded && photoEditFailures.some(failure => failure.selectionChanged)) return;
      runPhotoEdit(label, action, id, description, guarded);
    },
    dismissPhotoEdit: id => setPhotoEditFailures(rows => rows.filter(row => row.id !== id)),
    retainUnsentCrop: intent => {
      const id = ++nextPhotoEditId.current;
      setPhotoEditFailures(rows => [...rows, { id, label: 'Photo crop',
        description: describeCrop(intent), guarded: true, selectionChanged: true, pending: false }]);
    },
    setPhotoCrop: (url, cropPercent, cropPositionY, expectedSelection, title) => {
      const description = describeCrop({ cropPercent, cropPositionY, title });
      runPhotoEdit('Photo crop', async () => {
        await patchPhoto({ url, cropPercent, cropPositionY,
          ...selectionPrecondition(expectedSelection) }, { signal: AbortSignal.timeout(15_000) });
        await applyPhotoPatch(url, {
          ...(cropPercent !== undefined ? { cropPercent } : {}),
          ...(cropPositionY !== undefined ? { cropPositionY } : {})
        });
      }, undefined, description, expectedSelection !== undefined);
    },
    setPreventPairing: (url, preventPairing, options = {}) => {
      runPhotoEdit('Photo pairing', async () => {
        await patchPhoto({ url, preventPairing, preserveActive: options.preserveActive,
          ...selectionPrecondition(options.expectedSelection) }, { signal: AbortSignal.timeout(15_000) });
        if (options.preserveActive && preventPairing) {
          await refreshPhotoState(markPhotoPending);
          return;
        }
        await applyPhotoPatch(url, { preventPairing });
      }, undefined, describePhotoEdit(options.title, preventPairing ? 'disable pairing' : 'enable pairing'),
      options.expectedSelection !== undefined);
    },
    setLoved: (url, loved, options = {}) => {
      runPhotoEdit('Loved photo', async () => {
        const response = await patchPhoto({ url, loved, ...selectionPrecondition(options.expectedSelection) }, { signal: AbortSignal.timeout(15_000) });
        const confirmed = getConfirmedPhotoPatch(url, { loved }, response);
        await applyPhotoPatch(confirmed.url, confirmed.patch);
      }, undefined, describePhotoEdit(options.title, loved ? 'add to Permanent' : 'remove from Permanent'),
      options.expectedSelection !== undefined);
    },
    ratePhoto: (url, rating, options = {}) => {
      runPhotoEdit('Photo rating', async () => {
        await patchPhoto({ url, rating, ...selectionPrecondition(options.expectedSelection) }, { signal: AbortSignal.timeout(15_000) });
        if (rating === 1) {
          await refreshPhotoState(markPhotoPending);
          return;
        }
        await applyPhotoPatch(url, { rating });
      }, undefined, describePhotoEdit(options.title, rating === null ? 'clear rating' : `rating ${rating}`),
      options.expectedSelection !== undefined);
    },
    setActivePhoto: photo => runAction(async () => {
      const signal = AbortSignal.timeout(15_000);
      try {
        const receipt = await previewPhoto(photo, { signal });
        if (signal.aborted || receipt?.success !== true || receipt.activePhoto?.url !== photo.url) {
          throw new Error('Cast not confirmed.');
        }
      } catch (error) {
        // A failed receipt can follow a cast; observe state without replaying it.
        requestPhotoState(markPhotoPending);
        throw error;
      }
      await refreshPhotoState(markPhotoPending);
      return true;
    }),
    // Source cards await scoped runtime observations.
    updateFeedSource: async (category, source, patch, expected, accept) => {
      const observed = readFeedSourceReceipt(await patchPoolFeedSource(category, source, patch), category, source, patch);
      if (accept()) applySnapshotPatch(current => applyObservedFeedSource(current, category, source, expected, observed));
      return observed;
    },
    reloadFeedSource: async (category, source, expected, accept) => {
      const observed = readFeedSourceSnapshot(await getStateSnapshot(), category, source);
      if (accept()) applySnapshotPatch(current => applyObservedFeedSource(current, category, source, expected, observed));
      return observed;
    },
    changeInterval: patchStateField('slideshowInterval'),
    toggleWidget: (widgetName, visible) => applyStatePatch(
      buildWidgetVisibilityPatch(widgetName)
    )(visible),
    changeTheme: patchStateField('theme'),
    // Explicit REST-only selection: do not fall back to an unacknowledged socket.
    selectCategoriesConfirmed: async (categories, observedState, { signal } = {}) => {
      const expected = normalizeCategorySelection(categories);
      if (!expected.length) throw new Error('A category is required.');
      const response = await selectCategoriesGuarded(expected, getSelectedCategories(observedState), { signal });
      const snapshot = readCompleteSnapshot(response);
      if (!snapshot) throw new Error('Selection not confirmed.');
      const actual = getSelectedCategories(snapshot);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Selection not confirmed.');
      setState(current => current === observedState ? snapshot : current);
      return { hasPhotos: Array.isArray(snapshot?.photosList) && snapshot.photosList.length > 0 };
    },
    // Never replace unrelated/newer canonical state with a creation envelope.
    addCategory: async (category, keywords, expected) => {
      const response = await createPool({ name: category, keywords });
      const pool = readPoolObservation(response?.pool);
      if (pool.name !== category || JSON.stringify(pool.keywords) !== JSON.stringify(keywords)) throw new Error('Requested pool not confirmed');
      applySnapshotPatch(current => applyPoolObservation(current, expected, pool));
      return pool;
    },
    deleteCategory: async (category, observedState) => {
      const response = await deletePool(category, { signal: AbortSignal.timeout(15_000) });
      const confirmed = response?.success === true ? readCompleteSnapshot(response.state) : null;
      if (!confirmed) throw new Error('Deletion not confirmed');
      setState(current => current === observedState ? confirmed : current);
      return response;
    },
    // Return the acknowledged policy, not a whole stale snapshot or swallowed error.
    updatePoolPolicy: async (category, policy) => {
      const response = await patchPool(category, { policy });
      const confirmed = response?.state?.poolPolicies?.[category];
      if (!confirmed) throw new Error('Policy acknowledgement unavailable.');
      return confirmed;
    },
    setScreensaverActive: applyStatePatch(buildFieldPatch('screensaverActive'),
      (patch, options) => setScreensaverActive(patch.screensaverActive, options)),
    triggerNext: () => { void runAction(() => navigate(nextPhoto)); },
    triggerPrev: () => { void runAction(() => navigate(prevPhoto)); },
    changeScaleMode: (value, observedState) => saveLayoutPreference('scaleMode', value, observedState),
    toggleSplitPortrait: (value, observedState) => saveLayoutPreference('splitPortrait', value, observedState),
    changeSplitCrop: (value, observedState) => saveLayoutPreference('splitCropPercent', value, observedState),
    toggleAlignTime: patchStateField('alignTimeOfDay'),
    changeNightPercentage: patchStateField('nightPercentage'),
    toggleAlignWeather: patchStateField('alignWeather'),
    updateVisionConfig: async (config, observedState) => {
      const [field, value] = Object.entries(config)[0];
      if (typeof observedState?.visionModelRevision !== 'string' || !observedState.visionModelRevision) {
        throw new Error('Protected model updates are unavailable.');
      }
      let nextState;
      try {
        nextState = await requestJson('/api/vision/model', { method: 'PATCH',
          body: { field, value, expectedRevision: observedState.visionModelRevision }, signal: AbortSignal.timeout(15_000) });
      } catch (error) {
        const conflict = error.status === 409 ? readCompleteSnapshot(error.payload?.state) : null;
        if (conflict) setState(current => current === observedState ? conflict : current);
        throw error;
      }
      const confirmed = readCompleteSnapshot(nextState);
      if (!confirmed || typeof confirmed.visionModelRevision !== 'string' || !confirmed.visionModelRevision
        || confirmed.visionModelRevision === observedState.visionModelRevision) {
        throw new Error('Model save not confirmed.');
      }
      // A newer socket or client observation owns the display over this receipt.
      setState(current => current === observedState ? confirmed : current);
      return nextState;
    },
    toggleAutoLocation: patchStateField('autoLocation'),
    updateManualLocation: patchStateField('manualLocation'),
    updateExcludedKeywords: async (keywords) => {
      const nextState = await patchState({ excludedKeywords: keywords }, { signal: AbortSignal.timeout(15_000) });
      const confirmed = readCompleteSnapshot(nextState);
      if (!confirmed || JSON.stringify(confirmed.excludedKeywords) !== JSON.stringify(keywords)) {
        throw new Error('Exclusions not confirmed');
      }
      // ponytail: exclusions can change playback; observe it instead of applying an older whole receipt.
      if (socket?.connected) requestPhotoState(markPhotoPending);
      else {
        setState(current => current === observedSnapshot ? confirmed : current);
        setSettingsSyncUncertain(true);
      }
      return nextState;
    },
    triggerRecrawl: () => runAction(() => startRecrawlJob({})),
    triggerVisionAnalysis: () => runAction(() => startVisionAnalysisJob({})),
    saveUseapiToken: async (token, observedState) => {
      try {
        const receipt = await saveUseApiToken(token);
        applyCredentialFlag('hasUseApiToken', observedState, receipt.configured);
        return { success: true };
      } catch (error) {
        console.error('[LuminaActions] Action failed:', error);
        return { success: false };
      }
    },
    saveTumblrApiKey: async (token, observedState) => {
      try {
        const receipt = await saveTumblrApiKey(token);
        applyCredentialFlag('hasTumblrApiKey', observedState, receipt.configured);
        return { success: true };
      } catch (error) {
        console.error('[LuminaActions] Action failed:', error);
        return { success: false };
      }
    }
  }), [setState, socket, markPhotoPending, observedSnapshot, applyOfflinePhotoSnapshot, applyConfirmedPhotoPatch, photoEditFailures, settingsSyncUncertain, navigationUnconfirmed]);
}
