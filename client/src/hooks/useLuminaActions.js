import { useMemo } from 'react';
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
  selectCategories,
  setScreensaverActive,
  startRecrawlJob,
  startVisionAnalysisJob
} from '../api/luminaClient';
import {
  getConfirmedPhotoPatch,
  normalizeSnapshotResponse,
  patchPhotoInSnapshot
} from '../state/frameSelectors';
import {
  applyCategorySelection,
  applyFeedSourceConfigPatch,
  applyObservedFeedSource,
  applyPoolObservation,
  readPoolObservation,
  readFeedSourceReceipt,
  readFeedSourceSnapshot,
  serializeCategorySelection
} from '../state/feedMutations';
import {
  buildFieldPatch,
  buildWidgetVisibilityPatch
} from '../state/actionPlans';

export function useLuminaActions(socket, setState) {
  const refreshState = async () => {
    const snapshot = await getStateSnapshot();
    setState(normalizeSnapshotResponse(snapshot));
  };

  const applySnapshotPatch = (updater) => {
    setState((current) => (current ? updater(current) : current));
  };

  const applyPhotoPatch = (url, patch) => {
    setState((current) => patchPhotoInSnapshot(current, url, patch));
  };

  const applyStateResponse = (nextState) => {
    if (nextState) {
      setState(normalizeSnapshotResponse(nextState));
    }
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

  const applyStatePatch = (buildPatch) => (value) => {
    void runAction(async () => {
      const nextState = await patchState(buildPatch(value));
      applyStateResponse(nextState);
    });
  };

  const patchStateField = (field) => applyStatePatch(buildFieldPatch(field));

  const saveLayoutPreference = async (field, value, observedState) => {
    const nextState = await patchState({ [field]: value }, { signal: AbortSignal.timeout(15_000) });
    if (nextState?.[field] !== value) throw new Error('Display preference not confirmed');
    // ponytail: a later socket observation owns the view over this older receipt.
    setState(current => current === observedState ? normalizeSnapshotResponse(nextState) : current);
    return nextState;
  };

  return useMemo(() => ({
    setPhotoCrop: (url, cropPercent, cropPositionY) => {
      void runAction(async () => {
        await patchPhoto({ url, cropPercent, cropPositionY });
        applyPhotoPatch(url, {
          ...(cropPercent !== undefined ? { cropPercent } : {}),
          ...(cropPositionY !== undefined ? { cropPositionY } : {})
        });
      });
    },
    setPreventPairing: (url, preventPairing, options = {}) => {
      void runAction(async () => {
        await patchPhoto({ url, preventPairing, preserveActive: options.preserveActive });
        if (options.preserveActive && preventPairing) {
          await refreshState();
          return;
        }
        applyPhotoPatch(url, { preventPairing });
      });
    },
    setLoved: (url, loved) => {
      void runAction(async () => {
        const response = await patchPhoto({ url, loved });
        const confirmed = getConfirmedPhotoPatch(url, { loved }, response);
        applyPhotoPatch(confirmed.url, confirmed.patch);
      });
    },
    ratePhoto: (url, rating) => {
      void runAction(async () => {
        await patchPhoto({ url, rating });
        if (rating === 1) {
          await refreshState();
          return;
        }
        applyPhotoPatch(url, { rating });
      });
    },
    setActivePhoto: (photo) => {
      void runAction(async () => {
        await previewPhoto(photo);
        await refreshState();
      });
    },
    // Source cards await scoped runtime observations. The legacy action below stays unchanged.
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
    updateFeedConfig: (category, source, config) => {
      void runAction(async () => {
        applySnapshotPatch((current) => applyFeedSourceConfigPatch(current, category, source, config));
        await patchPoolFeedSource(category, source, config);
        await refreshState();
      }, refreshState);
    },
    changeInterval: patchStateField('slideshowInterval'),
    toggleWidget: (widgetName, visible) => applyStatePatch(
      buildWidgetVisibilityPatch(widgetName)
    )(visible),
    changeTheme: patchStateField('theme'),
    changeCategory: (categoriesStr) => {
      const categories = serializeCategorySelection(categoriesStr);
      if (!categories) {
        return;
      }

      void runAction(async () => {
        applySnapshotPatch((current) => applyCategorySelection(current, categories));
        const nextState = await selectCategories(categories, { socket });
        if (nextState) {
          applyStateResponse(nextState);
        }
      }, refreshState);
    },
    // Never replace unrelated/newer canonical state with a creation envelope.
    addCategory: async (category, keywords, expected) => {
      const response = await createPool({ name: category, keywords });
      const pool = readPoolObservation(response?.pool);
      if (pool.name !== category || JSON.stringify(pool.keywords) !== JSON.stringify(keywords)) throw new Error('Requested pool not confirmed');
      applySnapshotPatch(current => applyPoolObservation(current, expected, pool));
      return pool;
    },
    deleteCategory: (category) => {
      void runAction(async () => {
        await deletePool(category);
        await refreshState();
      });
    },
    updatePoolKeywords: (category, keywords) => {
      void runAction(async () => {
        await patchPool(category, { keywords });
        await refreshState();
      });
    },
    // Return the acknowledged policy, not a whole stale snapshot or swallowed error.
    updatePoolPolicy: async (category, policy) => {
      const response = await patchPool(category, { policy });
      const confirmed = response?.state?.poolPolicies?.[category];
      if (!confirmed) throw new Error('Policy acknowledgement unavailable.');
      return confirmed;
    },
    setScreensaverActive: (active) => {
      void runAction(async () => {
        const nextState = await setScreensaverActive(active);
        applyStateResponse(nextState);
      });
    },
    triggerNext: () => {
      void runAction(async () => {
        await nextPhoto();
        await refreshState();
      });
    },
    triggerPrev: () => {
      void runAction(async () => {
        await prevPhoto();
        await refreshState();
      });
    },
    markPhotoBroken: (url) => {
      void runAction(async () => {
        await patchPhoto({ url, isBroken: true });
        await refreshState();
      });
    },
    changeScaleMode: (value, observedState) => saveLayoutPreference('scaleMode', value, observedState),
    toggleSplitPortrait: (value, observedState) => saveLayoutPreference('splitPortrait', value, observedState),
    changeSplitCrop: (value, observedState) => saveLayoutPreference('splitCropPercent', value, observedState),
    toggleAlignTime: patchStateField('alignTimeOfDay'),
    changeNightPercentage: patchStateField('nightPercentage'),
    toggleAlignWeather: patchStateField('alignWeather'),
    updateVisionConfig: (config) => {
      patchStateField('visionConfig')(config);
    },
    toggleAutoLocation: patchStateField('autoLocation'),
    updateManualLocation: patchStateField('manualLocation'),
    updateExcludedKeywords: async (keywords) => {
      const nextState = await patchState({ excludedKeywords: keywords }, { signal: AbortSignal.timeout(15_000) });
      if (JSON.stringify(nextState?.excludedKeywords) !== JSON.stringify(keywords)) {
        throw new Error('Exclusions not confirmed');
      }
      applyStateResponse(nextState);
      return nextState;
    },
    triggerRecrawl: () => runAction(() => startRecrawlJob({}, { socket })),
    triggerVisionAnalysis: () => runAction(() => startVisionAnalysisJob({}, { socket })),
    saveUseapiToken: async (token) => {
      try {
        const nextState = await saveUseApiToken(token, { socket });
        if (nextState) {
          applyStateResponse(nextState);
        }
        return {
          success: true,
          fallback: nextState === null
        };
      } catch (error) {
        console.error('[LuminaActions] Action failed:', error);
        return {
          success: false,
          fallback: false
        };
      }
    },
    saveTumblrApiKey: async (token) => {
      try {
        const nextState = await saveTumblrApiKey(token, { socket });
        if (nextState) {
          applyStateResponse(nextState);
        }
        return {
          success: true,
          fallback: nextState === null
        };
      } catch (error) {
        console.error('[LuminaActions] Action failed:', error);
        return {
          success: false,
          fallback: false
        };
      }
    }
  }), [setState, socket]);
}
