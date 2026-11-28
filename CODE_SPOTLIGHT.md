# Lumina Code Spotlight

This is a small, recurring gallery of code that best expresses Lumina's
technical philosophy: functional boundaries, compositional design, operational
honesty, and a pleasing economy of means.

## Current favourite — 2026-11-28

### A chart that knows when not to draw

[`projectIndoorSparkline`](client/src/state/environmentHistory.js#L200) ·
source revision `3d64f13`

The chart is a projection of an environment response, the current weather
location, and an explicit clock. It decides what can be drawn, not when to poll
or how to lay out the card. Its early returns distinguish stale observations,
upstream errors, and incompatible history; a missing value or elapsed gap
breaks a line rather than inventing a measurement.

The rewarding part is the separation between the answer and its presentation:
each series supplies its own unit, scale and geometry, and the same model
produces an accessible summary. The drawing loop uses a small local accumulator
for contiguous segments. That is clearer here than forcing an immutable fold;
the function still does not mutate its inputs or perform I/O.

The [browser regression](test_slideshow.js#L2094) exercises refresh transitions,
including stale, missing and incompatible history, and measures the entire card
rather than just the chart. It does not establish physical-TV or native zoom
behavior. Next review: roughly one month from this edition.

## Honourable mention

[`server/utils/routeDecode.js:35`](server/utils/routeDecode.js:35)

`collectRouteDecodeResults(...)` is the more algebraic candidate: it has an
explicit empty-success identity, short-circuits on the first failure, and
composes with the local `mapRouteDecode` and `chainRouteDecode` helpers.

## Review log

### Previous favourite — 2026-08-16

#### Shared mutation boundary

[`server/domain/reducer.js:110`](server/domain/reducer.js:110)

```js
function buildMutationResult(nextState, {
  events = emitStateSync(),
  effects = [],
  persist = false,
  context = nextState
}) {
  const resolvedEffects = resolveMutationOutput(effects, context) || [];

  return createResult(
    nextState,
    resolveMutationOutput(events, context) || [],
    persist ? withPersist(resolvedEffects) : resolvedEffects
  );
}

const reduceClonedMutation = (state, apply, onChanged) => {
  const nextState = cloneState(state);

  return apply(nextState)
    ? onChanged(nextState)
    : unchangedResult(state);
};
```

This was the August spotlight because it gives several mutation families one
small, legible algebra:

- a reducer remains a `state -> result` transformation;
- an unchanged command preserves the original state identity;
- mutation is confined to a cloned working value;
- `onChanged` is a higher-order continuation for domain-specific follow-up;
- events, effects, and persistence are assembled declaratively afterward.

It is not dogmatically immutable inside the draft. That is part of its merit:
the boundary is referentially predictable while the implementation avoids
introducing a heavyweight state-management abstraction.
