// @ts-check

/** @typedef {Record<string, unknown>} StatePatch */
/** @typedef {{widgets: Record<string, boolean>}} WidgetVisibilityPatch */

/**
 * Build a durable state patch from a partially applied field policy.
 *
 * Keeping this projection pure gives the action hook a small, typed seam:
 * transport and React state effects remain outside the functional core.
 *
 * @param {string} field
 * @returns {(value: unknown) => StatePatch}
 */
const buildFieldPatch = (field) => (value) => ({
  [field]: value
});

/**
 * Build the nested widget patch used by the REST state command.
 *
 * @param {string} widgetName
 * @returns {(visible: boolean) => WidgetVisibilityPatch}
 */
const buildWidgetVisibilityPatch = (widgetName) => (visible) => ({
  widgets: { [widgetName]: visible }
});

// Keep a later receipt within the fields that request actually changed.
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @typedef {{id:number,patch:StatePatch,overlapped:boolean,superseded:boolean}} StatePatchObservation */
/** Compare the requested fields, not their values or whole snapshots.
 * @param {StatePatch} left @param {StatePatch} right */
const statePatchesOverlap = (left, right) => Object.keys(left).some(field => Object.hasOwn(right,field)
  && (field !== 'widgets' || !isRecord(left.widgets) || !isRecord(right.widgets)
    || Object.keys(/** @type {Record<string, unknown>} */ (left.widgets))
      .some(key => Object.hasOwn(/** @type {Record<string, unknown>} */ (right.widgets),key))));

/** @param {StatePatchObservation[]} pending @param {number} id @param {StatePatch} patch */
const beginStatePatchObservation = (pending,id,patch) => [
  ...pending.map(entry => statePatchesOverlap(entry.patch,patch) ? {...entry,overlapped:true} : entry),
  {id,patch,overlapped:pending.some(entry => statePatchesOverlap(entry.patch,patch)),superseded:false}
];

/** @param {StatePatchObservation[]} pending @param {number} id */
const hasNewerStatePatchObservation = (pending,id) => {
  const index=pending.findIndex(entry => entry.id===id);
  return index>=0 && pending.slice(index+1).some(entry => statePatchesOverlap(pending[index].patch,entry.patch));
};

/** Finishing later-started work makes earlier overlapping receipts uncertain.
 * @param {StatePatchObservation[]} pending @param {number} id */
const finishStatePatchObservation = (pending,id) => {
  const index=pending.findIndex(entry => entry.id===id);
  if (index<0) return pending;
  const patch=pending[index].patch;
  return pending.flatMap((entry,position) => position===index ? []
    : [position<index && statePatchesOverlap(entry.patch,patch) ? {...entry,superseded:true} : entry]);
};
// A receipt must contain the fields this request attempted to change.
/** @param {any} snapshot @param {StatePatch} patch */
const hasRequestedStateFields = (snapshot, patch) => isRecord(snapshot) && Object.entries(patch).every(([field,requested]) =>
  Object.hasOwn(snapshot,field) && (field !== 'widgets' || isRecord(requested) && isRecord(snapshot.widgets)
    && Object.keys(requested).every(key => Object.hasOwn(snapshot.widgets,key))));
const sameLocation = (left, right) => isRecord(left) && isRecord(right)
  && Object.keys(left).length === Object.keys(right).length
  && Object.entries(left).every(([key, value]) => Object.hasOwn(right, key) && Object.is(value, right[key]));
const reconcileWidgets = (view, confirmed, requested) => {
  if (!isRecord(view.widgets) || !isRecord(confirmed.widgets) || !isRecord(requested)) return view;
  const keys = Object.keys(requested).filter(key => Object.hasOwn(confirmed.widgets,key)
    && !Object.is(view.widgets[key],confirmed.widgets[key]));
  return keys.length ? {...view,widgets:{...view.widgets,
    ...Object.fromEntries(keys.map(key=>[key,confirmed.widgets[key]]))}} : view;
};

const reconcileFields = (current, confirmed, patch) => Object.entries(patch).reduce((view,[field,requested]) => {
  if (!Object.hasOwn(confirmed,field)) return view;
  if (field === 'widgets') return reconcileWidgets(view,confirmed,requested);
  const unchanged = Object.is(view[field],confirmed[field])
    || field === 'manualLocation' && sameLocation(view[field],confirmed[field]);
  return unchanged ? view : {...view,[field]:confirmed[field]};
},current);

/** @param {any} current @param {any} confirmed @param {StatePatch} patch */
const reconcileStatePatch = (current, confirmed, patch) => {
  if (!isRecord(current) || !isRecord(confirmed)) return current;
  return ['config','runtime'].reduce((view,key) => {
    if (!isRecord(view[key])) return view;
    const mirrored = Object.fromEntries(Object.entries(patch).filter(([field]) => Object.hasOwn(view[key],field)));
    const next = reconcileFields(view[key],confirmed,mirrored);
    return next === view[key] ? view : {...view,[key]:next};
  },reconcileFields(current,confirmed,patch));
};

export {
  beginStatePatchObservation,
  buildFieldPatch,
  buildWidgetVisibilityPatch,
  finishStatePatchObservation,
  hasNewerStatePatchObservation,
  statePatchesOverlap,
  hasRequestedStateFields,
  reconcileStatePatch
};
