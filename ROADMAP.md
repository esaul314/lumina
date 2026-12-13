# Lumina Product Roadmap

## Public source checkpoint — 1.1.183

The public source manifest reports version 1.1.183. See the README for current
setup, security and manual-feed guidance. Earlier checkpoints below describe
historical source versions and may not reflect all later changes.

## Historical public source checkpoint — 1.1.123

At that checkpoint the public source manifest reported version 1.1.123. Earlier
release notes below are historical.

## Historical public release and direction — 1.1.112

The 1.1.112 source was released. The server binds
to loopback; remote administration requires a separately authenticated HTTPS
proxy. Google Photos Picker access depends on a valid user grant and provider
availability. Recovering missing cached images is not guaranteed.

Current work remains focused on coherent local control and measurable performance,
trustworthy image identity and Gallery curation, and durable manual feeds. Exemplary
functional and declarative implementation is a central objective: favor clear
pure transformations and composition while keeping side effects explicit.

### Single-user compatibility direction — released increment

Lumina currently has one user. Compatibility with old Lumina clients and
versions is not a goal; remove obsolete compatibility paths while preserving
current data, current features and required provider interoperability. Regularly
review and remove obsolete or redundant code as part of roadmap work, with
proportionate tests and review. Reload stale browser tabs after an update. The
released application removes six REST-to-legacy-socket mutation retries and their
client-only credential acknowledgements;
obsolete socket credential-write handlers are also removed; REST remains the
current credential path. Other compatibility code still needs review. The
current recrawl service and client use identified job-status events instead of a
duplicate unscoped completion; warning, count and failure status are retained.
The unused no-dispatch socket shell is also removed; socket setup requires the
shared dispatcher. Consent controls now require a current revisioned socket
snapshot; unrelated controls remain usable if the revision is unavailable.
Snapshot aliases and saved formats still require review. The wider compatibility audit is not complete.

Manual-feed controls use SQLite's connection-wide change count to detect changes
from another adapter on the same connection. Creating a new feed requires the
store revision observed at preview; an identical committed retry reconciles first,
while an exact stale request cannot recreate a deleted feed within the verified
owner lifecycle. An uncertain save remains uncertain after a stale response.
The revision is global, not a cryptographic binding to the reviewed definition;
it does not establish durable local identity or fence uncooperative writers.

### Snapshot-extension preservation — released increment

The collection snapshot writer now preserves unowned top-level JSON member source
ranges, including large numeric lexemes and duplicate names. Managed sections,
including private comments, retain their existing serialization behavior. This
does not preserve unknown fields inside managed sections or fence independent
writers. The pinned parser was installed through the native handoff; actual
rollback and off-host recovery have not been tested.

The same extension preservation now covers guarded URL-wide and occurrence
curation and private-comment saves. Snapshot replacements also refuse malformed
UTF-8. Legacy best-effort callers may swallow a failed save after memory changed;
this does not make managed sections lossless or coordinate independent writers.
The changes are released; rollback remains subject to a fresh data-compatibility assessment.

### Compact public snapshot — released increment

HTTP state responses and Socket.IO state sync omit the internal library projection,
which the current client does not consume. The active photo list, playback, frame,
configuration, server-internal collections and stored data remain. This reduces
redundant serialization and avoids sending internal collections to every client;
actual transfer and memory savings depend on the active library and transport.
The change is deployed in 1.1.112. A live HTTP observation measured about 12.35 MB before and 3.27 MB after; this is not a physical-device performance measurement.

### Sensor settings simplification — released increment

Sensor-settings updates require the current device catalogue and selected-device
field; old flat update requests are rejected before sensor or configuration
writes. Loading existing saved flat settings remains supported. Advanced JSON
staging rejects missing or invalid catalogue IDs, invalid active selections and
non-string known unit values rather than silently replacing the draft. It does not
validate every device field. These changes are deployed in 1.1.112. Values are type-checked, not restricted to
an enumerated set. Physical-device and production sensor updates are unverified.

### Manual-feed source boundary — 1.1.111

The opt-in pilot accepts Google-only preview and create requests at its HTTP
boundary. Local and mixed-source requests are rejected; existing saved feeds are
not deleted or hidden, but an exact retry of an older local or mixed create is no
longer accepted. Synthetic live checks verified rejection and unchanged feed
inventory; real provider and physical-client journeys remain unverified.

An internal, process-local keyed observation checks local source and ordered
membership between preview and a new create in synthetic tests; a previously
committed identical request can still reconcile. It is not exposed to enable
local feed creation and does not establish durable identity, saved/runtime
agreement, ABA detection, uncooperative-writer fencing or safe restore/rollback.

### Local-reference design prerequisite

A local manual-feed reference identifies a retained row occurrence, not a
URL or globally unique asset. The current pilot remains Google-only: Gallery
selection is URL-deduplicated, manual-scope labeling assumes Google, and
playback deduplicates URLs. Local assignment must be explicit, collision-
checked and separate from SQLite feed creation; an unused ID must not be
automatically removed. Existing local comments remain URL-keyed.

A synthetic file-backed fixture exercised two already-assigned references
through curation, comment and generic saves and SQLite close/reopen. A missing
reference did not reattach to a later same-URL row, while its URL-keyed comment
remained. The fixture does not test real assignment, HTTP/runtime publication,
provider behavior, a native process restart or independent writers. Local
playback and durable identity remain open; no milestone is accepted here.

An unwired local-reference assignment owner is now available for synthetic
qualification. It requires exact saved-byte and runtime observations, a proposed
UUID, caller-asserted complete reference inventory and source availability, and
cooperating writer custody. It rejects ambiguous JSON paths and inserts only the
new field. It can reconcile matching current state after an uncertain rename,
but cannot prove authorship or prevent ABA; a new process invalidates its tokens.
Its returned rows are internal data, not an API response. No local UI, feed
creation, playback or real-data migration is enabled by this prototype.

The synthetic local-assignment prototype now has an unwired, bounded current
reference-inventory operation under SQLite writer admission. It refuses orphaned,
malformed, invalid-UTF-8 or over-limit member records. A failure after its trusted
synchronous callback begins is unconfirmed because a separate JSON write may
already have happened; SQLite cannot roll that write back. The real application
must separately establish writer custody and source availability.

Current inventory is not ID retirement: deleting a feed also deletes its creation
receipt. The preview revision now refuses the characterized exact stale create
after deletion within the verified owner lifecycle. A separate synthetic test
shows that a local ID recycled between preview and first create can resolve to a
different row without changing the feed store. Local integration needs a qualified
identity, retirement, retry and restore policy. No local UI, playback, real-data
assignment or milestone acceptance is implied.

### Local curation in 1.1.105

The Gallery can review a batch rating or unrating for up to 20 selected local
images and then save them individually with existing conditional curation. It
skips unsupported owners and protected drafts, and reports conflicts, unknown
outcomes and unattempted items. Saves are not atomic and are not automatically
retried. Later releases added batch permanent-membership changes and an opt-in
same-tab recovery report for unfinished batches: after reload, the curator must
re-review current state and explicitly apply remaining changes. The report is not
a durable cross-tab retry record and closing the tab can lose it.

Saved occurrence positions and values remain aligned when runtime and saved
collections diverge. Conflict views remain read-only; this does not add external-
writer coordination or durable photo identity. Version 1.1.105 introduced this
behavior, which remains included in 1.1.111. A headless read-only Gallery review passed; rating
writes were verified in isolated fixtures, not on the live library. Physical
clients, an actual rollback and external provider behavior remain unverified.

### Opt-in manual-feed pilot

Version 1.1.104 lets a curator choose which missing Google references to remove,
including when all are missing, while keeping at least one reference. It does not
change source photos or metadata. The release also adds an explicit private-comment
search mode. Search terms are sent in same-origin request bodies rather than URLs;
comments are not included in results. Tailscale Serve's installed-version proxy
handler was inspected for body logging, but external proxy or instrumentation
logging is not exhaustively assessed. These features remain included in 1.1.111;
physical-client use, real-comment matching and provider health
remain unverified.

Version 1.1.103 makes confirmed feed rename and playback changes responsive
even if the follow-up catalogue refresh is delayed; a failed refresh still warns
that the list may be stale. It also offers an explicit review and removal of
missing Google references from saved feeds. Missing cache entries do not prove
photo deletion; ambiguous and unavailable sources are excluded, and at least one
reference must remain. Source observations and feed edits are not one atomic
transaction. These features remain included in 1.1.111; physical-client and
provider journeys remain unverified.

Version 1.1.102 allows Google-photo selections observed in a saved manual-feed
Gallery to use the existing feed creation and maintenance flows. The owner
rechecks current membership and Google identity; this is not a cross-feed atomic
transaction. Gallery refreshes its saved-feed scopes after catalogue changes,
and an initial catalogue failure offers a retry. These features remain included
in 1.1.110; physical-client and provider journeys remain unverified.

Version 1.1.101 adds a Gallery scope for saved manual feeds, including feeds
with playback disabled. Unavailable or ambiguous references make the scope
unavailable rather than silently showing a partial feed. Scope observations do
not establish photo-file or provider availability.

Version 1.1.100 includes an **opt-in, experimental** manual-feed pilot. It
stores references rather than copies of source photos and currently supports
Google Photos references known to Lumina. An owner deployment has passed
startup and empty-inventory checks; real-provider and physical-client journeys,
actual restore and rollback remain unverified. The advisory ownership lock
protects only cooperating writers. See the
[manual-feed pilot notes](docs/manual-feed-pilot.md) before using real data.

Version 1.1.98 adds compact per-image Gallery rating for supported local photos,
reusing the existing curation and conflict handling; provider-owned and mixed
images remain read-only. It also refuses an occupied server port instead of
starting another writer on a fallback port, and publishes an initial collection
only after binding. This is not a global lock against other processes.

Longer-term ideas include optional sharing and discovery of feeds, images,
ratings and comments across Lumina users.
Participation and visibility should be explicit and privacy-preserving, with
provider permissions respected; centralized, federated and DHT designs are open
questions. These ideas are integrated with the roadmap, not automatically the
next priority or promises of a particular delivery date.

### Later: sharing and visual polish

A discoverable feed such as “Night Mood” could be published with explicit
visibility and imported by another Lumina user. Sharing might also allow
eligible images rated 9 or 10, with optional comments, to be browsed within a
feed or across feeds; later community views could show popular feeds and
highly or poorly rated images. Preserve individual attribution and local
changes, and design identity, import/export, consent, revocation and moderation
before selecting a centralized, federated or peer-to-peer implementation.
Provider rights and the existing Google Photos publication exclusion remain
binding; this is a direction, not an available feature.

A later README visual pass should compare the current screenshots with earlier
visuals and consider more appealing representative content. Existing imagery
may be reused only after checking for unrelated private details. Neither this
polish nor the sharing vision automatically changes the current priorities.

### License decision

Choose an appropriate open-source license for Lumina: MIT and the GPL family
are candidates, with the GPL version and terms to be chosen if that route is
preferred. Before adopting one, confirm the authority to license contributions
and account for third-party components and assets; then add the chosen license
and update the README and relevant notices. A planned choice does not itself
grant reuse or redistribution rights. Sequence this work alongside the existing
roadmap rather than treating its addition as an automatic priority.

The detailed portfolio and checkpoints below were last synchronized with the
public 1.1.81 baseline; some statuses may have advanced since then. They remain
as historical context until the public detail is reconciled.

Last updated: 2026-12-03

## Milestone → epic → story portfolio

This is the organizing view of this **one living roadmap**. The linked sections
below are the detailed story contracts, history and evidence in this same file;
they are not a second backlog. Milestones group epics by an integrated outcome,
not an automatic execution sequence. A milestone may contain one epic when that
is coherent; prefer multiple related epics when they contribute to one outcome.
Existing phase dependencies, explicit priorities, deferrals, accepted/released
status and readiness gates remain authoritative. IDs here identify outcomes, not
new implementation commissions. At selection, refine stories, owner, readiness,
acceptance and dependencies in their existing detail; do not duplicate tracker state.
Cross-cutting privacy, accessibility, reliability and tests are acceptance gates,
not standalone services or automatically ready work. Accepted evidence below is
historical: this reorganization neither reopens it nor claims planned work is done.

### M1 — Coherent local control and maintainable boundaries (Phase 1)

**Outcome:** reliable local control and a demonstrably simpler, testable codebase.
- **Epic M1-E1 — Transport and domain contracts.** Stories: finish the remaining
  REST-first boundary and frontend transport work; reconcile socket/live-sync
  compatibility; complete only the outstanding Step 6 contract seams. Existing
  accepted steps and remaining readiness: [REST-first core](#rest-first-core),
  [shared domain flow](#shared-domain-flow) and the linked engineering checkpoint.
- **Epic M1-E2 — Architecture review.** Stories A1-S1–S4: map current reality,
  inspect invariants/seams, compare candidate improvements and no-change, and
  sequence only evidence-supported follow-ons. See [architecture review detail](#architecture-review--epic-m1-e2-detail).
- **Epic M1-E3 — Operationally honest performance.** Stories: establish real
  reference-TV CPU/RSS/GPU and image-swap budgets; gather ordinary-use memory
  pressure evidence; assess optional minimal display mode only with a measured
  presenter spike. See [resource budgets](#medium-priority),
  [resource follow-up](#resource-pressure-follow-up-2026-10-25) and
  [minimal display mode](#minimal-display-mode). Physical-TV verification remains open.


- **Epic M1-E4 - Readable functional code.** Stories R1-S1-S4: reassess the
  highlighted indoor-history projection, inventory evidence-backed readability
  hotspots, simplify selected seams without weakening behavior, and recalibrate
  the code spotlight. See [readability stories](#readable-functional-code---epic-m1-e4).

### M2 — Discover and curate the image library (Phase 1)

**Outcome:** find and inspect images across real, honestly described scopes.
- **Epic M2-E1 — Gallery contracts and identity (G0).** Stories G0.1–G0.3 cover
  actual owners/scopes, durable image identity and manual-feed semantics; identity
  and membership decisions remain prerequisites, not assumed solutions. See
  [G0](#g0--trustworthy-gallery-and-feed-contracts-p0-prerequisite) and
  [high-priority identity](#high-priority).
- **Epic M2-E2 — Gallery experience and findability (G1–G3).** Stories G1.1–G1.2,
  G2.1–G2.2 and G3.1–G3.2 cover image-first browse/inspect, real feed scopes and
  honest search/sort. Some slices are already released; retain their exact status
  and limits in [gallery epics](#gallery-experience--planned-epics-and-sequenced-user-stories).
- **Epic M2-E3 — Source investigation.** Story: evaluate Unsplash collection
  subscriptions, API/authorization/attribution and lifecycle before selecting a
  design; see [photo source investigation](#photo-source-investigation).
  G9 accessibility, privacy and reliability criteria apply throughout.

### M3 — Deliberate selection and safe curation (Phase 1)

**Outcome:** select images, create or maintain feeds, and edit without losing human work.
- **Epic M3-E1 — Selection and manual feeds (G4–G5).** Stories G4.1–G4.2 and
  G5.1–G5.3 cover selection scope, create/maintain and preview; depend on accepted
  identity, membership and durability decisions, not just read-only gallery work.
- **Epic M3-E2 — Editing and recovery (G6–G7).** Stories G6.1–G6.3 and
  G7.1–G7.2 cover comments, supported attributes, context-aware crops if justified,
  and safe bulk actions/undo; preserve already-released slices and their limitations.
- **Epic M3-E3 — Evidence-led extensions (G8).** Stories G8.1–G8.4 consider views,
  smart feeds, richer discovery and portability only when warranted. See the
  [gallery story contracts, sequencing and G9](#gallery-experience--planned-epics-and-sequenced-user-stories).

### M4 — Understandable and recoverable administration (Phase 1)

**Outcome:** operators can configure and recover real workflows without losing drafts.
- **Epic M4-E1 — Vision configuration and recovery.** Stories: diagnose actual
  provider/model failures, expose honest actionable status and configuration, and
  resolve relevant narrow-screen overflow; preserve credentials and consent.
  Prioritize [cross-client fallback consent](#cross-client-fallback-consent--m4-e1)
  before considering its safety outcome complete.
- **Epic M4-E2 — Image Feeds and Rating Deck usability.** Stories: review whole
  journeys across sizes, improve ergonomics incrementally and preserve drafts,
  selection and effects. Existing shipped improvements are partial, not completion
  of the broad request. See [product feedback](#product-feedback--vision-and-image-feeds-alex-2026-11-30).
- **Epic M4-E3 — Progressive admin disclosure.** Story: evaluate a simple admin
  mode, essential controls and defaults, discoverability and preference persistence,
  without overwriting hidden values; see [simple admin mode](#future-product-idea--simple-admin-mode-alex-2026-11-30).
- **Epic M4-E4 — Provider and job resilience.** Stories: assess remaining
  degraded provider paths and preserve cached data; distinguish job outcomes and
  recovery, preserving accepted/released work and provider limits. See
  [high-priority provider findings](#high-priority), [medium-priority findings](#medium-priority)
  and [local platform work](#local-platform-work).

### M5 — Trustworthy metadata and context (Phase 1 and sensor foundation)

**Outcome:** useful metadata and environmental context without invented certainty.
- **Epic M5-E1 — Human and advisory metadata.** Stories: preserve human ratings,
  private comments and exclusions; define remaining source/provenance and advisory
  AI metadata without silently overriding human choices. See [metadata foundation](#metadata-foundation)
  and [advisory AI](#advisory-ai-metadata); accepted portions stay accepted.
- **Epic M5-E2 — Sensor and weather context.** Stories: extend capability-aware
  device adapters and widget consumption; retain honest freshness/history and
  investigate deferred outdoor provenance or weather freshness only when selected.
  See [local sensor platform](#local-sensor-platform), [medium-priority findings](#medium-priority)
  and their existing acceptance and deferrals. Ecowitt/history and released UI
  slices are not new work.

### M6 — Typed transition and platform readiness (between Phases 1 and 2)

**Outcome:** justified type and runtime boundaries, without a premature rewrite.
- **Epic M6-E1 — Contracts and migration decisions.** Stories: use the existing
  Step 6 checkpoint to close actual contract gaps; verify native type stripping
  versus transpilation and current tooling/runtime compatibility.
- **Epic M6-E2 — Incremental typed surfaces.** Stories: qualify frontend,
  backend domain and service/test migration with existing behavior, compile and
  regression gates and measured TV budgets. See [TypeScript transition](#typescript-migration-transition-bridge)
  and [acceptance](#typescript-migration-transition-bridge-1). Node qualification
  is accepted; no new runtime switch is implied.

### M7 — Privacy-preserving sharing and local context (Phase 2)

**Outcome:** share eligible content safely and integrate local context on proven contracts.
- **Epic M7-E1 — Public sharing and privacy.** Stories: define and implement
  compatible import/export and sharing contracts; exclude Google Photos, secrets
  and private assets; use stable eligible identity. See [sharing](#public-sharing-service)
  and [privacy boundary](#privacy-boundary).
- **Epic M7-E2 — Review and sensor interoperability.** Stories: provide advisory
  publish review and public-safe metadata; extend normalized device data and
  capability-aware consumers. See [review workflows](#review-workflows) and
  [local sensor platform](#local-sensor-platform). Existing sensor deliveries remain done.

### M8 — Rich media and optional generation (Phase 3)

**Outcome:** a broader ambient media engine that retains source and user trust.
- **Epic M8-E1 — Rich playback.** Stories: model video as a first-class media type
  and qualify ambient playback with the existing state model.
- **Epic M8-E2 — Generative media and shared platform.** Stories: only after
  playback stability, evaluate on-demand generation, moderation/provenance and
  observable jobs; reuse existing platform boundaries where they fit. See
  [Phase 3](#phase-3) and its acceptance. This order does not commission execution.

**Continuing work, not a milestone queue:** monthly [Code Spotlight](#beautiful-code-spotlight--monthly-documentation-upkeep) and the
[continuous guardrails](#continuous-guardrails) retain their existing ownership.

## Current release — 1.1.81, slideshow broken-image snapshot guard

Confirmed broken-image reports now share the duplicate-refusing automatic
snapshot writer. The display still advances to a healthy image after a refused
or failed save, and mixed external metadata effects continue. A broken mark can
remain memory-only; an identical report does not retry. Other generic and
no-dispatch legacy writers remain unguarded. Registered-socket and actual-file
fixtures cover duplicates, failures, repeat reports and the prior adapter;
1.1.80 rollback fixtures passed offline, not as a live downgrade.

## Previous release — 1.1.80, slideshow metadata snapshot guard

Automatic slideshow metadata observations refuse collection snapshot saves that
would discard duplicate URL memberships. Refusal or a disk error is logged;
metadata can remain memory-only and an identical report does not retry the save.
Slideshow state broadcasts and external metadata effects still proceed. Other
generic and legacy writers remain unguarded; this is not durable identity or a
recovery mechanism. Registered socket/real-file tests include an old-adapter
negative, duplicate refusal, write failure and normal save. The 1.1.79 codec
passed offline rollback fixtures; live downgrade was not tested.

## Previous release — 1.1.79, gallery recorded-orientation filter

Release source `53318a0` adds a gallery filter for recorded portrait,
landscape and Unknown orientation. It uses only the selected observation's
recorded value; missing or invalid values stay Unknown, and dimensions and URLs
are not used to guess. Some square images are recorded as landscape. The
inspector shows the recorded value, not a fresh measurement.

Domain, actual-route and mounted keyboard/browser fixtures cover filtering
before paging, combined queries, selection, unknown and contradictory metadata,
reset, and an older-server response that cannot falsely claim filtering.
Offline previous-codec fixtures passed; live rollback, physical display and
assistive-technology behavior remain unverified. This is a G3.2 improvement,
not completion of the three commissioned milestones.

## Previous release — 1.1.78, gallery acquisition-date sorting

Release source `fa9ef29` adds oldest/newest sorting by recorded Lumina
acquisition time, and shows the known timestamp or Unknown in the inspector.
Undated or invalid values remain last in both directions; ties use the existing
exact-URL ordering. This is not the time a photo was taken, and no missing date
is inferred or backfilled. Existing scope, search, selection and pagination
remain in force; date search and private-comment search remain unsupported.

Real-route/domain and mounted keyboard/browser fixtures cover known and unknown
dates, ties, page boundaries, filters, retained selection and read-only behavior.
The previous codec passed offline rollback fixtures, not a live rollback; physical
display and assistive-technology behavior remain unverified. This is one G3.2
improvement, not completion of the three commissioned milestones.

## Previous release — 1.1.77, safe split-crop saves

Release source `e8bae91` changes split-crop movement to a local, transient
draft: Save applies it to the display. Remote and Dashboard share the existing
bounded, single-flight layout save, unconfirmed warning and explicit retry.
A failed save may already have changed memory; retry may replace a newer change.
The draft remains when the split control is hidden, but leaving its view discards
it. A newer draft is not cleared by an older acknowledgement.

Valid integer crop patches use the existing strict duplicate-refusing snapshot
writer and identical retry. Mounted real-route/file fixtures cover both views,
keyboard, duplicate refusal, bad acknowledgement, retry, overlapping requests
and delayed responses. Offline previous-codec rollback fixtures passed; a live
rollback, physical display and assistive technology were not exercised. Legacy
no-dispatch paths and unrelated generic saves remain outside this guard; no
global duplicate safety, identity decision or milestone acceptance is claimed.

## Previous release — 1.1.76, Dashboard layout-save parity

Release source `366d257` corrects the 1.1.75 Dashboard gap: its two layout
switches now use the same acknowledged HTTP save, unconfirmed warning and
explicit retry as the Remote panel instead of unacknowledged socket writes.
A shared single-flight control retains keyboard focus. An old HTTP receipt is
not applied over a newer observed client snapshot; this is not a global
revision, ABA guarantee or cross-client transaction.

Mounted tests cover actual write refusal, duplicate data, retry, disconnected
HTTP success without socket replay, rapid controls and delayed responses.
Offline previous-codec fixtures passed; live rollback and physical-display
behavior remain unverified. At 1.1.76, split-crop, other generic writers and
legacy no-dispatch paths were outside this correction; see 1.1.77 above. The three commissioned
milestones remain open.

## Previous release — 1.1.75, safer display-layout saves

Release source `655c96c` protects the supported Fit to Screen and Split
Portrait switch saves with the existing strict duplicate-refusing snapshot
writer. Failed saves can already have changed memory; the System panel shows
an unconfirmed outcome and offers an explicit retry, warning it may replace
a newer change. Requests have a bounded wait and are not replayed automatically.
The switches retain keyboard focus while a save is pending, and rapid same-turn
actions cannot start overlapping writes. The exclusion control receives the
same tested overlap protection and a keyboard-sized retry target.

Real HTTP/file, registered-socket and mounted-browser fixtures cover duplicate
data, write failures, identical retry, reconstruction, timeout, acknowledgement,
focus and overlap. At 1.1.75, legacy no-dispatch paths, generic saves and the
split-crop slider remained unguarded; crop is addressed in 1.1.77; this is not a global duplicate guarantee, rollback or
identity migration. Offline previous-codec fixtures passed; live rollback and
physical-display behavior remain unverified. The three milestones remain open.

## Previous release — 1.1.74, smaller Wallhaven gallery cards

Release source `0eb6eab` extends the gallery-only thumbnail projection to exact
Wallhaven jpg/png full-image paths with matching ID and shard. It retains the
original URL for the inspector, selection and storage; a failed thumbnail tries
the original once. Other URL formats, signatures and providers are untouched.
The [provider API](https://www.whvn.cc/help/api) supplies thumbnail URLs; the
path mapping is inferred from its examples and a bounded live sample, not a
guarantee that the provider will never change it.

One public image transferred 2,727,955 original bytes versus 32,549 for its
large thumbnail; this is one sample, not a universal result. Isolated browser
tests cover jpg fallback, png thumbnail, original inspector and retained
selection. Physical-display quality and live rollback remain unverified.
This partial increment does not complete G2.2 or any commissioned milestone.

## Previous release — 1.1.73, smaller Unsplash gallery cards

Release source `d6b0b34` uses a 512-pixel image for gallery cards only when an
Unsplash URL matches the crawler's exact known unsigned photo path and query.
If that variant fails, the card tries the original once; unrecognized and signed
URLs remain unchanged. Stored URLs, selection identity and the full-size
inspector are unchanged. No thumbnail cache or new backend was introduced.

For one public seed photo, the provider returned 643,989 bytes at the existing
width and 34,308 at the smaller width; this is a sample, not a general bandwidth
or visual-quality guarantee. Real-gallery fixtures cover fallback, signed
URLs, original inspector and selection, failure/recovery and no collection
writes. Physical-display quality, other sources and live rollback remain
unverified. This partial increment does not complete G2.2 or any milestone.

## Previous release — 1.1.72, safer global exclusions

Release source `fc42419` protects exclusion-containing HTTP settings saves with
the existing strict duplicate-refusing snapshot writer. A failure may already
have changed memory; the System panel retains the draft, reports an unconfirmed
save, and offers an explicit retry of the same list with a warning that it may
replace newer changes. Requests time out without automatic replay. Isolated real
HTTP/file and mounted-browser fixtures cover duplicate disk and memory, failed
writes, identical retry, reconstruction, bad acknowledgement and a stalled
request. Existing display-preference browser checks passed.

Legacy socket exclusion updates and other generic or no-dispatch collection
writers remain unguarded; this is not a global duplicate guarantee or identity
migration. Offline previous-codec rollback fixtures passed; a live rollback,
physical display and actual providers were not tested. The three commissioned
milestones remain open.

## Previous release — 1.1.71, faster gallery sorting

Release source `d7e3c80` normalizes each filtered gallery sort key once rather
than during every comparison. In a controlled 10,000-row synthetic test on
Playwright at a 40% CPU cap, median title-sort projection fell from 391 ms to
85 ms; author and score sorts also improved. The test is not a physical-TV
benchmark. Scoped search/filter/sort and curation browser journeys, actual HTTP
and domain tests, and 240 synthetic comparisons against the previous projection
preserved ordering, missing-last behavior and inputs. No index, persistent cache
or identity change was introduced.

This does not solve original-image thumbnail bandwidth or accept G2.2. Physical
display, provider behavior and live rollback remain unverified; other generic
and no-dispatch legacy collection writers remain unguarded. The three
commissioned milestones remain open.

## Previous release — 1.1.70, gallery image recovery

Release source `0464ccf` lets a failed gallery image load again when an
explicit collection refresh successfully returns a fresh observation, even if
its URL is unchanged. A failed refresh or unrelated selection does not retry
the stale image. Isolated mounted-browser tests cover failure, successful and
failed refresh, selection retention, and absence of collection/playback writes.
The change adds no timer, retry loop, server state or durable identity.

Actual provider availability, physical display and live rollback were not
tested. Other generic and no-dispatch legacy collection writers remain
unguarded; the three commissioned milestones remain open.

## Previous release — 1.1.69, Google image cache integrity

Release source `194401d` prevents newly fetched non-default-size or cropped
Google image responses from replacing the shared per-photo playback cache.
Only responses requested as the default 2560×1440 uncropped render are eligible
for that cache. Isolated real-route/service/file tests cover smaller, larger,
cropped, Picker-refresh and overlapping requests. Existing files are left
untouched and have unknown provenance; this does not repair a file previously
cached at the wrong size. A cache hit may still return the same full cached bytes
for a smaller request. Uncached variants are not stored and can require repeated
provider requests.

No actual Google provider, physical display or live rollback was exercised.
A downgrade to 1.1.68 or earlier restores the shared-cache overwrite risk.
Other generic and no-dispatch legacy collection writers remain unguarded; the
three commissioned milestones remain open.

## Previous release — 1.1.68, guarded feed-source saves

Release source `51e5c8a` extends duplicate refusal to source configuration
saves and each snapshot write in an HTTP pool-settings batch. An isolated
actual HTTP/dispatcher/file fixture confirms duplicate or failed writes return
an error without replacing the file; after fixture-only conflict repair, an
explicit identical save really persists. Earlier batch effects are not rolled
back, and failed writes may already have changed memory.

The source panel retains input after an unconfirmed save. Reload reads current
server settings and explicitly does not verify disk storage; an optional
**Save current settings** action can persist those values and warns it may
replace newer changes. It never retries automatically. Source-specific browser
failure, reload, retry, draft, keyboard and ordering checks passed against
isolated fixtures; this is not an external-provider check.

Other generic and no-dispatch legacy writers remain unguarded. This is not
global duplicate protection, recovery, identity migration or a cross-process
lock. Previous-codec rollback fixtures passed offline, not as a live downgrade.
Physical display, provider behavior and the milestones remain open.

## Previous release — 1.1.67, guarded keyword saves

Release source `1a18fae` applies the existing duplicate refusal to explicit
pool keyword saves and to each snapshot write in an HTTP batch containing a
keyword or policy change. Actual HTTP/dispatcher/file fixtures cover both
keyword routes, duplicate disk and proposed-memory data, repeated refusal,
identical retry after fixture-only resolution, and a duplicate introduced between
batch writes. Such batches remain sequential, not atomic: an earlier successful
write can remain after a later refusal. A failed save may have changed memory.
An explicit identical keyword submission requests a real save even if nothing
changed in memory; it does not manufacture a state-change event. Legacy socket
errors are logged, not acknowledged to the caller.

At 1.1.67 source-only, other generic and no-dispatch legacy saves remained unguarded.
This is not global duplicate protection, recovery, identity migration or a
cross-process lock. Previous-codec rollback fixtures passed offline, not as a
live downgrade. Physical display, provider behavior and the milestones remain open.

## Previous release — 1.1.66, strict display-save protection

Release source `cc87d60` extends existing exact-URL duplicate refusal to the
strict QR badge, blue-light and unrated-playback preference writer. Real
HTTP/dispatcher/file fixtures show that duplicate-containing disk or proposed
memory causes failure without overwriting the file; identical retry succeeds
after fixture-only conflict resolution. The mounted remote and Dashboard QR
controls now show an unconfirmed outcome and explicit retry, including timeout
and wrong-acknowledgement cases. A failed request can already have changed
memory; retry sends the same value and may replace newer changes. No automatic
retry or rollback is claimed.

At 1.1.66 keyword-only, generic and no-dispatch legacy saves remained unguarded. This was
not global duplicate protection, recovery, identity migration or a cross-process
lock. Six previous-codec rollback fixtures passed offline, not a live downgrade.
Physical display and provider behavior remain unverified; milestones remain open.

## Previous release — 1.1.65, guarded policy-containing pool batches

Release source `d94a199` applies the existing duplicate refusal to each
snapshot write in an HTTP pool batch containing a policy change, including
earlier keyword and later source-config commands. The request fails if a
duplicate is found; the error warns changes may already be in memory. The batch
is still sequential, not atomic: earlier successful writes and effects are not
rolled back. Actual route/dispatcher/file fixtures cover duplicate detection
before and between writes, honest partial effects, retry after fixture-only
resolution and clean mixed batches.

At 1.1.65 keyword-only, generic, legacy and display saves remained unguarded; this was not
global duplicate protection, recovery, identity migration or a cross-process
lock. Previous-codec rollback fixtures passed offline, not as a live downgrade.
Physical display, provider behavior and the commissioned milestones remain open.

## Previous release — 1.1.64, duplicate protection for policy-only saves

Release source `4cfdee1` also refuses a strict pool-policy snapshot when
repeated exact URLs are present on disk or in the proposed collection. The
policy editor retains its draft and shows an unconfirmed save; its generic
message does not identify duplicates. An actual HTTP/dispatcher/file fixture
shows repeated attempts fail without rewriting the file and an identical retry
persists after the fixture conflict is resolved.

At 1.1.64 this protected only the policy-only path: a combined keyword-and-
policy request could write first and discard duplicates. Release 1.1.65 guards
policy-containing HTTP batches as described above. At 1.1.64 keyword-only, generic, legacy
and display preference saves remained outside the guard. Memory may already have changed;
no automatic recovery, identity migration or cross-process lock is implied.
The actual previous codec passed six offline rollback fixtures, not a live
downgrade. Earlier full-suite runs hit a live-weather timeout; a later full run
passed. Physical display and provider behavior remain unverified.

## Previous release — 1.1.63, duplicate protection for strict job saves

Release source `b696571` refuses a recrawl, Vision or daily-feed snapshot if
the existing disk feeds or proposed in-memory collections contain repeated exact
URLs. The strict path reports that saving was prevented and memory may already
have changed; explicit job results surface the warning and daily callbacks log
the failure. Tests exercise the real composed writer, job lifecycles, unchanged
file bytes, no success broadcast and clean success. This is deliberately **not**
a global guard: generic/legacy, policy and display saves still use their existing
paths and may discard occurrences. The check is not an inter-process lock.
No identity migration, automatic retry or conflict resolution is implied.
Six old-codec rollback fixtures passed offline, not a live downgrade; older
writers remain unsafe for duplicate-containing files.

## Previous release — 1.1.62, no duplicate cleanup write during loading

Release source `6dbc2d5` removes the loader's automatic rewrite of an existing
duplicate-containing collections file. It retains the existing first-URL
in-memory view and logs that later saves may discard duplicate occurrences.
Actual-file fixtures preserve original bytes and inode, while runtime duplicates
remain collapsed. Scheduled feed or Vision work and ordinary saves can still
rewrite the file later; this is **not** a complete duplicate-loss guard or a
membership migration. The actual 1.1.61 loader was separately shown to remove
duplicates in an isolated downgrade fixture; protect and inspect latest data
before any downgrade. Six other old-codec fixtures passed offline, not live.
Physical TV and a live downgrade remain unverified.

## Previous release — 1.1.61, session-only consent without incidental saves

Release source `3532d39` stops an exact, changed fallback-consent-only patch
from rewriting the collection snapshot. Consent remains boot-scoped; restarting
defaults it off. Guarded HTTP, generic HTTP and dispatcher-backed legacy socket
fixtures show the consent action preserves an unrelated duplicate-containing
file byte-for-byte. Mixed settings still follow their previous persistence and
failure behavior; uninspectable or non-plain patches conservatively keep the
old path. The current no-dispatch legacy fallback has not been changed.
The actual 1.1.60 codec passed offline rollback fixtures, not a live downgrade.
This prevents one incidental write, not startup or ordinary-save duplicate loss,
a new membership model, or acceptance of a commissioned milestone.

## Previous release — 1.1.60, browse a named feed

Release source `c50f0c3` adds a read-only Browse action to scenic catalogue
cards. It opens the existing bounded local-pool Gallery scope, or the distinct
Google cache for Google Photos, without changing playback. Switching scopes
keeps temporary selection, filters and unsaved feed drafts; focused panel mode
exits so the Gallery can be shown. Missing and renamed scopes remain unavailable,
and an empty Google cache remains unknown. Browser fixtures cover keyboard
entry, narrow targets, draft/selection preservation, stale reads and no writes.
The actual 1.1.59 codec passed offline rollback fixtures, not a live downgrade.
This is a G2 slice, not stable image identity, a manual feed or milestone acceptance.
Physical TV, assistive technology and provider behavior remain unverified.

## Previous release — 1.1.59, recorded-source gallery search

Release source `5ec7a7d` lets the existing Gallery search match the selected
observation's recorded source as well as title, author and pool. Source may be
missing or unverified and is never inferred from the image URL. Private comments,
descriptions and URLs are not searched; the source field is not added to gallery
rows. Unit/HTTP and isolated 1,500-image browser fixtures passed; the actual
1.1.58 codec passed offline rollback fixtures, not a live downgrade. A live
read-only query and the promotion preservation checks passed. This is not provider
identity, full G3 acceptance or a duplicate-membership fix.

## Previous release — 1.1.58, bounded source-response recovery

Release source `4dd33ba` retains usable rows after malformed Unsplash
response rows, reports the partial result through existing job warnings, and
stops further Unsplash requests for that pass. It does not change normal query
limits, add a subscription or establish provider-policy permission. The actual
1.1.57 codec passed offline rollback fixtures, not a live downgrade. The frontend
assets are byte-identical to 1.1.57; physical display, assistive technology,
provider behavior and full milestone acceptance remain unverified.

## Previous release — 1.1.57, daily feed save honesty

Release source `1db0bfc` extends the strict collection save to the daily
changed-feed path, preserving the feed timestamp and logging an unconfirmed
save before refresh, broadcast or Vision follow-on. Memory may already have
changed; no rollback or automatic recovery is implied. The actual 1.1.56 codec
passed offline rollback fixtures, not a live downgrade. The guarded served
check delivered no application mutations. Physical display, assistive
technology, provider behavior and full milestone acceptance remain unverified.

## Previous release — 1.1.56, truthful job-save feedback

Release source `36068db` makes explicit recrawl and Vision jobs report unconfirmed
collection saves and presents Vision completion warnings. Changes may already
be in memory when a save fails; no rollback or automatic retry is implied. A no-update
pass does not save earlier in-memory changes. Actual 1.1.55 codec rollback fixtures
passed offline, not as a live downgrade. The guarded served check delivered no
application mutations; physical display, assistive technology, provider behavior,
and full milestone acceptance remain unverified.

## Previous release — 1.1.55, guarded remote consent and control resilience

Release source `037f01d` shares revision-guarded fallback consent with Remote
Settings, improves Dashboard feed/theme controls and handles blocked browser
storage in Image Feeds. A full isolated browser suite and pinned-Node tests
passed; guarded checks of the actual served bundle delivered no application
mutations. The previous 1.1.54 codec passed offline rollback fixtures, not a live
downgrade. Physical display, assistive technology, provider behavior and full
milestone acceptance remain unverified. Automatic display was active before the
restart and inactive afterward; it was not forcibly activated.

## Released — Dashboard feed and theme choices

Visual Feed and Mood Theme use named keyboard-operable buttons with pressed state,
preserving existing category selection, REST/404 fallback, and theme socket behavior.
Isolated keyboard and transport fixtures pass; physical display, assistive technology,
visible focus and real persistence remain unverified. This source is released
and pushed in 1.1.55.

## Previous release — 1.1.54, Dashboard slider accuracy and accessibility

Dashboard split and night-ratio sliders are named and keyboard operable; valid zero
no longer displays as 50. Existing events and ranges are unchanged. The guarded served
check delivered no application writes; the conditional night slider was not visible in
that live check. The previous 1.1.53 rollback was tested offline, not as a live downgrade.

## Previous release — 1.1.53, Dashboard display and alignment switches

Fit to Screen, Split Portrait Display, Align with Time of Day and Weather & News
Alignment are named native switches with keyboard operation and 44px targets.
Existing socket events, payloads and conditional panels remain unchanged. The
isolated fixture verifies interaction parity, not live server mutation; inherited
offline behavior and physical/assistive-technology use remain unverified. This
source is released and pushed as 1.1.53. A guarded served-bundle check delivered no application writes; the previous 1.1.52 rollback was tested offline, not live.

## Previous release — 1.1.52, guarded Dashboard Vision consent

The Dashboard describes potential photo sharing and uses a guarded consent
protocol that rejects stale updated-client intents. Unknown outcomes remain
explicit and support a deliberate revoke; old unconditional clients retain
their existing ordering limitation. The isolated slideshow test entrypoint no
longer builds into the live asset directory. Guarded served UI checks delivered
no application writes; the promotion preserved photos, comments and history.
The 1.1.51 rollback was exercised offline, not live. Provider health, physical
display and assistive-technology behavior remain unverified.

## Previous release — 1.1.51, transparent Vision fallback

Vision settings disclose photo sharing and identify OpenAI as the default
fallback before consent. The prior duplicate-parameter naming change shipped
with this release. The guarded served UI check delivered no application writes;
physical and assistive-technology use remain unverified.

## Included in 1.1.51 — disambiguate duplicate source parameters

When two source parameters have the same displayed label, their Remove controls
include list positions in their accessible names. Keyboard fixture tests verify
that the chosen occurrence is removed even when differently shaped parameters
look identical. Unique labels keep their shorter names. This change shipped in 1.1.51 and is included in 1.1.52; physical assistive technology is unverified.

## Earlier release — 1.1.50, clearer source editor controls

Scenic Feed Source Manager edit, input, add and remove controls now identify
which source they affect to assistive technology, while disclosure names retain
their visible text for speech input. Existing request, draft and focus behavior
is unchanged. Same-source identical parameters can still have indistinguishable
remove names. Synthetic keyboard and responsive checks passed; the guarded served
check delivered no application writes. The promotion preserved photos, comments
and history. Real assistive technology, provider health and live downgrade remain
unverified.

## Previous release — 1.1.49, guarded Vision discovery fallback

When the configured primary Vision catalog is unavailable, a valid fallback may
be used only if already explicitly enabled. Changed or disabled settings abort
an in-flight fallback; malformed destinations are rejected before photo fetch.
A primary URL is still required. This does not enable a fallback, make a missing
model available, or establish real provider health. Synthetic privacy and failure
checks passed; the promotion preserved photos, comments and history. Live
provider behavior and live downgrade remain unverified.

## Previous release — 1.1.48, clearer scenic-pool keyword entry

Newly entered or pasted scenic-pool keywords are deduplicated without regard to
case, keeping the first spelling and order. Existing draft chips are not silently
rewritten. The isolated create/recovery journey retains drafts and confirms the
resulting fixture payload; the guarded served-bundle check delivered no application
mutations. The promotion preserved photo records, comments and history. Live
provider behavior, physical touch and assistive technology, and live downgrade
remain unverified.

## Previous release — 1.1.47, safer Vision inference routing

Vision inference rejects redirects rather than forwarding photo data to another
endpoint. The existing explicit fallback opt-in remains unchanged. An explicitly
configured model is accepted when its exact ID appears in the provider catalog,
without requiring a keyword in its name. Provider image capability and model
availability are not established by catalog listing; providers requiring a
redirect need their canonical endpoint configured. Offline rollback compatibility
and synthetic inference tests passed; actual provider operation and live downgrade
remain unverified. The promotion preserved photo records, comments and history.

## Previous release — 1.1.46, recoverable Google Picker setup

The Image Feeds setup has labelled fields, inline validation and uncertain-save
feedback, a bounded wait and no automatic retry. A delayed success cannot
redirect after leaving the view; users can explicitly continue authorization.
The single promotion preserved photos, comments, history and prior manual-active
intent; guarded served-bundle checks delivered no application mutations. Actual
Google authorization, credential durability, physical TV, touch, assistive
technology and live downgrade remain unverified. A manual retry after timeout
can overlap a late server write; the endpoint has no conditional-write contract.
Evidence: `.agents/instruction-archives/google-picker-release-20261130/`.

## Previous release — 1.1.45, compact Scenic Feed Source Manager

Source names, on/off controls and request status remain visible while parameter
editors open on demand. Per-pool drafts and open state survive panel navigation;
failures retain a visible recovery action. Same-fixture grid measurements show
less idle vertical space at narrow and wide widths. The single promotion
preserved photos, comments, history and prior manual-active intent; guarded
served-bundle checks delivered no application mutations. Actual provider and
storage durability, physical TV, touch, assistive technology and live downgrade
remain unverified. Evidence:
`.agents/instruction-archives/source-compact-release-20261130/`.

## Previous release — 1.1.44, compact Rating Deck curation

The Rating Deck's expanded curation editor keeps its save scope and score-1
consequence visible while grouping details in a keyboard-accessible disclosure.
Paired fixtures measure a shorter editor at narrow and wide widths; saved
selection, draft, conflict and Direct/Gallery behavior remain unchanged. The
single promotion preserved photos, comments, history and prior manual-active
intent; guarded served-bundle checks delivered no application mutations. Actual
provider/durability, physical TV, touch, assistive technology and live downgrade
remain unverified. Evidence:
`.agents/instruction-archives/deck-hierarchy-release-20261130/`.

## Previous release — 1.1.43, discoverable Vision settings

Vision API settings remain visible in System > General when News & Weather
Mood is off, with labelled inputs, a keyboard-accessible fallback switch and
narrow-screen reflow. The previously source-only General range accessibility
changes also ship. The single promotion preserved photos, comments, history and
prior manual-active intent; guarded served-bundle checks delivered no application
mutations. This does not fix or verify provider availability, live settings
durability, physical TV, touch, assistive technology or live downgrade. Evidence:
`.agents/instruction-archives/vision-settings-release-20261130/`.

## Previous release — 1.1.42, accessible Rating Deck photo controls

Rating Deck crop and portrait-pairing controls now have accessible names,
visible focus and 44px targets; the pairing switch has stable checked semantics.
Deck navigation and photo controls reflow at enlarged text. Existing selected
photo, action and storage behavior are unchanged. The single promotion preserved
photos, comments, history and prior manual-active intent; guarded served-bundle
checks delivered no application mutations. Actual provider/durability, physical
TV, touch, assistive technology and live downgrade remain unverified. Evidence:
`.agents/instruction-archives/deck-photo-control-release-20261130/`.

## Previous release — 1.1.41, accessible TV mood choices

TV mood choices now use native keyboard-accessible buttons exposing selection;
the mood grid and adjacent manual controls reflow at enlarged text. Existing
theme actions are unchanged. The single promotion preserved photos, comments,
history and prior manual-active intent; guarded served-bundle checks delivered
no application mutations. Actual provider/durability, physical TV, touch,
assistive technology and live downgrade remain unverified. Evidence:
`.agents/instruction-archives/mood-choice-release-20261130/`.

## Previous release — 1.1.40, accessible Direct photo controls

The selected photo crop slider has a side-aware accessible name, 44px Direct-only
target and visible focus; pairing is a labelled native switch preserving the
existing photo action. The single promotion preserved photos, comments, history
and prior manual-active intent. Guarded served-bundle checks delivered no
application mutations; fixture tests cover selected sides and persistence.
Existing cross-side debounce behavior is unchanged. Physical TV, touch, assistive
technology, actual providers/durable writes and live downgrade remain unverified.
Evidence: `.agents/instruction-archives/direct-photo-control-release-20261130/`.

## Previous release — 1.1.39, accessible admin navigation and manual location

Admin navigation now exposes its selected control, supports native keyboard
operation, maintains 44px minimum targets and wraps at enlarged text. The
manual-location form has associated labels, keyboard focus and improved reflow.
The single promotion preserved prior photo fields, private comments and history
and restored the pre-existing manual-active intent. A guarded served-bundle
check delivered no application mutations; provider, durable-write, physical TV,
touch and assistive-technology behavior and live downgrade remain unverified.
Evidence: `.agents/instruction-archives/admin-navigation-release-20261130/`.

## Previous release — 1.1.38, accessible General settings

Four General settings switches now have native labels, keyboard operation and
44px targets, with their existing actions and policy unchanged. Equivalent
location snapshots no longer erase an unsent coordinate draft; genuinely changed
location fields can still replace drafts and no general stale-response protection
is claimed. The guarded release check did not exercise actual provider or durable
writes. Physical touch, assistive technology and live downgrade remain unverified.
Native release evidence is retained under
`.agents/instruction-archives/general-switch-accessibility-release-20261130/`.

## Previous release — 1.1.37, accessible TV widget switches

The independently reviewed switchboard changes are live: seven formerly click-only
controls now have labelled native switch semantics, keyboard focus and 44px targets;
weather-location also has a 44px target. Existing actions and persistence semantics
are unchanged. Guarded served-bundle checks and the release receipt are retained in
`.agents/instruction-archives/widget-switch-accessibility-release-20261130/`.
Physical touch, assistive technology, production persistence and live downgrade
remain separate from fixture checks.

## Previous release — 1.1.36, preliminary resource attribution

The reviewed resource-attribution procedure and preliminary backend-active
owner-scope baseline are published. This documentation-only milestone changes no
application behavior. The single release promotion preserved current photos,
private comments, history and pre-existing manual active intent. The broader
TV budget, idle/peak and GPU allocation, physical paint and assistive-technology
acceptance remain open. Native release evidence is retained under
`.agents/instruction-archives/tv-resource-attribution-release-20261130/`.

## Previous release — 1.1.35, quiet sparklines

The independently reviewed sparkline source is deployed. The chart has no visible
labels or numbers; a separate conditional status communicates retained, unavailable,
partial and gapped history, and the chart retains its nonvisual summary. The live
promotion preserved current photos, private comments and sensor history and restored
the pre-existing manual active intent. Browser fixture, serial native, rollback and
independent release checks are recorded in `.agents/instruction-archives/sparkline-quiet-release-20261130/`.
Physical-TV, assistive technology, live-provider and live-downgrade acceptance are
not established.

## Previous release — 1.1.34, recrawl feedback recovery

The independently reviewed recrawl source is deployed and pushed. A newer queued
receipt is not suppressed by an older completion; unclear or failed requests
remain visible with explicit recovery. Fresh 976 shared and 478 native checks,
private build, guarded served browser checks and six offline 1.1.33 rollback
cases passed. The single promotion preserved current data and automatic intent;
physical TV, assistive technology and live downgrade are not established by these
checks. Native release evidence: `.agents/instruction-archives/recrawl-release-resumption-20261130/`.

## Previous release — 1.1.33, independent Environment admin recovery

Independently accepted source now ships: current readings, recent history, sensor
settings and connection types load independently. A failed optional history request
no longer hides valid readings/settings or invents an empty device catalogue.
Scoped44px keyboard Retry preserves mounted device/unit/JSON drafts; retained
values carry an unconfirmed cue and original timestamps. Unknown source, units,
raw payload and history remain distinct from valid empty responses. Pending reads
serialize within the existing view and obsolete owners/pre-save observations are
ignored; existing60second/24row cadence, backend, providers and storage stay unchanged.

Fresh967shared/478native/lint/privatebuild and six actual1.1.32codec/latest-data/
protected-preference/comment/history rollback cases pass. The three rebuilt assets
are byte-identical to accepted source; exact version-only/config/dependency mapping
retains13sensor/3compiler/9strictzero-new and2affectedbrowser checks, not a fresh
broad full matrix. Heavy work is serialnice10 under40percent CPU quota.

One native restart preserves fresh photos/allpriorfields/privatecomments/settings
and history with automatic intent and no forcing. Guarded served Environment
partial/held/error/unknown/recovery/draft/keyboard/narrow/wide/200percent and
Direct/Deck/TV/API/socket checks attempt and deliver zero application mutations;
all effectful sensor/weather, settings/history/adapter and private/provider/image
reads are substituted. Actual artifact/source/unit/exe/cwd/servedassets/state,
preservation and ordinary-main-push remote readback are bound in the receipt:
`.agents/instruction-archives/environment-admin-recovery-release-20261130/handoff.json`.
Named1.1.32 rollback is retained. Actual settings durability, provider/sensor health,
physicalTV/touch/AT/nativezoom/GPU/RSS and live downgrade remain separate. Existing
whole-settings save/conflict/reconciliation and follow-up-read wait are not rewritten.
No next-source, C4/model, Spotlight or scheduler work; parent verifies release and
owns any later admission.

## Previous release — 1.1.32, recoverable scenic-pool creation

Independently accepted R2 source now ships. Image Feeds keyword-driven pool setup
uses one awaited accessible form with44px controls. Mounted name/chips/unchipped
and newer drafts survive pending/refused/lost replies, tabs and panel changes;
explicit reset alone clears the form. Historical server/runtime receipts never
claim current-state admission or durable disk commitment. Whole-catalogue recovery
refuses malformed/ambiguous rows before absence or matching, without blind retry,
full-state replacement or changed server duplicate/crawl behavior. This is not a
G5 manual feed or a provider-availability verification.

Fresh967shared/478native/lint/privatebuild and six actual1.1.31codec/latest-data/
private-preference/history rollback cases pass. The three rebuilt assets match
the accepted source byte-for-byte; exact product/config/version-scalar mapping
retains13sensor/3compiler/9strictzero-new and6affectedbrowser checks, not a fresh
broad full matrix. Heavy work is serialnice10 under40percent CPU quota.

One native restart preserves fresh photos/allpriorfields/privatecomments/settings
and history, with automatic intent and no forced activation. Guarded served
creation/recovery/draft/keyboard/narrow/wide/200percent, Direct/Deck/TV/API/socket
checks deliver zero application mutations; private/provider/image/effectfulclimate
reads are substituted. Actual artifact/source/unit/exe/cwd/servedassets/state and
ordinary-main-push remote readback are bound in the native release receipt:
`.agents/instruction-archives/scenic-pool-create-release-20261130/handoff.json`.
Named1.1.31 rollback is retained; live downgrade/providerhealth/physicalTV/touch/AT/
nativezoom/GPU/RSS acceptance remains separate. Refresh old admin tabs normally,
copying unsent text first. No next-source, C4/model, Spotlight or schedule changes;
parent independently verifies release and selects any later scope.

## Previous release — 1.1.31, honest News and Weather mood

Independently accepted R3 source now ships: Canadian English Google News edition
labelling, immediate native keyboard On/Off and distinct cold/usable/unavailable/
retained status with grounded last-check time. The supported RSS2 producer admits
only real unnamespaced direct item/title text/CDATA; comments, nested metadata and
prefix/default-namespace extensions cannot overwrite mood or check time. Existing
lexicon, weather priority,80percent eligible-photo preference/fallback, provider,
region, cadence and runtime-only alignWeather behavior remain unchanged. A single
five-second whole-attempt deadline and owner-local stopped/older guards preserve
last usable results without inventing a neutral observation.

Fresh964shared/478native, lint/privatebuild and six actual1.1.30 codec/latest-data/
private-preference/history rollback cases pass. Exact source/config/metadata
mapping retains13sensor/3compiler/9strictgraphs (zero new diagnostics) and78browser
cases; the rebuilt3assets are byte-identical to accepted source. Heavy steps are
serial nice10 under40percent quota. One native restart preserves fresh data,
private fields/comments/settings/history and inactive automatic intent without
forcing. Guarded served News/System/Direct/Deck/TV checks intercept switch requests
before production, verify keyboard/narrow/wide/200percent text and status against
actual snapshots, and deliver zero application mutations. Effectful climate,
private-editor/provider/image reads are substituted; local switch receipts do not
prove live disk persistence. PhysicalTV/touch/AT/nativezoom/provider health/GPU/RSS
and live downgrade remain unverified. Known adjacent Vision overflow stays deferred.
Refresh old admin tabs normally; copy unsent text first. Native release receipt:
`.agents/instruction-archives/news-mood-signal-release-20261130/handoff.json`.
Parent independently verifies this release and owns subsequent batch admission.
No next-source, extra release, C4/model, Spotlight or schedule changes.

## Previous release — 1.1.30, recoverable Image Feeds source setup

Independently accepted renewed milestone1 now ships: explicit pool/provider/On-Off
cards, immediate44px switches and scoped pending/error/read recovery preserve
unsent/newer drafts through pool/panel/tab changes. Committed-observation settlement
keeps ambiguous text; fresh idle observations remain directly editable. Runtime
receipts are explicitly not disk verification; legacy REST/Socket/codec/writer and
provider behavior are unchanged. Fresh963shared/13sensor/468native/77browser,
lint/privatebuild and unchanged8graph strict debt pass. The initial inherited
20ms clock-setup failure is retained; the exact unchanged browser rerun and input
verifier pass. Assets are byte-identical to accepted R2. Six actual1.1.29 codec,
latest-data/private preferences/history rollback cases pass; named prior artifact
and assets remain retained. One native restart preserves fresh data/private fields,
comments/settings/history and inactive automatic intent without forcing activation.
Guarded actual served source Toggle/Add/Remove requests are intercepted before
production; failure/recovery/newer draft/tab return and narrow/wide controls pass
with0deliveredapplicationwrites. Private/provider/effectful climate reads are
substituted; no live durability/provider-health or physical touch/AT/native zoom/
GPU/RSS claim. Refresh old admin tabs normally; copy unsent text before reload.
Release receipt owner:
`.agents/instruction-archives/image-feeds-source-setup-release-20261129/`.
Current renewed batch1/3; parent independently verifies release before selecting
next source. No next-source, extra release, C4/model, Spotlight or schedule change.

## Previous release — 1.1.29, photo-first Gallery inspector

The independently accepted G1.2 inspector now ships: primary navigation above the
photo, a persistent native modal during bounded page reads, contextual retry and
honest off-page/unknown/unavailable states. Existing selection/private drafts and
query/scope/page/scroll/focus rules survive navigation and delayed acknowledgements.
Fresh 958 shared/13 sensor/468 native/75 browser checks, lint/private build and
unchanged seven-graph strict debt pass. Built assets are byte-identical to the
accepted inspector. Six actual 1.1.28 codec/latest-data/SQLite rollback cases pass;
the named prior source/artifact/assets remain retained. One native restart
preserves fresh data/comments/settings/history and automatic intent without forced
activation. Guarded served inspector checks exercise held failure/retry, both page
directions, one Back and focus; private/editor/provider/climate reads are substituted
and no application writes are delivered. Refresh existing admin tabs normally;
copy unsaved text first. Physical touch/AT/native zoom/provider/GPU/RSS remain
separate. Native release receipt owner:
`.agents/instruction-archives/gallery-inspector-ux-release-20261129/`.
The earlier source batch is complete. Parent independently verifies this release
before selecting the renewed batch's next source milestone; this release selects
no new implementation and changes no C4/model, Spotlight or schedule.

## Previous release — 1.1.28, compact weather and continuous plots

Accepted cycle 2 weather source is released.
Whole-card compactness, compatible history retention and the between-ticks clock
correction ship together with the R2 chronology/context receipt guards. Fresh
958 shared/13 sensor/468 native/74 browser checks, lint/private build and unchanged
seven-graph strict debt pass. The exact built assets match the independent R2
acceptance. Six actual 1.1.27 codec/latest-data/history rollback cases pass; named
source/artifact/assets remain retained. One native restart preserves fresh data,
private comments/settings/history and inactive/automatic intent without forced
activation. Guarded live API/socket/admin/TV acceptance substitutes effectful
climate/private/provider reads and delivers no application mutations; actual
climate and physical-TV/AT/GPU/RSS acceptance remain separate. Refresh existing
admin tabs normally; copy unsaved text first. Native release receipt owner:
`.agents/instruction-archives/weather-panel-continuity-release-20261129/`.
Parent independently verifies this release before selecting the final source-only
milestone. No next-source, backend/provider/schema/dependency, C4/model, Spotlight
or scheduler work is included.

## Previous release —1.1.27, image-first Gallery

One Gallery entry, primary Library/search, photos before secondary controls and
visible selection Review/Clear now ship on Playwright. Fresh958shared/13sensor/
466native/72browser checks, lint/private build and unchanged seven-graph strict
debt pass. Guarded live Gallery/API/socket/admin/TV deliver no application writes;
private editor, preview and effectful climate/repair GETs are substituted. Fresh
photo/private metadata/settings/history and automatic intent survive one native
restart without forced activation. Named1.1.26 source/artifact/assets and actual
old-codec rollback cases are retained. Refresh existing admin tabs normally;
copy unsaved text first. Native release receipt owner:
`.agents/instruction-archives/gallery-ux-release-20261129/`.
Parent independently verifies this receipt before weather or other next-source work.
No weather implementation, provider/config/dependency or Spotlight timing change.

## Previous release —1.1.26, combined accepted Deck and immediate Direct

Normal main rollout includes the independently accepted Deck/Direct source, with
exact1.1.25 hotfix ancestry reconciled without an application-tree change. Fresh
native/browser/private-build checks, guarded read-only live UI and latest-data
preservation pass; the named1.1.25 rollback remains available. No forced automatic
activation or live user-data test write was used. Native evidence owner:
`.agents/instruction-archives/rating-deck-release-20261129/`.
Parent independently verifies the release receipt before any new source work.
The remaining weather gap and substantial Gallery UX entries below stay planned,
not implemented by this release; Spotlight/monthly maintenance stays separate.

## Direct Control quick rating — retained in1.1.26

Direct Control's edit/save step and ownership/legacy dual menus are rejected.
Rating is a frequent action here: expose the existing shared score buttons and
ordinary immediate action for the selected side, with a simple adjacent accessible
permanent-membership switch. No edit disclosure, ownership/capability read, extra
save, escape menu or score migration is required. Comments keep their existing
progressive editor; crop/pairing/preview/playback and side routing stay unchanged.

This is a small Direct-only UI/wiring correction, not a new persistence design.
The existing ordinary actions remain best-effort/last-writer-wins; this correction
does not claim CAS, write-failure confirmation or legacy provenance guarantees.
Improving a transport must not reintroduce an interaction gate: the durable UX
goal is immediate rating, independent of internal storage/transport decisions.
Advanced conditional editing belongs in purpose-built review surfaces.

Accepted Deck/gallery conditional components and session/store/API contracts
remain unchanged. The combined1.1.26 release now ships the accepted Deck source;
gallery keeps its existing workflow. Their same-URL drafts survive
visits to Direct, but Direct no longer edits those drafts. Shared pending-save,
held-read/ack and reconciliation race fixtures now use the real remaining Deck
consumer. Existing Deck/HTTP/disk/reconstruction/conflict cases retain the former
Direct conditional coverage; rejected UI expectations are replaced, not defended.

The accepted-source default-UI test fails because the rating controls are hidden;
the candidate exercises real click/keyboard ordinary and legacy-valued fixtures,
selected-side exact requests and independent stored reads, null reset/membership,
comments/crop/pairing/ban and narrow/regular targets. One small layout rule retains
44px membership targets; no helper/store/controller is added. Evidence owner:
`.agents/instruction-archives/direct-control-quick-rating-20261129/`.
Independent review accepted the exact correction. The separately verified local
Direct-only1.1.25 hotfix retained the1.1.24 Deck and shipped no future client work.
Its exact source/artifact and private preservation evidence remain under
`.agents/instruction-archives/direct-control-quick-rating-release-20261129/`.
The normal1.1.26 main release now reconciles that exact hotfix ancestry with a
byte-identical pre-version main tree and deploys the accepted combined assets.
The ordinary main push includes this history; the hotfix branch itself is not
pushed or rewritten. Monthly Spotlight timing remains unchanged.

## Rating Deck conditional curation — released in1.1.26 (prior renewed milestone3)

The final source-only milestone extends the proven editor and bounded16-entry
admin-session owner to Image Feeds' Independent Rating Deck. Gallery/Deck
share same-URL drafts and strict local save/retry/conflict behavior, not optimistic
rating echoes. The existing file/HTTP CAS, capability and async reducer guards stay
the authority; no new writer/store/API/controller or provider migration is added.
Local exact-owner rows alone get durable confirmation. Missing/unknown/mixed/
divergent observations and failed strict saves never enable a generic fallback.
The existing producer-proven external-only entry remains in the conditional Deck,
explicitly best-effort/unconfirmed and still vulnerable to later legacy/provider
or ownership changes; no broader cross-client guarantee is invented.

Readiness confirmed two deck defects with verified1.1.24 assets: index-only
selection switched p2 to p1 after insertion, and a failed preview automatically
persisted isBroken plus score1 without an explicit ban. One URL-anchored cursor now
retains card selection across unrelated updates, preserves duplicate occurrences,
and clamps to the nearest remaining position on removal; empty/restored lists are
safe. This is an observation, not identity migration or deduplication.
Preview failure is local availability only: Retry and read-only Next/Skip neither
ban nor mark broken nor cast. An eligible user can explicitly choose score1 and
Save; failed saves keep the card/draft, while a confirmed ban can change the server
pool and active playback through its existing owner. TV broken-photo recovery is
separate and unchanged. Crop/pairing/cast keep their existing separate contracts.
A successful cached retry is not proof of a fresh network fetch or provider health.

Composition review: do not mount competing same-URL reader effects beneath the
open gallery. Its existing open owner suspends only the deck editor, retaining
preview controls and the shared draft, then reobserves on return. URL-scoped save
acks never navigate a different card; pending invalidation/uncertain original retry
and busy reconciliation protections remain in the existing core. Native keyboard
controls, compact disclosure and44px actions work in actual narrow card widths.
Remaining legacy external clients/server writes, stable provider identity, manual
feeds and batch editing stay deferred. Spotlight/monthly timing is separate.

Actual disposable disk/HTTP/reconstruction, old-assets negatives, cursor pure cases,
late reads/acks/media retries, lost-ack no-rewrite retry, capability matrix, shared
drafts, preview failure/skip/explicit ban and cast/crop/pairing are retained under:
`.agents/instruction-archives/rating-deck-curation-20261129/`.
Independent review accepted the exact candidate. The prior renewed batch ended
with3/3 source milestones accepted; its final source was deliberately not deployed
then. Separately authorized cycle1 of the next batch now releases this source in
1.1.26, preserving the immediate Direct controls. Current new source acceptance
remains0/3 until the parent verifies this release and selects a next milestone.
PhysicalTV/AT/native zoom/provider/GPU/RSS remain unverified.

## Renewed milestone1 — Direct Control curation, released in 1.1.23

Release1.1.23 extends the proven local conditional editor into Direct
Control rather than trusting generic rating/membership echoes as saves. The compact
default identifies current photo/split side; keyboard-native explicit save/cancel/
reload and separate saved/draft/conflict/error states preserve deliberate control.
One bounded16-entry admin-session draft owner spans Direct/gallery/close; comments
and temporary selection retain their distinct lifetimes. Reuse the file CAS,
playback reduction and bounded occurrence projection; no new store or schema.

Current layer review: Direct selection derives the canonical frame; a refresh of
rating/membership revalidates the observation, while URL/request-scoped replies
cannot reselect another image. R1 review rejected a dropped invalidation during
save. The R2 candidate retains it in the same image entry and uses one finite
settlement epoch to re-read before confirming/editing. Newer values or mixed
owners conflict. Uncertain saves retain their original draft/precondition for
explicit identical retry; a fresh read never silently rebases that retry.
Side/gallery remounts and actual held-ack/two-client file tests qualify this repair.
R2 review then rejected reconciliation while retry/read tokens were active.
The R3 candidate shares pure busy/ready/reconcile guards between UI and reducer:
Use/Keep wait for settled ready, Keep requires editable latest, and adjacent
cancel/edit/save/reload plus phase-bound completion guards cannot escape active
requests. Actual held-read/retry tests cover both choices and mixed refusal.
Independent review accepted R3 after six built cases, lifecycle probes and 194
reducer assertions. R1/R2 rejection evidence remains retained.
Local exact-owner edits alone receive durable
confirmation. Preserve external-only legacy controls as an explicitly disclosed,
unconfirmed best-effort entry when a server projection proves no local owners.
Missing capability/errors, mixed ownership and local divergence never use legacy
as a bypass. No reason-string inference or automatic fallback is involved.
Legacy Image Feeds/external callers, global socket behavior and provider refresh
remain unchanged; their optimistic/last-writer limits are remaining opportunities,
not part of this milestone. Crop/pairing, preview, comments and score1 playback
remain separate. Long-term identity/provider-safe editing remains deferred.

Readiness and exact disposable HTTP/file/browser checks, candidate/assets/hashes,
retained failures and independent-review assumptions have one native owner:
`.agents/instruction-archives/direct-control-curation-20261128/`.
Source accepted: 957 shared, 13 sensor, 466 native and 67 browser checks; lint
and private build passed with inherited debt unchanged. Released in 1.1.23; the release receipt is independently accepted. Visual checks
used disposable fixtures; physical TV, native zoom and assistive technology remain
unverified.
November Spotlight entry and existing monthly documentation-upkeep automation
are preserved; no Spotlight refresh or automation change is part of this sprint.

## Current release — 1.1.24

The independently accepted quieter/compact indoor chart is released. The plot
blends into the weather panel; thinner solid/dashed lines, readable stale status
and compact wrapped-reading capacity preserve observations, pressure and scales.
Paired isolated measurements retain the1–2px reading-to-legend gap and6.59–7.80px
shorter indoor/card footprint, with900 same-context refresh samples showing no
movement. No projection/history/API/poll/provider/configuration/dependency change.

Fresh shared/sensor/native tests, lint, private build and68 browser journeys pass;
strict compiler inputs retain inherited debt. Six actual1.1.23 codec rollback
cases and old/current history roundtrip pass. One native restart retained fresh
inactive/automatic intent without activation; latest photo fields/private comments,
settings and history survived. Guarded actual read-only contracts/assets/runtime/
socket/admin/TV passed without live edits. Effectful climate/repair GETs and private
UI/image replies were substituted, not current-provider or physical contrast proof.
Named1.1.23 rollback retained. Refresh existing admin pages normally to load new
assets; preserve unsaved session drafts first. Native evidence owner:
`.agents/instruction-archives/indoor-sparkline-polish-release-20261129/`.
PhysicalTV/AT/arbitrary-image contrast/nativezoom/provider/GPU/RSS/live downgrade
remain unverified. Release-only dispatch; parent independently verifies the receipt
before selecting the final source milestone. Spotlight cadence is unchanged.

## Previous release — 1.1.23

Independently accepted Direct Control conditional curation and asynchronous action
guards are released. One existing admin-session draft owner and local conditional
writer serve gallery and Direct Control; disclosed external-only legacy controls
remain best-effort, never a fallback from strict errors or conflicts.

Fresh shared/sensor/native tests, lint, private build and67 browser journeys pass;
compiler inputs retain the accepted strict-debt baseline. Six actual1.1.22 codec
rollback cases and old/current history roundtrip pass. One native restart retained
fresh inactive/automatic intent without activation; latest photo fields, private
comments, settings and history survived. Guarded actual read-only contracts,
assets/runtime/socket/admin/TV pass without live edits. Climate/repair GETs, image
bytes and private editor UI replies were substituted, not provider acceptance.
Named1.1.22 rollback remains retained. Old admin pages need a normal refresh;
preserve unsaved session drafts first. PhysicalTV/AT/provider/nativezoom/GPU/RSS/
live downgrade remain unverified. Native evidence owner:
`.agents/instruction-archives/direct-control-curation-release-20261129/`.
Release-only dispatch; no next milestone, quiet-sparkline work or automation change.

## Previous release — 1.1.22

The independently accepted indoor sparkline correction is released: the chart
replaces visible legacy24h text, with current readings/pressure and accessible
summaries retained. Enabled weather-card tracks remain stable through same-context
refreshes; disabling the indoor widget reclaims its space. No server/history,
dependency, configuration or provider change is included.

One native restart preserved fresh inactive/automatic intent without activation.
Fresh isolated tests, private build, whole-card refresh matrix and guarded live
API/assets/runtime/socket/admin/TV checks pass. Climate/repair GETs and private UI
payloads were substituted; no live edit or provider acceptance is claimed.
Named1.1.21 rollback and old/current codec/history fixtures are retained; latest
private data/history survived without stale restoration. Native evidence owner:
`.agents/instruction-archives/indoor-sparkline-refresh-release-20261128/`.
PhysicalTV/AT/nativezoom/provider/GPU/RSS/live downgrade remain unverified.
Renewed cycle1 release only; parent receipt acceptance precedes any next milestone.

## Previous release — 1.1.21

Independently accepted G6.2 local single-image curation is released. Gallery
inspectors expose saved score1–10/null and strict permanent membership through a
compact explicit editor, bounded16 session drafts and20 occurrence details.
Conditional exact-URL owner/position observations guard the existing atomic local
file seam; a proven committed-rename/pre-memory gap can reconcile only the original
request without rewriting disk. Other divergence and Google/external/mixed rows
stay read-only. Comments, selection, query context and playback semantics remain
separate; legacy generic controls retain their documented limitations.

One native restart and ordinary main publication qualify this rollout; automatic
intent remained automatic, without forced activation. Guarded actual read-only
API/asset/runtime/socket/admin/TV checks passed; actual curation GET is redacted,
while live editor state/previews/climate/legacy repair reads are substituted.
No live curation PATCH or provider/climate acceptance is claimed. Named1.1.20
rollback and actual old/current latest-data codec/history fixtures are retained;
no schema/dependency/config/credential/GPU or stale whole-file restoration occurred.
Exact checks, hashes, preservation and release receipt have one native evidence
owner: `.agents/instruction-archives/gallery-curation-release-20261128/release-1.1.21/`.
Old open admin pages need a normal refresh to load new controls; preserve unsaved
local drafts first. PhysicalTV/AT/provider/GPU/RSS/live downgrade stay unverified.

The three additional source milestones are accepted. **The sparkline refresh
correction was not included in 1.1.21**; it is delivered separately in1.1.22. The bounded
three-cycle batch is complete.

## Previous release — 1.1.20

Independently accepted G6.1 private comments are released in every supported-scope
inspector and Direct Control. One progressive editor and32bounded per-URL session
observations retain drafts through Back/page/scope/panel navigation, without list/
socket/TV/log/browser-storage text leakage. Exact current-value preconditions at
the synchronous store seam reject stale writes;409shows latest and retains draft
for explicit reconciliation, then separate save. Identical current/requested
values permit lost-success retry without rewriting; cancel rereads latest, never
silently confirms an uncertain old baseline or undoes a committed write.
**Old admin tabs must refresh; preserve unsaved local text before reload.** New
PATCH requires expected (428missing/400malformed), new client requires the reply
capability, and private replies are no-store. This is not ABA/event history or a
multi-process/distributed transaction. Existing identity/current-known lookup
stays unchanged; comment-only Google lookups use retained read-only rows.
Fresh958shared/432native/lint/privatebuild62browser pass; strict203/17/43/33/app1052/
comments52 and4lintwarnings remain inherited. Six actual1.1.19-codec latest-data/
conflict cases, actual legacy comment writer conflict refusal/conditional forward
and actual old/current SQLite roundtrip pass; named prior artifact/assets retained.
One restart preserves fresh inactive/automatic intent without forced activation.
All8758prior photos/fields/comments/settings/private cache/config and3181history
keys survive, including later row rating/dimensions/orientation edits captured
fresh; no stale restore. Guarded state/history/query/socket/admin/TV/gallery checks
pass with0applicationwrites. Actual private GET capability/no-store checked only
in memory, no personal text/URL/key logged or persisted and no live PATCH. Browser
private replies/previews/legacy repairGETs substituted; climate GETs503-substituted,
not live provider/climate acceptance. No dependency/config/credential/provider/GPU
change. PhysicalTV/AT/nativezoom/RSS/GPU/provider/offhost/live downgrade remain
unverified. Native evidence: `.agents/instruction-archives/gallery-comments-release-20261128/`.
This cycle 2 release was superseded by 1.1.21, which delivers gallery curation
(G6.2).

## Indoor sparkline refresh correction — released in1.1.22

Alex's requested correction passed independent review and is accepted in source.
Legacy-control migration remains deferred. Release1.1.22 delivers this correction.

The two-line indoor chart replaces the visible24h delta. Current indoor readings,
valid pressure, units, separate outdoor forecast and accessible observed ranges,
point coverage and honest status remain. The backend comparison/API is retained;
only its dead TV presentation formatter/CSS is removed.

Verified old1.1.21 built assets reproduce whole-card movement independently of
text absence: delta disappearance shrinks a narrow card17px; losing its indoor
observation removes the rest of the conditional section, and desktop precision
changes move the width/left edge. The repair uses bounded responsive card tracks
and an enabled-only stable current-reading slot plus the existing58px graph.
Missing readings say unavailable; stale/error/provenance/partial history stays
explicit. Disabled indoor widgets reserve no indoor slot. No freshness invention,
server/storage/provider/poll/schema/dependency/controller changes.

The existing disposable SQLite/HTTP and browser harnesses cover refresh geometry,
contained-label collision checks and narrow/short/portrait/wide/fullscreen/split/
optional-widget matrix. Exact gates, screenshots, old negative, candidate hashes
and unverified physicalTV/AT/provider/GPU/RSS limits live in the native evidence:
`.agents/instruction-archives/indoor-sparkline-refresh-20261128/`.
Old assets jumped in 176 of 300 transitions. The fixed build showed no card
movement in 900 same-context measurements; independent focused probes and
adjacent breakpoint checks also passed. Native zoom and physical display and
assistive-technology checks remain separate. The separate1.1.22 release receipt
above owns deployment, preservation and publication evidence.

### Renewed milestone2 — quieter, more compact indoor sparklines (released in1.1.24)

Released follow-up to the independently accepted1.1.23 rollout. Measured built
baseline: a short single-line reading leaves21.59px above the legend; a separate
half-opacity SVG tint creates the inset box, and stale opacity fades every label.
The delivered presentation uses the existing CSS owner: transparent plot, thinner desaturated
solid/dashed strokes with a subtle dark halo, unchanged12px labels and explicit
opaque stale status. Two compact reserved reading lines retain legitimate wraps;
shorter text sits beside the chart instead of leaving an empty row between them.
Paired fixture measurements reduce actual indoor/card height6.59–7.80px and the
reading-to-legend gap to1–2px. No chart/history projection, API, timer, provider,
storage, dependency or component change was needed; release metadata is separate.

Current layer review: projection and transport remain untouched; content-edge
measurements complement the whole-card refresh oracle, and screenshots check the
transparent plot against bright/dark imagery. Reserved wrapped-reading capacity
still has a purpose: variable-height content would reopen the accepted refresh
jump. Smaller labels were unnecessary. Full gates, paired images, old-assets
negative, exact candidate and physical/provider/AT limits have one native owner:
`.agents/instruction-archives/indoor-sparkline-polish-20261129/`.
Source accepted after independent review: old assets reproduced the gap; 70
focused fixed-build samples passed with no new refresh movement. Physical-TV
and arbitrary-image contrast remain unverified. Released in1.1.24; parent receipt
verification precedes final source selection. Spotlight cadence is unchanged.

Original acceptance intent, retained:
Blend the temperature and humidity lines into the weather panel instead of making
the chart look like a bold inset box. Trim the empty space above the chart and
keep the weather panel no taller in the same layout. Smaller labels are fine if
they remain legible. Keep both series distinguishable without color alone, retain
accessible summaries and honest gap/stale states, and preserve card geometry
across refresh. Check light and dark slideshow backgrounds and the existing
narrow, short and wide layouts.

Feedback intake — Alex, 2026-11-30 (future weather/sparkline work): remove all
visible text and numbers from the sparklines; the current labels feel too dense
and loud, and the visual trend should communicate without labels. This supersedes
the older visible-label density preference above, not the continuity/provenance
or refresh-stability contracts. Preserve accessibility as an implementation
consideration: plan nonvisual descriptions and an honest way to convey gaps,
stale/unavailable states without reintroducing visible chart labels. No weather
implementation is included in the recrawl-feedback milestone.

Released in 1.1.35: chart text and numbers removed, retaining the
nonvisual chart summary and a separate conditional history-status cue for
partial, gapped, retained and unavailable observations. Existing series and
refresh continuity remain; candidate checks and independent review are recorded
in `.agents/instruction-archives/sparkline-quiet-20261130/`. Physical TV,
assistive technology and provider behavior remain unverified. The 1.1.34
rollback note's 1.1.32 codec label is corrected by the adjacent preserved
`recrawl-release-resumption-20261130/rollback-correction.md`: qualification was
against 1.1.33, offline only; no live rollback was exercised.

#### Follow-up — remove the remaining weather-panel gap

Alex still sees excess space above the indoor sparklines on Playwright after
the 1.1.24 polish. Reproduce the reported spacing using the served build and
measure the full panel, reading-to-chart gap and reserved space at representative
display sizes. Keep the chart visually integrated and the panel compact, without
reintroducing refresh jumps, clipping readings or hiding stale/missing data.
Prefer removing unnecessary spacing over shrinking text; smaller legible labels
are acceptable. Compare before/after screenshots and whole-card geometry through
realistic refresh transitions.

Selected cycle2 after Gallery release: assess the whole weather card, including
outer panel padding and unused space across current-reading and forecast columns
and rows on wide, narrow and short layouts. Preserve TV legibility, forecast
content and stable refresh geometry; this extends the spacing acceptance above,
not a separate milestone.

Adapter-stale replies may retain only an already-proven plot within its original
10-minute age bound, explicitly labelled stale. Initial stale data cannot seed it.

The exact1.1.27 assets additionally reproduce a brief blank for a valid fresh
observation delivered between display-clock ticks: both painted series disappear
at0/200ms and return after the next tick without another request. Commit the
existing clock state and reply together; retain genuine-future rejection and the
original timer/request count. This reproduces a mechanism, not Alex-specific
live-provider attribution.

A brief blank-chart flash during refresh was reported. Exact1.1.27 disposable
fixtures retain both painted series during delay alone, erase both after failed
or empty replies and erase temperature after a partial reply. Recovery restores
them. This identifies reproducible client paths, not the user's exact trigger.
Acceptance records time-resolved painted marks, not geometry/DOM counts alone.

The accepted source retains one bounded compatible raw history
snapshot inside the existing environment owner until a replacement is ready.
It never merges old/new samples or relabels their endpoint/freshness. Explicit
age/reason and separate current readings remain; original10-minute/provenance/
elapsed24h/metric-gap/independent-scale limits apply. Clear on changed/unknown
source/device/location, disable, age expiry and future/malformed context; a location return
cannot revive the old plot without a new valid reply. Older same-context replies
cannot replace the newest accepted current observation, including partial/missing
current data whose retained plot ends earlier. The existing poll owner rejects
obsolete successes/failures after widget/weather disable or observed location
change, including a return to the same location. Disabled receipts cannot seed
retention; the normal next poll recovers. No new request, timer, store or backend API.

Before/after private built320/375/568short cards measure237→212px high; wide
1920card760×380→640×328px;1200stacked width1176→640px. Desktop inter-group space
41→25px; short13→9px. Old forecast-unavailable/partial refreshes independently
shrink the320card34/36px. Three compact CSS forecast slots keep that footprint
stable without inventing days or hiding unavailable status; their empty reserve
is intentional during unavailable data. A concise RH reading row removes the old reserved second
line without shrinking the12px plot labels. Long forecasts, units/pressure,
attribution, split/optional/fullscreen and same-context refresh geometry remain
required, with bright/dark paired captures and no hidden/clipped status.
Test maintenance follow-up: when touching the weather browser fixtures next,
format the held-response journey and reuse one test-local painted-mark probe,
preserving the current pixel and teardown assertions. No new harness.
Native evidence owner:
`.agents/instruction-archives/weather-panel-continuity-20261129/repair-r2/`.
Source acceptance above is now released in 1.1.28; its separate guarded release
receipt substitutes live climate/private/provider probes. Existing
Dashboard/pure-projection/REST modeled relationships are unchanged; leaf work
does not require diagram regeneration. Spotlight/monthly timing remains separate.

## Previous release — 1.1.19

The independently accepted indoor trailing24h sparkline is released. Proven saved
hourly observations use opaque configured profile/source and exact finite location;
legacy/unproven/future/out-of-window rows are excluded. Independent numeric C/F
and% ranges share an elapsed axis with solid/dashed legend, per-metric/incompatible/
long-gap breaks and accessible observed-range/coverage text. Fixed58px geometry
retains current readings, valid24h deltas, forecasts, badge and attribution in the
bounded short-screen matrix. No new store/timer/schema/framework/dependency.
Fresh958shared/426native, lint/private build and61headless journeys pass; inherited
203configured/17gallery/43cache/33environment/1055app strict debt and four lint
warnings remain. Six actual1.1.18-codec latest-data/conflict cases and actual old/
current SQLite history roundtrip pass; named1.1.18 archive/assets are retained.
One restart preserves fresh inactive/automatic intent without forced activation.
All8758prior photos/fields/comments/settings/private cache/config and3180history
keys survive; no stale restoration. Guarded state/history/scoped-query/socket/admin/
TV probes pass with zero application mutations. Existing environment GET polls the
sensor and records history; uncached weather GET fetches a provider. Both are
substituted as explicitly unavailable in the read-only live browser probe, not
claimed live series/provider acceptance. Full transport/series behavior is covered
by isolated actualSQLite/HTTP and the exact built fixtures. No provider/config/
credential/GPU change. Outdoor timestamps, physicalTV/AT/nativezoom/provider/RSS/
GPU/offhost/live downgrade remain unverified. Refresh an open admin for new assets.
Native release evidence owner: `.agents/instruction-archives/environment-sparkline-release-20261128/`.
This cycle1 release does not select or implement the next source milestone; parent
readiness acceptance owns that grounded delta and the bounded continuation count.

## Previous release — 1.1.18

The accepted temporary-selection slice is released: separate accessible checkboxes,
ready-page-only add,200cap with atomic rejection, cross-query/scope/page retention,
original observation labels and text-only bounded review/remove/clear. Close/reload
clears local selection; inspector Back/Escape retains it. No durable identity,
validation API, all-matches/ranges, manual feeds, editing, server or browser-storage
writes. One shared request transition keeps old rows inert during loading/error.
Fresh958shared/424native tests, lint/private build and60headless journeys pass;
inherited203/17/43 strict debt/four lint warnings unchanged. Six actual1.1.17-codec
rollback cases pass and named archive/assets remain retained. One native restart
preserves fresh inactive/automatic intent without forced activation. All8758prior
photos/fields/comments/settings/private cache/config and3179history keys survive.
Guarded live queries/socket/admin/TV/selection/close/reload checks pass with zero
application mutations. Legacy repair-capable GETs and preview images substituted;
provider bytes/accounts/physicalTV/AT/nativezoom/GPU/RSS/offhost/live downgrade
remain unverified. Refresh an open admin normally; reload clears temporary selection.
No next sprint is selected or implemented by this release.

## Previous release — 1.1.17

The accepted read-only curation finder is released: strict saved-score/membership
classification, known-exclusion filters and numeric missing-last sorting compose
before paging. Compact advanced disclosure, applied summary and scope-preserving
reset retain the single gallery/inspector context. Default Google playback/repair
behavior remains unchanged; its gallery getter opts into saved membership reads.
Fresh958shared/422native tests, lint/private build and59headless journeys pass.
Strict203configured17gallery43cache debt remains inherited, including the documented
signature-text variation; four lint warnings remain. Six actual1.1.16-codec offline
rollback cases pass and named archive/assets are retained. One restart preserves
fresh automatic intent without forced activation; all8132photos/fields/comments/
settings and3178history keys survive. Guarded live30filter queries and keyboard/
filtered-inspector/reset/socket/admin/TV probes pass with no application writes.
Preview images/legacy repair-capable GETs are substituted; provider bytes/accounts,
physicalTV/AT/nativezoom/GPU/RSS/offhost/live downgrade remain unverified.
Refresh an open admin normally. This release selects/implements no next sprint.

## Previous release — 1.1.16

The independently accepted G2/G3 read-only scoped-gallery/findability slice is
released. Permanent membership, named local pools and retained Google cache share
one bounded gallery; saved title/author/pool search and missing-last stable sorting
precede paging, with scope/query preserved on inspector return. Deleted/renamed
scopes remain unavailable; zero known Google rows remains unknown. No inferred
provider subset, selection, editing, identity migration or manual-feed changes.
Fresh958shared/418native tests, lint/private build and58headless journeys pass;
strict203configured17gallery debt unchanged. Guarded live scoped API/socket/admin/
TV probes pass without application mutations or provider images. All8132prior
photos/fields/comments/settings and3166history keys survive the one native restart;
fresh automatic intent retained without forced activation. Named1.1.15 artifact/
assets and six actual-codec offline rollback cases retained. Physical/AT/nativezoom/
provider/GPU/live downgrade remain unverified. Refresh an open admin normally.
No next sprint is selected or implemented by this release.

## Previous release — 1.1.15

The independently accepted G0/G1 permanent-gallery browse/inspect slice is released.
Image-first aspect-safe cards, optional saved attribution and a native inspector
preserve grid context across Close, Escape, Back and adjacent-image paging. This
is permanent-collection browsing, not all-feed search/editing or later G2+ scope.
Release qualification and guarded live API/socket/admin/TV/gallery checks pass;
private data, latest edits, history and settings remain preserved. One native
restart preserves fresh automatic intent without forced activation. Named1.1.14
source/artifact/assets and actual-codec offline rollback compatibility are retained.
Physical TV/AT/native zoom/provider/GPU/live downgrade remain unverified. Refresh
an open admin normally to load new assets. No next sprint is selected by rollout.

## Previous release — 1.1.14

Released2026-11-28 from independently accepted responsive remote header source,
including the accepted inline gallery roadmap plan (planning only, no gallery code).
Fresh958shared/414native tests, lint/private build and56headless journeys pass,
including54TV-overlay layouts. Strict203/direct28 inherited diagnostics unchanged.
The stable shared header/button preserves brand/status, keyboard mode focus and
selected theme, wraps within actual remote content width and retains44px targets.
TV floating placement, preview, settings and existing draft lifetimes remain intact.
One native restart and compatible atomic assets/index preserve freshly automatic/
active intent without forced activation. All prior photos/fields/comments/settings/
history/private configuration survive. Guarded live API/socket/admin/TV/header/modes
pass with context-wide application mutation blocking and local preview substitutions.
Named1.1.13 artifact/full assets retained; actual old codec latest-data rollback/
forward and conflict refusal qualified offline. No stale whole-data restore.
No runtime/pin/provider/config change, physical/AT/native400%zoom/GPU/QR or live
provider-photo/account/downgrade/offhost recovery claim. Refresh an open admin
normally for new frontend assets. No next-sprint selection or implementation here.

## Previous release — 1.1.13

Released2026-11-28 from independently accepted daily forecast resilience.
Fresh958shared/414native tests, lint/private build and55headless journeys pass,
including54overlay layouts. Strict203/direct28 diagnostics remain inherited,
zero additions. A retained browser fixture race compared pre/post-resize image
styles; the fixture now awaits its existing viewport report before comparison.
The unchanged crop/style oracle and full browser rerun pass; no application patch.
Valid current conditions survive unavailable daily data. Coherent consumed rows
preserve provider indices; display skips slot zero before filtering and uses local
calendar labels. No invented values, backfill, freshness/TTL or location-policy change.
One native restart plus compatible atomic assets/index preserves freshly automatic/
inactive intent without activation. All prior photos/fields/comments/user settings/
history and private configuration survive. Guarded live API/socket/admin/TV pass;
automatic telemetry blocked before send, no application packets delivered or
HTTP mutation attempts. Locally substituted previews avoid provider/broken-photo writes.
Named1.1.12 artifact/assets retained; actual old-codec latest-data rollback/forward
and conflict-refusing protected values merge qualified offline, not live downgrade.
No physical/provider imagery/account/AT/GPU/QR/off-host recovery claim. Refresh open
admin normally for new frontend. No next-sprint implementation in this release.

## Previous release — 1.1.12

Released2026-11-27 from independently accepted short-screen overlay coherence.
Fresh958shared/371native/sensor/report checks, lint, private build and44headless
journeys pass, including54overlay layouts. Strict remains203 inherited diagnostics,
zero added/removed. Clock/weather/indoor/three forecasts and attribution fit the
bounded short-screen matrix; optional badge/split credits retain their ownership.
Long attribution is explicitly clamped; full strings remain in DOM/title attributes.
Desktop/tall imagery, settings and blue-light behavior are preserved.
One native restart and compatible atomic assets/index publication preserve fresh
automatic intent without an activation command. All prior photos/fields/comments,
user settings and history survive. Guarded live API/socket/admin/TV and six viewport
checks pass with local preview substitutions and zero application mutations/errors.
Named1.1.11 artifact/assets retained; actual old codec rollback/forward qualification
preserves comments/widgets/unrated weight and newer ratings/location/policies.
Protected latest-data merges refuse conflicts; never restore a stale whole snapshot.
No live downgrade/off-host recovery, provider imagery/account, physical-TV/touch/AT,
GPU or QR-scanning claim. Runtime/pin/private configuration unchanged. Refresh an
open admin page normally to load the new frontend. No next sprint selected here.

## Previous release — 1.1.11

Released2026-11-27 from independently accepted configurable unrated playback.
Fresh958shared/371native/sensor/report tests, lint, private build and35headless
journeys pass; strict remains203 inherited diagnostics, zero added/removed.
Only nullish scores use the configurable2–10 fallback; stored scores, bans,
exclusions, pool fairness/rotation and sequential playback remain unchanged.
One native restart and compatible atomic assets/index publication preserve fresh
automatic/inactive intent, all prior photos/comments/settings/history and private
configuration. No TV activation or preference-save probe was forced. Read-only
live API/socket/admin/TV, narrow/wide new-control geometry, gallery and arrangement
checks pass with local preview substitutions and zero application mutations/errors.
The unset preference reads default10 without a live preference write.
Named1.1.10 artifact/assets retained. Actual old writer omits the new weight:
0600 protected export, conflict-refusing merge into LATEST data and forward codec
reconstruction are qualified offline for2/4/10, preserving comments/badge/filter,
newer ratings/location/policies. Never restore an old whole user-data file over
newer edits. No live downgrade or off-host recovery claim. Runtime/pin/provider
credentials unchanged; no real-photo/provider-account/physical-TV/GPU/AT claim.
Refresh an open admin page normally to load new assets. No next sprint selected.

## Previous release — 1.1.10

Released2026-11-27 from independently accepted Image Feeds usability source.
Fresh958shared/363native/sensor/report tests, lint, private build and33headless
journeys pass. The first parallel suite run hit an inherited timing-sensitive
held-media fixture; serial full suite and controlled actual-deadline reproduction
passed without product/test changes. Strict remains203 inherited, zero added.
Read-only live compact arrangement, keyboard disclosure, focused-gallery return,
DOM order, gallery/admin/socket/TV and APIs pass with preview images supplied
locally; zero application mutations/page errors. Atomic compatible assets/index
publication and one native restart preserve latest photos/comments/settings/history
and automatic intent without forcing activation. Named1.1.9 artifact and assets
are retained; actual old codec preserves comments, both display booleans and newer
ratings/location/policies offline. Protected export/latest-data merge and conflict
refusal are qualified; no live downgrade. Runtime/private configuration unchanged.
No provider-account, real-photo visual, physical-TV/GPU/AT claim. Refresh an existing
admin page normally for the new frontend. No next sprint or continuation selected.

## Previous release — 1.1.9

Released2026-11-27 from the independently accepted permanent-collection gallery.
Fresh shared/native/sensor/report tests, lint, private build and full headless
journeys pass. Strict checking remains203 inherited diagnostics, none added.
Read-only live gallery (24-image bound, keyboard open/Escape), admin/socket/TV
and APIs pass with preview images supplied locally; zero application mutations.
Atomic compatible assets/index publication and one native-owner restart preserve
latest photos/comments/settings/history and automatic intent without forcing
activation. The exact1.1.8 artifact and old assets are retained; actual old codec
and forward roundtrip preserve comments, both badge/filter booleans and newer
ratings/location/policies offline. No live downgrade, provider-account operation,
actual-photo visual, physical-TV/GPU/AT claim. Runtime/private config unchanged.
Refresh an existing admin page normally for the new frontend. This release
selects no next sprint or continuation.

## Previous release — 1.1.8

Released2026-11-27 from independently accepted manual blue-light filter source.
Fresh958 shared assertions/358 native cases, lint, isolated build and28 browser
journeys pass, including durable saves/retries and TV-only warmth/pixel controls.
Atomic hash-asset/index publication and one native-owner restart preserve latest
photos/comments/settings/history and automatic display intent; no forced activation.
Read-only live APIs/socket/admin/TV DOM verify default-off, the accessible manual
switch and unfiltered admin; no live preference toggle was used. Existing open
admin pages need a normal refresh for new frontend assets. Exact1.1.7 rollback
artifact/old assets retained; actual old codec drops the new filter, so protected
export and conflict-refusing merge into latest data are qualified offline for
both booleans while retaining newer ratings/settings/comments/badge values.
No live downgrade, real-photo visual, provider account, physical-TV warmth/GPU/AT
claim. Runtime/private config unchanged; inherited compiler/vision debt and
short-height credits follow-up remain separate. Planned collection gallery is
not implemented; this release selects no next sprint or continuation.

## Previous release — 1.1.7

Released2026-11-27 from independently accepted indoor elapsed-time trends.
Fresh958 shared assertions/345 native cases, lint, isolated build and26 browser
cases pass. Atomic hash-asset/index publication and one native-owner restart
preserved latest photos/comments/settings/history and automatic display intent;
no forced activation. Live read-only APIs/socket/admin and narrow/tall weather
geometry pass. New opaque configured-profile history is being recorded; legacy
history stays excluded, so a comparable delta needs about a day after rollout.
Exact1.1.6 rollback is retained and actual older collection/history readers and
writers qualified offline: comments, badge booleans, policies and newer ratings
survive; downgrade-era legacy rows remain ineligible after forward return.
No live downgrade, provider account flow, live curation write or physical-TV/AT
claim. Private runtime/config unchanged. Existing compiler/vision debt and the
short-height credits follow-up remain separate. This release selects no new work.

## Previous release — 1.1.6

Released2026-11-27 from accepted QR/IP badge preference persistence. Fresh full
regression/lint, isolated build and25 browser cases pass, with both saved booleans
and default-off qualified in disposable restart/upgrade fixtures. Native restart
preserved latest photos/comments/history and automatic display intent. The live
badge had no saved boolean, so default-off loaded without a preference mutation;
read-only API/socket/admin checks confirm it. Explicit saved true/false are retained.
Exact1.1.5 rollback artifact is retained; the old writer drops the new field, so
qualified protected export/conflict-refusing latest-data merge is required across
downgrade/forward return. No live downgrade, Google account flow or physical-TV/AT
claim. Runtime/private config and frontend bytes unchanged. Existing compiler/
vision debt remains separate. This release selects no further work.

## Previous release — 1.1.5

Released2026-11-27 from accepted atomic Google Photos byte-cache publication.
Fresh full tests/lint, isolated build and25 browser journeys pass. Native restart
preserved automatic/inactive intent and latest photos/comments/history; served
frontend bytes match1.1.4. Read-only API/socket/admin checks pass. Exact1.1.4
rollback artifact and old reader/writer compatibility are qualified offline;
rollback removes atomic byte publication. No Google account flow, live curation
write, live downgrade or physical-TV/assistive-device claim. Runtime/private
configuration unchanged; existing vision/compiler debt remains separate.
This release does not select further work.

## Previous release — 1.1.4

Released2026-11-27 from accepted Google Photos content-transfer resilience.
Fresh full tests/lint, isolated build and25 browser journeys pass. Native restart
preserved automatic/inactive intent and latest photos/comments/history. Served
frontend bytes match1.1.3; read-only API/socket/admin signals pass. Exact1.1.3
rollback artifact and reader/writer compatibility are qualified offline; rollback
would remove content deadlines/empty-body protection. No Google account flow or
physical-TV/assistive-device acceptance. Vision capability remains separately
unavailable; runtime/configuration are unchanged. This release does not select
further work; the independently commissioned atomic-publication scope is below.

## Previous release — 1.1.3

Released 2026-11-26 from the accepted compact Direct Control milestone. Fresh
isolated build, 25 browser journeys and all 18 density combinations pass. Native
rollout and read-only live API/socket/admin checks verify the served assets,
8px rating/divider gap, zero-height clean-empty status and 44px minimum targets
at narrow and desktop widths. Existing admin pages need a normal refresh for
new frontend code. Automatic intent stayed automatic; activation was not forced.
Photos/comments/history and private configuration were retained. Exact1.1.2
rollback assets and reader/writer compatibility are qualified; no live downgrade,
physical-TV/touch/assistive-device or Google account acceptance is claimed.
Header redesign and existing compiler debt remain deferred. No next sprint is
commissioned by this release record.

## Previous release — 1.1.2

Released2026-11-26 from accepted local Google Photos media containment.
Native restart, exact source/runtime/served artifacts, existing cached-media
bytes and invalid-ID rejection, read-only API/socket/admin checks, and retained
photos/comments/history passed. Automatic intent remained automatic; activation
was not forced. Frontend bytes are identical to1.1.1, so no asset rewrite or
admin refresh is needed for this backend fix. Private configuration is unchanged.
Rollback1.1.1 data compatibility is qualified in disposable files; it would lose
the new containment enforcement. No live downgrade, Google account operation or
physical-TV acceptance is claimed. Configured ancestry/local-writer trust limits
and existing strict/security deferrals remain. This release selected no further
work; separately commissioned Direct Control density work is recorded below.

## Previous release — 1.1.1

Released2026-11-26 from the accepted curation, pool-lifecycle, OAuth callback and
bounded-forecast milestones. Native restart and exact served-asset matching,
real read-only admin/socket/API checks, and retained collections/comments/history
passed. Automatic/inactive intent was preserved; no TV activation was forced.
Trusted callback configuration and local state-cookie generation are verified;
actual Google authorization/provider registration and physical-TV acceptance are
not claimed. Rollback1.1.0 reader/writer compatibility preserves comments and
nullable ratings in disposable qualification; no live downgrade was performed.
Source-acceptance paragraphs below retain their historical checks and limits.
No next milestone is selected by this release.

- Screensaver cursor correction (2026-10-25): the active TV kiosk restarts its three-second inactivity timer when screensaver state changes and hides the pointer across the page, including over settings panels.
- Reported TV pointer regression (2026-11-13; unverified): the pointer is again
  remaining visible. Prioritize an investigation of the actual Playwright-host
  service, served build, kiosk launch mode and active state, then reproduce on
  the physical TV after at least three seconds without pointer activity. Check
  timer rearming, page-wide cursor CSS, settings overlays and pointer events;
  distinguish a kiosk regression from admin-preview behavior. Add deterministic
  browser coverage and verify any eventual fix on the actual TV. Do not infer a
  cause or claim resolution without runtime evidence.
- Cursor investigation (2026-11-13): the host service was active, the live
  screensaver state was true, and the Chromium kiosk was launched with
  `?mode=tv`. The served HTML matched the local built HTML. Isolated built-client
  browser tests cover the three-second timer, settings, activity rearming,
  activation/deactivation and the admin-preview body boundary. The physical
  pointer and live kiosk DOM could not be inspected; the reported regression
  remains open. Next observe the physical TV and live pointer events before
  choosing a fix; a passing isolated browser test is not proof of resolution.

## TV widget switchboard accessibility — released in 1.1.37

Seven existing click-only widget controls now use labelled native switches with
keyboard focus and 44px targets; the existing weather-location switch gains the
same target. Track size stays compact. Existing action, state, default and
persistence semantics are unchanged, including the separate blue-light retry
path. Independent review accepted the exact candidate after isolated keyboard,
patch-parity, focus, narrow/wide and 200%-text checks; physical touch, assistive
technology and production persistence remain unverified. No new storage, API,
provider or C4 boundary was introduced. The separately authorized 1.1.37 release is recorded above.

## General settings switch accessibility — released in 1.1.38

Fit to Screen, Split Portrait Display, Align with Time of Day and Auto IP
Geolocation now use labelled native switches, keyboard focus and 44px targets
without changing their existing action or policy. General section headings wrap
at enlarged text sizes. Unrelated equivalent location snapshots no longer erase
an unsent manual-coordinate draft; a genuine changed location can still replace
all fields, so this is not stale-response or concurrent-edit protection.
Independent review and isolated synthetic PATCH tests accepted the exact source;
provider behavior, production persistence, physical touch and assistive technology
remain unverified. No new storage, API or C4 boundary was introduced. Source
acceptance was followed by the separately authorized 1.1.38 release.

## Manual location form accessibility — released in 1.1.39

Five existing manual-location fields now have associated labels, visible keyboard
focus and 44px targets. Existing coordinate ranges are described nonvisually and
paired fields reflow at enlarged text sizes. Existing validation, alerts, payload,
provider and persistence behavior are unchanged. Independent review accepted the
exact candidate after isolated keyboard, validation, reflow and intercepted PATCH
checks. Real provider/persistence behavior, physical touch, assistive technology
and exact coordinate boundary values remain unverified. Released in 1.1.39;
no new API, storage or C4 boundary is implied.

## Implementation Companion

For the code-shaping program that supports this roadmap, see [FUNCTIONAL_REFACTOR_ROADMAP.md](./FUNCTIONAL_REFACTOR_ROADMAP.md).

- Use this product roadmap for platform direction, phase goals, and acceptance criteria.
- Use the functional refactor roadmap for the ordered engineering cleanup sequence, coding philosophy, and transport/domain refactor plan.
- Treat the functional refactor roadmap as a supporting Phase 1 implementation track inside this roadmap, not as a separate product roadmap with its own platform phases.

## Living roadmap operation

Apply [roadmap and complexity discipline](./CONVENTIONS.md#roadmap-and-complexity-discipline) to feedback, discoveries, task selection and acceptance. Beads contains only selected executable work, not this whole roadmap. Guide/checkpoint consolidation is accepted; keep current engineering work in the companion rather than adding another status narrative. Product priorities and existing deferrals remain unchanged.

The five additional Step6 contract boundaries are accepted at source/test level; the companion owns the current counts and remaining seam. Review sharpened the raw-versus-canonical data and effect/spread contracts without changing runtime behavior. Phase1 remains open. The real dependency queue now avoids routine execution-note mirroring, but lease gaps and unmeasured net savings keep unattended/concurrent orchestration unqualified; no new controller or product scope is authorized.

### Architecture review — Epic M1-E2 detail

**Epic A1: simplify boundaries without architectural ceremony.** As Lumina evolves,
Alex and maintainers need domain rules and effects to be understandable, testable
and changeable without adding accidental complexity. Use DDD and hexagonal ideas
selectively: preserve the functional core/effect shell and modular monolith, and
build on the accepted AR-1–AR-5 bridge and existing C4 model, not a new framework.

**Epic outcome: A1-S1 -S4 accepted at the source/documentation boundary.** Independent review verified the source-grounded boundary map, bounded comparisons, and decision sequence. This does not authorize a release or establish production persistence, restart, network, or provider behavior. M1's other epics and physical-TV evidence remain open.

- **A1-S1 — Current reality:** As a maintainer, I can trace actual ownership,
  dependencies and effects across UI, domain, transport and persistence, including
  the existing architecture model and engineering checkpoint, so the review does
  not rediscover or mislabel accepted work. Distinguish observed source from target.
- **A1-S2 — Invariants and seams:** As a maintainer, I can locate rules and assess
  responsibility boundaries using recent feed-selection and consent-revision work
  as examples, including cross-transport ordering and failure behavior. Identify
  duplication or coupling only where source evidence demonstrates it.
- **A1-S3 — Evaluate trade-offs:** As Alex, I can compare two or three bounded
  candidate improvements and a no-change option, with benefits, costs, dependencies,
  behavior/compatibility risks, tests and what each removes as well as adds. Reject
  speculative ports, services, wrappers, trackers and abstractions without payoff.
- **A1-S4 — Sequence and reconcile:** As roadmap owner, I can group justified
  follow-on stories into coherent milestones with readiness, acceptance and real
  dependencies, update existing roadmap/engineering references without duplication,
  and explicitly defer anything not supported by evidence or selected authority.

**Definition of ready:** current project rules, roadmap, existing architecture/C4
and engineering checkpoint inspected; authoritative checkout and applicable scope
verified; examples and evaluation criteria identified. This epic is an investigation,
not permission to modify application behavior or publish a release.
**Acceptance:** source-backed observations and limitations, explicit no-change
comparison, prioritized candidates with removal/cost/risk and test evidence, and
roadmap reconciliation. Existing state, service, contracts and behavior remain
unchanged; update modeled views only if an actual boundary change warrants it.

#### Source-grounded architecture review — in progress

At source baseline `247123d`, the existing C4 record remains the starting map:
`App.jsx` projects socket snapshots, client selectors calculate category choices,
API helpers interpret requests, routes/socket adapters decode, and the dispatcher
applies state and interprets effects. The dispatcher is an effectful shell, not a
pure domain merely because of its path. A category change uses REST with socket
fallback only for 404; HTTP and socket decoders have deliberately different input
rules. Consent has a boot-scoped revision advanced for guarded and unconditional
intents; it fences stale *conditional* requests, not old unconditional clients.
Neither file names nor a static import graph establish purity or transactionality.

**Trace and checkpoint reconciliation (local source `9bd455b`):**
- Category UI intent is normalized by [`categorySelection.js`](client/src/state/categorySelection.js), passed through [`luminaClient.js`](client/src/api/luminaClient.js), then decoded by the server route/command and reduced by [`reducer.js`](server/domain/reducer.js). REST 404-only fallback is not a blanket transport equivalence claim.
- Consent is coordinated by [`useFallbackConsent.js`](client/src/hooks/useFallbackConsent.js), owned and merged in [`App.jsx`](client/src/App.jsx), guarded by [`routes.js`](server/routes.js), and revisioned by the effectful [`dispatch.js`](server/domain/dispatch.js). The actual-server guarded and legacy-intent checks live in [`app.test.js`](server/app.test.js); real browser scenarios live in [`test_slideshow.js`](test_slideshow.js). The guard fences stale conditional intents, not future unconditional legacy writes.
- [`docs/architecture/README.md`](docs/architecture/README.md) describes the existing AR bridge and curation's special commit-before-memory behavior; the [engineering checkpoint](FUNCTIONAL_REFACTOR_ROADMAP.md#architecture-bridge--2026-11-24) owns its detailed implementation sequence. This review does not supersede that checkpoint, close its open work, or imply all dispatcher effects share curation's guarantees.
- A broader protocol rejecting unconditional legacy writes could strengthen consent ordering, but breaks old-client compatibility and requires an explicit migration decision; the narrow shared guarded workflow avoids a new abstraction while retaining that limitation. A no-change choice has the least migration cost but leaves the previously observed current-remote asymmetry. Any future protocol change needs old/new client and delayed-write tests, a rollout/rollback plan, and explicit compatibility acceptance.

**Effect and ordering trace, inspected at local HEAD `38add88`:**
- **Feed selection:** Dashboard computes a serialized canonical selection with
  [feed mutations](client/src/state/feedMutations.js) and
  [category selection](client/src/state/categorySelection.js);
  [the HTTP adapter](client/src/api/luminaClient.js) POSTs to
  [the category route](server/routes.js), falling back to `change-category`
  **only** after an HTTP 404. [HTTP and socket decoders](server/domain/commands.js)
  differ: HTTP accepts string or joined array, while the socket accepts a
  nonblank string. Both dispatch `select-categories`; the
  [reducer](server/domain/reducer.js) normalizes against known collections,
  updates playback and cursors, and requests photo reselection and events.
  Selection does not request a reducer persistence effect. However, the
  [application composition](server/app.js) injects the
  [active-category dispatcher](server/config/activeCategories.js) into REST and
  Socket paths: after successful manual dispatch it saves `active_categories.json`
  by same-directory rename; startup loads and normalizes it against available
  collections. The scheduler uses the unwrapped dispatcher, so its activations
  do not replace the saved manual baseline. The application catches and logs save
  failures, so a successful broadcast or response is not proof of durable save.
  [run-tests.js](run-tests.js) covers normalization, fake-filesystem persistence
  and the dispatcher wrapper; app fixture tests stub that wrapper. [Snapshot projection](server/domain/snapshot.js)
  maps selection back to the legacy `currentCategory` string. The browser fixture
  in [test_slideshow.js](test_slideshow.js) checks keyboard/selection payload,
  404 socket fallback and no socket fallback on 500; [test_client_state.js](test_client_state.js)
  exercises the adapter and dispatch harness. Those checks do not establish
  global ordering across clients, server restart persistence, or safe retry after
  a response is lost. A 404 invokes socket fallback, while a 500 or ambiguous
  network failure propagates: no fallback is evidence of avoiding a duplicate,
  not proof the server did not already apply a request.
- **Fallback consent:** [App](client/src/App.jsx) owns socket freshness and
  revision-aware merging; [the shared hook](client/src/hooks/useFallbackConsent.js)
  records pending/uncertain state in tab session storage and sends a revision-
  guarded HTTP intent. [The route](server/routes.js) checks revision before
  starting the dispatcher without an intervening await; [dispatch](server/domain/dispatch.js)
  advances the boot-scoped revision synchronously for all consent patch intents,
  including legacy no-op revokes. A stale guarded enable following such a revoke
  returns 409; an unconditional later legacy enable remains permitted.
  [The reducer](server/domain/reducer.js) describes persistence and state-sync
  for a changed generic patch; the dispatcher applies memory before awaiting
  effects, then emits events. [The writer](server/config/collections.js) normally
  catches write errors unless strict mode is selected. The
  [collections codec](server/config/collectionsCodec.js) projects selected
  persisted fields but does not explicitly encode consent or current category;
  inspect preservation behavior before inferring restart semantics. A 200 or a
  fixture's in-memory observation is not proof of durable consent across restart.
  [Actual-server tests](server/app.test.js) cover 409, boot epochs, concurrent
  conditional intent and guard-disabled negative control; the browser suite
  covers a server-applied response dropped before delivery, reload and explicit
  revoke. It does not establish real network loss or provider transfers.
- **Ordering is not a universal transaction:** [dispatch](server/domain/dispatch.js)
  documents apply-memory, await effects, emit events, without rollback on effect
  failure. Curation's synchronous commit-first exception is separate; do not
  generalize it to feed or consent. Independent current-source confirmation of
  exact persistence and real-world rollout remains a prerequisite for stronger
  claims.

**Comparable option: legacy consent protocol migration, deferred.** Benefit:
if all writers must provide revisions, a delayed unconditional legacy enable can
no longer override a newer revoke. Removal: eliminate the unconditional consent
write path *after* compatible clients have migrated, not merely wrap it in a new
interface. Added cost: capability/version negotiation, inventory of socket and
REST clients, staged rollout, observable compatibility and documented rollback;
old clients otherwise lose consent control. Risks: mixed-version rejection,
offline intents and rollback reintroducing unsafe writes; no universal atomicity
or durable-revocation claim follows automatically. Dependency: the current
source-only guarded seam is accepted and a separate explicit compatibility and
deployment decision is made. Qualification: real HTTP/socket old/new client
matrix, concurrent and delayed intents, lost acknowledgements, restart/epoch and
rollback checks with negative controls, then independent exact-change review.
Unlike doing nothing it changes the wire contract; unlike the shared current-client
seam it addresses legacy writers but incurs a potentially breaking migration.
This is an uncommissioned follow-on, not permission to reject existing clients.

**Sequence and ownership:** first finish source/test review of the current guarded
client seam; next trace and measure a concrete failing category parity case before
considering unification; consider legacy protocol migration only after compatibility
inventory and an explicit rollout choice. Retain the engineering companion's
[Step 6 checkpoint](FUNCTIONAL_REFACTOR_ROADMAP.md#step-6-prepare-the-codebase-for-typescript-without-a-premature-rewrite)
as owner of its existing technical sequence, and keep product outcomes in this
roadmap. A1-S1 -S4 received independent source/documentation review; this does not accept M1, whose other epic outcomes remain open.

Comparison (independently reviewed at source/documentation boundary):

1. **Keep the current boundaries (no change).** Lowest migration and compatibility
   cost; retains well-tested C4/AR bridge. At baseline 247123d/live 1.1.54 this left the remote consent asymmetry; 1.1.55 now includes the guarded-client change.
2. **First, share the existing guarded consent workflow with the remote control.**
   Candidate: extract only the already-needed Dashboard consent coordination into
   a small shared client seam, remove duplicate control logic rather than introduce
   a generic port framework, and preserve revision-aware state merging and explicit
   revoke. Costs include lifecycle/storage/focus handling and a longer-lived legacy
   protocol boundary. Tests must cover real server ordering and actual remote UI,
   including late/lost responses; old unconditional clients remain a limitation.
   Design is provisional, not a claim that extraction alone is safe.
3. **Defer category or dispatcher unification until a demonstrated mismatch.**
   Existing category helpers and transport adapters are useful seams; a common
   domain package could eliminate duplicate logic only if a representative failing
   parity case proves the benefit. It could also erase intentional HTTP/socket
   differences. Likewise, forcing curation's commit-before-memory semantics onto
   generic dispatcher effects would change established failure behavior. Retain
   tests and compare no-change rather than adding ports, a DI container or universal
   transaction/repository machinery. Qualify any later proposal against original
   transports, compatibility, durable effects and negative controls.

The guarded consent source slice is committed in `9bd455b`, with applied-response-loss coverage in `38add88`; both are deployed in 1.1.55. The architecture review is accepted at the source/documentation boundary; the performance/physical-TV outcomes and full M1 remain open.

### Readable functional code - Epic M1-E4

**Origin:** Alex reviewed [CODE_SPOTLIGHT.md](CODE_SPOTLIGHT.md) and asked us
to consider readability, starting with `projectObservedIndoorSparkline` and
other concrete examples. Functional boundaries are not enough if a reader must
decode dense predicates, numeric constants and rendering details at once. Build
on the accepted [architecture review](#architecture-review--epic-m1-e2-detail)
and [engineering checkpoint](FUNCTIONAL_REFACTOR_ROADMAP.md#step-6-prepare-the-codebase-for-typescript-without-a-premature-rewrite);
do not create a competing refactor roadmap.

**Outcome:** selected code communicates its domain story more clearly while
preserving behavior and reducing or justifying complexity. Small pure helpers
are welcome when they name real decisions; needless indirection, new frameworks
and a repository-wide rewrite are not.

- **R1-S1 - Characterize the spotlight projection.** Inspect
  [environmentHistory.js](client/src/state/environmentHistory.js), especially
  `projectObservedIndoorSparkline` and public `projectIndoorSparkline`.
  Map response/context validation, freshness, sample gaps, independent scales,
  geometry and accessible summary; capture input/output and edge-case contracts.
  The public wrapper also retains compatible previous history, so the inner
  function alone is not the complete behavior. Investigate the open indoor
  refresh browser-test failure before attributing it to readability.
- **R1-S2 - Inventory and prioritize concrete hotspots.** Examine domain,
  transport and effect code with source anchors, reader friction, risks and
  existing tests; compare no-change against expected clarity, removed complexity,
  helper count and churn. Initial independently inspected leads:
  `updateIndoorEnvironment` in the same module (frontier and retained-history
  precedence); [photoCuration.js](server/domain/photoCuration.js) (ownership,
  conflict and idempotent retry); [collectionsCodec.js](server/config/collectionsCodec.js)
  `commitPhotoCuration` (commit-before-memory and uncertain-rename recovery);
  and [sentiment.js](server/services/sentiment.js) RSS title parsing (lexical
  and namespace guards). These are investigation candidates, not established
  defects. High-risk persistence and parser changes require separate selection;
  never rewrite for line length or style alone.
- **R1-S3 - Improve selected seams incrementally.** Select independently
  justified bounded changes. Preserve stale/error/missing precedence, finite
  numbers and timestamps, device/source/location fencing, sample order and gaps,
  scale bounds, geometry, units, input immutability and accessible summaries.
  Preserve evaluation order, failures and transport/effect contracts elsewhere:
  e.g. curation ownership, conflict and identical retry, preservation of unrelated
  fields/private metadata, and exact file bytes only on existing no-write paths; RSS
  namespace, CDATA, DTD rejection, depth and cold/retained behavior. Use existing
  and new characterization, malformed-input, parity and browser tests as
  appropriate; independently review the exact candidate. No dependency,
  production change or deployment is implied merely by this roadmap entry.
- **R1-S4 - Calibrate the spotlight.** Reassess
  [CODE_SPOTLIGHT.md](CODE_SPOTLIGHT.md) against current source and tests:
  explain what merits praise and what hinders comprehension. The named public
  chart function and browser test line links currently point to different code;
  repair references with source evidence. Keep existing monthly ownership; add
  no new tracker, recurring job or artificial model to enforce style.

**Work in progress (2026-12-02):** Committed changes included in release 1.1.56 characterize chart boundaries
and gap labels and simplify the chart series projection and curation decision.
Independent source reviews found no concrete defect in those scoped changes; focused tests passed against both baseline and
candidate. The chart source diff adds 56 lines and removes 29; the curation source
adds 7 and removes 4. These counts describe churn, not proof of reduced overall
complexity: chart geometry moved into a helper and warrants careful
readability assessment. RSS parser changes were not justified by the available
evidence. The spotlight was corrected and independently source-reviewed (reviewed SHA-256
`5bc34a28f8fe5e200118c79108d59e1b775448338a32e35356f3b78f3a376975`;
review receipt: `.agents/instruction-archives/refresh-oracle-repair/implementation_plan.md`).
The review was source-only, not browser qualification. Its documentation diff
adds 11 lines and removes 9. The combined non-browser suite
passed 508 tests with one skipped on the then-current candidate. At test revision `b9c28d9`, the ordinary full browser suite passed with the
established 200 ms test-clock lead and a verified 40% CPU scope, including
indoor polish and refresh. A new render-state wait addresses a plausible test
race without changing chart assertions; the earlier intermittent failure remains
unexplained and this pass does not establish that it is fixed. The source changes
are deployed, but the epic, its milestone, and physical-display behavior are not
accepted by these checks.

A bounded pure-function comparison against the actual pre-refactor Git parents
matched complete chart output and preserved inputs in 256 fictional cases covering
unit, gaps, missing metrics, stale/future time and location. An altered gap
threshold differed in 16 cases. The curation decision matched its actual
pre-refactor parent in 72 fictional editable/owner/revision/row/patch combinations;
a disabled editable guard differed in 12. These are sampled parity checks, not a
proof over all inputs, real persistence, provider behavior or an independent review.

**Readiness:** verify active source and test baseline, understand the open
browser failure, and select a bounded seam with a before/after oracle.
**Acceptance:** source-linked inventory and trade-offs; for each chosen change,
behavior-parity and failure-path evidence, measured removal/addition and exact
independent review. Update spotlight and roadmap status without claiming all
code is clean or M1 complete. Physical display, assistive technology and live
persistence require separate evidence.

### Cross-client fallback consent — M4-E1

**Story:** As an operator changing permission to send photos to a fallback
provider, I need the current remote Settings control to reject a stale change and
make an uncertain result recoverable, so a delayed enable cannot silently undo
my later revoke. The 1.1.54 Dashboard used revision-guarded consent while the
remote Settings control used an unconditional state patch. Release 1.1.55
shares the guarded flow with the remote. An isolated actual-server
fixture confirmed that an unconditional late enable after a revoke is applied;
the remote UI race and any actual provider transfer have not been demonstrated.
Existing unconditional old-client compatibility remains a separately stated limit.

**Ready:** trace current remote UI, fresh snapshot ordering, actual server guard,
legacy clients and failure/recovery behavior; agree a bounded design preserving
explicit revoke and no unsafe automatic retry. **Acceptance:** exercise current
remote UI and actual guarded server under delayed request, stale revision, offline,
lost response and cross-client revoke/enable orderings with meaningful negative
controls; preserve explicit uncertainty, keyboard/accessibility and compatibility
contracts. Test isolated fixtures without real provider/photo writes; document
remaining old-client limits. Independently review the exact candidate. Source,
live deployment and real provider behavior are separate acceptance boundaries.
Source/test status: implemented in `9bd455b`, with independent source
review and the isolated test evidence above. Full story acceptance remains subject
to checking the exact contract against the fixture and review evidence. It is
pushed and deployed in 1.1.55; legacy unconditional clients retain their ordering
limitation. No generic consent framework or migration is implied.

**Living roadmap rule:** This file is the canonical product roadmap. Continually
incorporate Alex’s ad hoc suggestions and material development insights as epics
and outcome-oriented stories, group related stories into meaningful milestones,
and revise readiness, sequencing and acceptance as evidence changes. Avoid duplicate
stories; link supporting engineering evidence and keep execution trackers limited to
selected work. Roadmap capture alone does not commission implementation.

### Concrete complexity-reduction actions — 2026-11-23

These are bounded maintenance outcomes, not a new platform phase or a mandate to
rewrite the application. The current engineering result and next selected action live in the companion's
single Step 6 checkpoint. Materialize a maintenance action in Beads only when selected.

| Action | Deliverable and acceptance | Order |
| --- | --- | --- |
| **Shorten the agent guide** | Remove the accumulated per-helper migration history from `AGENTS.md`, retaining the full standing prompt, architecture and operational contracts plus one link to the current engineering checkpoint. Preserve unique rationale in the existing developer journal and an exact original archive. Aim for a guide at most 20 KiB; verify no capability or accepted requirement was lost. | Guide consolidated to18,858bytes with prompt/rationale preservation verified. |
| **Keep one current engineering checkpoint** | Consolidate competing current/next-seam paragraphs in this roadmap, the companion and the guide. The companion owns one concise current Step 6 result/next action; other documents link to it. Label older diagnostic/tooling audits as history. Verify current tests/counts and deferrals agree, without duplicating a Beads checklist. | Canonical checkpoint consolidation complete; dependent implementation proceeds through Beads. |
| **Reduce the test-runner hotspot selectively** | Extract the coherent `runClientStateTests` group from the large `run-tests.js` into a domain-owned test module, reusing the existing assertion/log interface and entrypoint. Preserve assertions, execution order, failure exit and runtime. No second framework, duplicated runner or broad test rewrite. | Accepted: group body byte-exact, shared runner 1,111 lines shorter, same930pass-line inventory/order and verified failure exit. No new framework. |
| **Keep or retire the tracker on evidence** | This slice observed ready → claim → implementation close → dependent acceptance readiness, with stable task/evidence references. Retain narrow opt-in; manual task translation and short claim-lease renewal remain costs, not an unattended/concurrent-safety proof. No measured productivity uplift. Reassess after the next selected slice; add no dashboard, synchronizer or scheduler to justify the tool. | Queue-first two-outcome trial accepted: one import/two atomic selections, zero between-outcome full-roadmap context reloads.17total tracker calls include5custody updates/3renewals; the older14-call slice is not equivalent. Selection/context are simpler, net time/token/quality savings unproved. Keep narrow opt-in and status-neutral execution links; no new monitor. |
| **Use source-grounded architecture to remove coupling** | Current/target C4 model and concrete AR-1–AR-5 acceptance/removal criteria are in the [engineering bridge](./FUNCTIONAL_REFACTOR_ROADMAP.md#architecture-bridge--2026-11-24). Keep the same daemon/state/stores; begin with the observed legacy back-reference, not a framework rewrite. At milestone closeout and periodic layer reviews, check the current C4 view against source and follow the [C4 maintenance procedure](./docs/architecture/README.md#maintain-and-validate-without-another-service) when modeled boundaries change. | Audit and bounded AR-1–AR-5 bridge accepted and qualified in1.0.3; the companion owns exact evidence, remaining coverage and next selection. |

**Factory reuse audit — 2026-11-26:** the comments exercise exposed repeated
manual candidate hashing and scattered operating guidance. A small repository
[candidate-evidence helper](./docs/DEVELOPMENT_EVIDENCE.md) now binds real working
inputs and explicit artifacts without a new test framework/controller. Planning
must front-load the normal user journey, every shared/rollback writer, compiler
reachability and an integrated durable oracle. Independent review remains at
coherent risk boundaries; unchanged checks and grounded briefs are reused, not
rerun/reloaded per commit or turn. This improves repeatability, not demonstrated
throughput. Existing strict/physical/security deferrals remain open. That audit
did not implement folding; the subsequent curation milestone below accepts it
at source level, followed by the separately authorized1.1.1 release.

The existing state-path gauge includes client modules and fixture/persistence
paths; it is not evidence of 24 unnecessary ledgers. Inspect a touched persistence
path before changing it, and remove only demonstrated duplicate state. Review
new state/dependencies/wrappers and instruction growth in every accepted diff.

## Execution Status

Phase 1 remains in progress. The REST-first control/job migration and functional
companion Steps1–5 are accepted; Step6 contract readiness remains incomplete.
The single current engineering checkpoint, measured diagnostics and next seam
are in [the companion](./FUNCTIONAL_REFACTOR_ROADMAP.md#step-6-prepare-the-codebase-for-typescript-without-a-premature-rewrite).

The reported physical-TV pointer regression remains open. Isolated built-client
coverage and a correct kiosk launch are not physical-TV acceptance. Product
features, priorities and deferrals below remain authoritative; historical
per-helper implementation narratives are in [the developer journal](./DEVELOPER_LOG.md#historical-roadmap-checkpoints--2026-11-23), not another task queue.

### Photo timestamp foundation (2026-07-31)

- Done: newly accepted crawler photos receive a canonical per-photo `addedAt`
  ISO timestamp.
- Done: persisted photo timestamps are normalized and malformed values are
  discarded without inventing dates for legacy photos.
- Done: legacy snapshot-level `lastUpdated` and `lastFeedUpdated` fields remain
  separate from per-photo acquisition timestamps.
- Done: `addedAt` drives the tested age-retention policy. Legacy photos without
  `addedAt` remain exempt from age-based pruning; any backfill policy remains a
  separate decision.

### Pool lifecycle controls (2026-07-31)

- Done: the Image Feeds admin surface now exposes per-pool retention days and
  maximum photo count controls through the shared pool REST command path.
- Recrawls prune dated, non-loved photos past the configured age. Missing or
  invalid dates exempt age only; size capping can still remove those photos.
  Loved photos are protected. Ordinary crawls preserve a curated prefix and
  publish capped candidates only on growth, so size is not a hard current limit.
- Released in1.1.1: prospective size-target timing and save/retry feedback are
  explained; see the accepted lifecycle milestone below. Immediate destructive
  cleanup/impact preview and legacy-date backfill remain separately scoped.

### Scheduled pool activation (2026-08-18)

- Done: pools can be assigned recurring daily local-time activation windows,
  including overnight windows such as 22:00–06:00.
- Done: overlapping schedules resolve deterministically by explicit priority,
  with category-name ordering as the stable tie-breaker.
- Done: scheduled activation uses the shared category-selection command path,
  persists with the existing pool policy snapshot, and restores the previous
  selection when the active window ends.
- Done: manual category selection temporarily overrides an active schedule
  until the next schedule boundary.
- Next: consider weekday filters, exceptions, and a configurable timezone only
  if recurring daily host-local schedules prove insufficient.

Implementation note (2026-07-22): the latest Step 4 slices route simple, photo, feed, pool, playback, and `patch-state` commands through one reusable indexed interpreter with explicit `now`/`rng` environment adapters, centralize feed/pool reducer option resolution, and capture the dispatcher effect interpreter once before its promise-reduce sequence. Unsupported and inherited object keys, plus unhandled effects, remain unchanged/no-op boundaries.

## Architectural Rule

Lumina should continue moving toward one stable integration boundary:

- The backend REST API is the primary control surface for both the local app and the future public-sharing service.
- Socket.IO should shrink to live sync, push notifications, TV viewport/reporting, and low-latency playback events.
- The codebase should keep moving toward a functional core / imperative shell split with pure reducers, selectors, codecs, and transport adapters.

## Optional Feature Candidates

### Minimal display mode

The feasibility work in [docs/MINIMAL_MODE_FEASIBILITY_PLAN.md](./docs/MINIMAL_MODE_FEASIBILITY_PLAN.md)
describes a possible optional low-power TV presentation runtime. It is not a
committed phase or a replacement for Chromium: it should remain behind an
explicit feature flag and proceed only if a real-host presenter spike proves
measurable CPU/memory savings, visual sufficiency, and reliable recovery. The
canonical state, selectors, metadata, and persistence layers should remain
shared if this feature is pursued.

### Beautiful Code Spotlight — monthly documentation upkeep

Refresh the [Code Spotlight](CODE_SPOTLIGHT.md) roughly monthly without waiting
for a reminder from Alex. Select a fresh example of clear, maintainable
functional or declarative code; cite its source revision and relevant tests,
explain the tradeoff, and retain the prior selection in the review log. The
native monthly job updates the document itself. Coordinate with the current
writer; the job does not change application behavior, deploy, or push.

Optional AI prompt design and admin/TV presentation remain deferred. No new
runtime service, selection database or application scheduler is needed.

## Current Baseline

The codebase already contains part of this direction, but Phase 1 is not complete yet.

- `server/routes.js` exposes REST endpoints for state, photos, pools, weather, and screensaver control.
- `server/domain/` already holds shared command decoding, reducers, selectors, and snapshot logic used by both REST and Socket.IO for part of the mutation surface.
- `client/src/hooks/useLuminaActions.js` is now REST-first for remote photo controls, durable state/settings controls, and category/pool/feed-config operator actions.
- `server/sockets.js` now acts as a thin transport adapter over shared command listeners, while the optional mixed-version fallback business logic lives separately in `server/socketLegacyCompatibility.js`.
- The live socket layer still intentionally owns connection lifecycle, viewport/reporting telemetry, transient push updates, and the on-demand Google Photos signed-URL refresh helper.
- Source-specific metadata persistence now exists for Google Photos, which reinforces the broader rule that metadata should live at the correct source boundary and then be projected back into the live snapshot.

## Phase 1

Goal: make Lumina locally coherent, transport-clean, and ready for richer metadata and external consumers.

### REST-first core

- Finish the REST-first interaction model.
- Frontend reads state from REST snapshots and writes state through REST mutations by default.
- Keep Socket.IO for `state-sync`, playback push events, TV viewport/reporting, and real-time status only.
- Replace socket-centric action helpers with a typed frontend API client plus a thinner live-sync layer.
- Accepted REST-first milestones (history):
  - Step 1 complete: remote photo-control mutations use REST by default.
  - Step 2 complete: remote durable state/settings mutations use REST by default.
  - Step 3 complete: categories, pools, and feed-config mutations now use REST endpoints and shared domain commands by default.
  - Step 4 complete: manual recrawls are queued through REST-first async jobs with socket-pushed progress/status events.
  - Step 5 complete: manual vision-analysis runs are queued through REST-first async jobs with socket-pushed progress/status events.
  - Current engineering work and acceptance live only in [the companion checkpoint](./FUNCTIONAL_REFACTOR_ROADMAP.md#step-6-prepare-the-codebase-for-typescript-without-a-premature-rewrite); the accepted milestones above are not another current queue.
  - Picker identity hardening follow-up: choose a canonical-id policy before changing union matching. Cached deduplication trims comparison keys, but removal/upsert lookup uses raw ids; padded/numeric cached ids can coexist with equivalent incoming rows and earlier padded duplicates can hide an exact match. Preserve metadata and migration behavior through a separately scoped correction.
  - Cached metadata hardening follow-up: choose normalization/write atomicity and metadata validation explicitly; normalization can persist before invalid inputs fail, !== treats NaN and equal-looking objects as changes, and returned unvalidated values may normalize differently on reread. Keep policy changes separate from contract work.
  - Live metadata hardening follow-up: decide identifier normalization and atomicity separately; decoded input ids and row ids trim differently, truthy row ids bypass URLs, and active-frame failures can leave committed list/field updates. Accessor effects are not rolled back.
  - Security follow-up: validate media ids and enforce media-directory containment before filesystem access in the media proxy and background download paths; path construction alone does not provide that guarantee. Track this separately from behavior-preserving contracts.
    **SOURCE ACCEPTED2026-11-26 after independent review:** reject unknown or
    path-bearing IDs before cache/network access; confine proxy reads and
    background writes to the configured media directory. Preserve valid opaque
    IDs/current data without identity migration. Reject symlink/nonregular/
    multiply-linked targets and observed root symlinks, use no-follow descriptors
    at I/O, and isolate invalid downloader items so later valid items recover.
    Qualify actual HTTP/service/downloader paths with outside sentinels and
    boundary-disabled negative controls. Configured directory ancestry is
    trusted against concurrent local replacement; no general filesystem sandbox,
    identity/schema migration, new retry framework or unrelated security sweep.
    Read-only compatibility inventory: all3515cached IDs fit the opaque grammar;
    2049current files are regular/single-link, and the media root is not a link.
    Actual HTTP/service/downloader sentinels and disabled-boundary controls pass;
    independent review accepts35media cases plus4additional FIFO/hardlink/root
    probes. Full957shared assertions/297native cases and lint pass.
    configured strict debt203/expanded893 unchanged, direct service debt36→35.
    Configured ancestry replacement by local code stays excluded; no claim of
    hostile same-user isolation. No identity migration or transactional cache
    promise. Source acceptance itself was source-only; the separately authorized
    1.1.2 rollout is recorded above. No broader security or next-sprint work is
    selected automatically.
  - Media retrieval hardening follow-up: choose bounded network/decoding failure recovery, refreshed-token reuse, consistent empty-byte handling, validated MIME values, and thrown-value normalization explicitly. Current retries retain the original token/hint, and prior cache/byte writes survive later failures; keep policy changes separate from contract-only work.
  - Step 6 acceptance audit (2026-10-25): the shared Effect vocabulary now includes the already-emitted/handled `refresh-active-feed`; four regressions cover vocabulary parity, payload/result aliases, absent adapters, and rejected refresh ordering. Core contracts remain incomplete; this is not a TypeScript compilation claim or Phase 1 closeout.
  - Done: Step 6 reducer/dispatcher execution and result contracts are explicit, with seven regressions and no executable production changes. Defaults, identity, ordered effects, and pre-effect snapshots remain unchanged.
  - Done: all exported domain selectors have explicit shared-shape contracts, with ten regressions preserving pool balance, time/random injection, aliases, immutable projections, and existing defaults. No executable production change or export added.
  - Done: Step 6 now documents all 25 command payload variants, nullable decoder results, ten discriminated effects, and dispatcher dependencies/public methods. Ten regressions preserve pass-through fields, aliases, ordered effects, optional adapters, and failure boundaries without executable production changes.
  - Current Step 6 evidence and next contract seam live in the [companion checkpoint](./FUNCTIONAL_REFACTOR_ROADMAP.md#step-6-prepare-the-codebase-for-typescript-without-a-premature-rewrite); strict compilation is measured and remains nonzero. Older audit statements are historical, not the current tooling inventory.

### Shared domain flow

- Route every user-visible mutation through shared command decoding plus reducer/dispatcher logic.
- Remove legacy route/socket branches that still mutate state directly, except for host-IO-specific plumbing.
- Keep transport-parity tests so REST and Socket.IO adapters continue to produce the same command semantics during the migration window.
- The ordered cleanup sequence for this Phase 1 implementation workstream lives in [FUNCTIONAL_REFACTOR_ROADMAP.md](./FUNCTIONAL_REFACTOR_ROADMAP.md); its step numbering is local to that companion artifact.

### Selected milestone: private photo comments — 2026-11-25

**Accepted; released in 1.1.0 on 2026-11-26.** Delivered a complete local curation workflow, not a single small
roadmap step: (1) stable comment identity and durable private metadata;
(2) validated shared command/REST access; (3) accessible admin create/read/edit/
clear controls beside ratings; (4) integrated refresh, reconstruction and privacy
qualification. All four outcomes and the assembled workflow are independently
accepted. Initial source-only acceptance was followed by a separately authorized
build and native service promotion.

**Design decisions:** one comment per image across pools, independent of ratings,
captions and AI text. Google proxy media IDs survive signed-URL refresh; other
images use exact stored URLs (no guessed URL canonicalization or pool-identity
migration). Keep a versioned private dictionary in the existing collection
snapshot, outside photo rows and normal REST/Socket/TV snapshots. Plain text,
2,000-code-unit limit, empty text clears. The existing trusted-local admin API is
the access boundary, not newly introduced user authentication or encryption.
Retain orphaned comments without destructive pruning; changed public URLs need a
future explicit identity migration. Supported refresh/dedup/save paths must retain
comments. Source-only: no deployment, live data edits or public sharing.

**Storage review insight:** protecting only comment edits is insufficient when
normal collection saves and historical startup deduplication share the same file.
The remaining writers must use atomic replacement; partial-write/rename failures retain the
previous readable document. Restart qualification must inspect the stored file,
with legacy duplicates seeded after earlier deduplicating serializers, not merely
check normalized memory. Generated identity keys must round-trip through the
private codec, including encoded delimiters and line terminators. Direct-module
checking supplements a baseline checker that has not yet imported new modules.

**Access/editor decisions:** private storage identity is stable, but the admin API
authorizes only currently known curated/external photo URLs, not arbitrary
previews or guessed Google aliases. A current refreshed Google URL resolves the
same comment; removed photos retain annotations without exposing orphan lookup.
Keep drafts per selected photo inside the open admin tab, read before enabling
edits, and isolate delayed reads/saves across the two portrait selections. Failed
saves/clears retain the draft and report failure; navigating away/reloading does
not preserve unsaved drafts. No comment mutation emits normal state-sync.

**Acceptance and limits:** the [retained assembled regression](./server/services/photoComments.http.test.js)
covers the real command/API/store across offline crawl/save, persisted startup
cleanup, Google URL refresh and same-file HTTP application reconstruction. The
[headless journeys](./test_slideshow.js) include create/edit/clear/reload, failures,
portrait draft isolation and a fresh real Socket privacy receipt. Full tests, lint
and twenty browser journeys pass; independent review verified the repaired
disabled-cleanup oracle. Existing strict checking remains non-green, with five
newly reachable existing Google-cache diagnostics (177 core / 26 transitive).
Original source acceptance did not qualify production restart, full Google-service
recovery, physical-TV or hostile-client security. The subsequent 1.1.0 rollout
qualifies native restart, exact served assets, real admin reads/editor, Socket
privacy and retained collection/history data. Successful comment writes remain
qualified by isolated real-route/file and browser tests, not a live resave that
could overwrite a concurrent edit. Legacy writers discard the private section;
the release qualifies separate export and conflict-refusing merge into latest
legacy data with the actual old codec. It does not claim live downgrade or
off-host recovery. See [comment and rollback limits](./README.md#private-photo-comments).

**Future decisions, not this milestone:** public-URL identity migration, live
comment synchronization/conflict detection and persistent draft recovery should
be selected only when real operator needs justify their added state/complexity.
No automatic next milestone or task-specific reminder is commissioned.

### Photo comment editor: progressive disclosure — feedback 2026-11-26

**Released in1.1.1 from the accepted curation milestone below.**
Most images will never receive a comment. The always-visible large textarea in
the previous1.1.0 UI gave an occasional action too much space. The accepted disclosure
prioritizes photo browsing and ratings in the normal view.

- Collapse the editor by default behind a compact, discoverable "Add comment"
  control for an uncommented image; explicitly expand or roll it back up.
- For saved comments, show a compact existing-comment cue or short preview with
  a view/edit action. Distinguish unsaved drafts and failed saves without needing
  to leave the full editor open; do not mistake a failed read for no comment.
- Folding/unfolding must never save, clear or discard text. Preserve per-photo
  drafts and delayed-response isolation, including left/right portrait changes.
- Use a keyboard-operable disclosure with a clear expanded state and predictable
  focus. Verify touch targets and compact/narrow layouts as well as desktop.
- Acceptance: uncommented photos need no large editing area; existing comments
  remain discoverable; expand/edit/collapse/reopen retains the draft; saving,
  clearing, error recovery and portrait switching retain their existing behavior.
  Compare collapsed and expanded views for visual hierarchy and layout movement.

Prefer a small local disclosure over new settings, persistence or API state.
This feedback is implemented and qualified by the curation milestone below;
source acceptance does not commission deployment. See [interaction design guidance](./CONVENTIONS.md#interaction-design-and-progressive-disclosure).

### Direct Control: reclaim rating/comment space — feedback 2026-11-26

**Accepted, independently reviewed and released in 1.1.3.** User feedback on the released admin
Direct Control page: excessive empty space separates the rating numbers from
the divider immediately above "Add comment"; the separate "No comment" row
also consumes valuable vertical space for the usual, uncommented photo.
The earlier progressive-disclosure delivery above does not close this finding.
Built baseline measurement found64px between rating numbers and divider: the
card gap stacks with fieldset, section and disclosure margins. Use one local
curation spacing owner instead of compensating negative margins. The clean-empty
live region stays mounted but has no text, margin or height; loading/failure is
not absence. Desktop Direct Control also squeezed ten targets below44px; select
rating columns from the shared control's available width, not viewport width.
Scope excludes header redesign, new state/settings/API, identity changes and any
release/live-write work. Acceptance requires actual before/after built geometry
and retained meaningful cues, not just deleting the words "No comment".
The candidate measures64→8px rating/divider gap and83→45px clean comment section.
At320/375px the curation-through-navigation region is98px shorter; desktop saves
50px while correcting the formerly undersized rating targets. Following controls
rise114px mobile/66px desktop including removed outer margins. Both portrait sides
and expanded editors preserve the same improvements. Native disclosure/focus,
clean-empty, saved, dirty-clear, loading/saving/failure/retry and delayed-side
isolation pass isolated built checks. Old built "No comment" fails the new oracle.
These measurements qualify the card, not the deferred global header or physical
assistive/touch devices. Independent visual/behavior review accepted all18 paired
measurements and focused state/focus/container probes. Separately authorized
1.1.3 rollout and read-only live geometry checks subsequently passed; existing
admin pages load the new frontend after a normal refresh.

- Remove purposeless vertical space between rating controls and the comment
  divider/disclosure. Inspect actual computed layout before assigning a cause;
  do not merely hide content or shrink accessible hit targets.
- For a loaded, unchanged photo with no comment, show one compact "Add comment"
  affordance without a separate "No comment" row or reserved empty status area.
  Most photos have no comments: absence is the normal state, not a notification.
- Keep existing comments discoverable and preserve draft, unsaved, saving,
  failed-load and failed-save cues. Never treat a failed read as an empty comment.
  Expanding/collapsing must retain drafts and predictable keyboard focus.
- Acceptance: inspect built Direct Control at narrow/mobile and desktop widths,
  including left/right portrait selection, both collapsed and expanded. Compare
  before/after spacing and content visible without scrolling; ensure the empty
  state adds no redundant row. Retest comment edit/save/clear/error recovery,
  draft isolation and rating/reset; preserve keyboard/touch usability.
- Scope: compact the existing layout, not new settings, storage or API state.
  Check shared rating/comment styles for regressions in Image Feeds. Fixing this
  requires implementation and visual acceptance; roadmap capture is not a fix.

### Selected milestone: honest, low-friction photo curation — 2026-11-26

**Accepted, source only; not deployed or pushed.** Integrated canonical unrated metadata and explicit reset,
consistent honest ratings in both admin surfaces, and compact private comments.
Normal browsing/rating remains primary; folding is not the entire milestone.
New/missing scores become null, explicit legacy scores including 10 remain intact.
Unrated playback retains its current effective weight of 10; configurable policy
and legacy provenance/identity migration remain separate decisions. Broken photos
stay excluded even after a rating reset. Native controls and local drafts avoid
new persistence/settings. Acceptance spans real persistence/Google refresh and
built narrow/keyboard/portrait/error journeys, not only static screenshots.
Use the existing exact-candidate helper and coherent risk reviews; record actual
rework/reuse, not an assumed speedup. No deployment, push or automatic next sprint.

Data-boundary discovery: codec normalization alone does not update newly crawled
live rows. Canonical unrated admission now occurs before manual/daily feed merges;
acceptance inspects live/broadcast, durable and reconstructed representations.
Legacy explicit10 and invalid defined values remain unguessed and unchanged.

The UI candidate consolidates both rating surfaces, uses native per-photo comment
disclosure and keeps saved/draft/error cues visible when folded. Actual built
journeys combine comment save, rating/reset, durable persistence and reload;
portrait-side isolation and live Socket privacy remain required. No new setting,
controller or store is added. Narrow visual qualification also fixed the existing
curation navigation-row overflow. The global logo/view-switch header still
crowds at320px: capture a separate responsive-header follow-up, not a claim that
the entire admin has been redesigned. Physical touch/assistive-device acceptance,
configurable weighting and multi-client comment conflict handling remain outside
this source-only outcome.

Acceptance joins real route/store/Google and manual/daily ingestion evidence with
22built browser journeys, full regression/lint/build and independent adversarial
review. The final durable oracle observes4 on disk and fresh reconstruction
before reset-to-null and rejects a disabled writer. Strict177core/26transitive
debt remains; this is no strict-clean, live-device or rollout claim. All selected
outcomes close at the source boundary; no automatic next sprint or reminder.
The evidence/usage policy remains in [development evidence](./docs/DEVELOPMENT_EVIDENCE.md).

### Image Feeds interaction assessment — released in 1.1.10, 2026-11-27

Separately commissioned after1.1.9; source acceptance preceded the authorized1.1.10 rollout recorded above.
Built narrow/wide assessment prioritizes routine browse/curation over occasional
arrangement/setup. Persistent reorder bars consumed75px per collapsed card at
320px; saved CSS order disagreed with keyboard DOM order. The integrated change
puts arrangement behind a visible keyboard-operable “Arrange panels” disclosure,
renders existing keyed panels in saved DOM order without remounting drafts, and
hides the mounted gallery during panel focus. Escape restores the originating
focus control; gallery state returns unchanged. All saved order/open preferences
and existing defaults remain intact; setup panels are not forcibly collapsed.
Compact collapsed cards are85px shorter at320px and57px at1280px. Expanded
arrangement retains44px targets. No new store, controller, dependency, backend or
navigation framework; no curation/settings writes from arrangement or gallery.
Existing draft/error/save/retry behavior remains available, with source drafts
and failed policy edits covered through reorder/focus transitions.

Full regression/lint/private build and33 built-browser journeys pass; strict
checking remains203 inherited diagnostics with zero additions/removals. Paired
component geometry, narrow/wide screenshots, actual Tab/Enter/Escape journeys,
reload preferences, stable draft nodes, durable retry and old-assets negative
control support this bounded simplification. Parent full-diff acceptance and independent read-only R1 review passed, including
all24 panel orders, denied preferences, draft identity and expanded-gallery
restoration. Initial source acceptance excluded deployment/push; the later1.1.10 release is recorded above. Physical devices/assistive technology and broader hierarchy or
setup redesign remain unassessed, not implied complete by headless tests. Further
Image Feeds optimization remains feedback, not automatic next-sprint authority.

### Image Feeds source setup — released in1.1.30, 2026-11-29

Renewed batch cycle1 source accepted after R2 review, now separately released in1.1.30.
The current release checkpoint owns rollout/preservation and guarded live limits.
The exact1.1.29 private build clears an add field before a held request completes,
shows an optimistic parameter, and carries a newer unsent draft into another pool.
Its Add target is31px high. Scoped source cards now identify the current scenic
pool, provider and On/Off state; direct44px switches stay immediately available
without an Edit gate. Configured counts, labelled inputs, empty states and native
format help preserve all supported separators and timed parameter syntax. Off
means disabled for future crawls, not unavailable; On is not a provider-health
claim. This setup panel never starts a crawl.

Add/remove/toggle await the existing narrow REST receipt, with per-pool/provider
pending and failure cues and session drafts retained through pool/panel/tab changes.
No optimistic whole-state replacement or success refetch is used here; legacy
callers, Socket sync/fallback, reducer/codec/crawler/writer remain unchanged.
HTTP acceptance describes runtime settings, not durable disk commitment: the
existing best-effort writer may fail after runtime changes. Lost/refused/mismatched
receipts preserve input and require explicit read-only Reload current settings,
not blind retry of an obsolete parameter list. New deliberate edits use the latest
observed list; newer input revisions cannot be cleared by an earlier receipt.
A returned tab keeps its pending lock until the old transport settles. Removed
pools and newer different canonical observations refuse obsolete projection.
Confirmation and input clearing settle together against the committed projection,
current request context and latest draft revision, not the returned receipt alone.
A later idle canonical refresh retires the old success cue without blocking direct
edits, erasing a newer draft or requiring another read; genuine uncertainty still
requires explicit recovery.
This is a local observation guard, not server CAS, global concurrent-write safety,
a network deadline, durable drafts or a provider-availability guarantee.

Built private before/after320/1280, keyboard and200% text checks plus actual
held/refused/lost/late receipts, concurrent canonical change, read recovery,
disk-vs-runtime disagreement, pool deletion and unmount/return qualify the scoped
journey. Physical touch, assistive technology and native zoom remain unverified.
Admin→REST→domain/storage modeled relationships are unchanged; no C4 redraw,
new dependency/store/backend/schema/provider or arrangement redesign. Source
acceptance did not deploy, write live settings, push or change Spotlight.
Evidence owner: `.agents/instruction-archives/image-feeds-source-setup-20261129/repair-r2/`.

### Recoverable scenic-pool creation — independently accepted R2, released in1.1.32, 2026-11-30

Selected as the original batch's final source milestone (2/3 accepted at intake),
following the Image Feeds assessment's unassessed setup journey. The actual1.1.31
private build clears the name/chips/unchipped text before a held POST settles,
leaves Create enabled and has31pxCreate/22pxAdd/8×14pxremove targets. The two submit
paths swallow failure and refetch whole state; unchipped text is lost on tab exit.

The accepted source consolidates the existing creation draft/request facts in the
mounted remote owner and uses one awaited accessible form. Name, chips and newer
unchipped text survive pending/refused/lost/wrong receipts and panel/tab/order/focus
changes. Drafts remain after success too; explicit Start another pool clears the
form, not server work. A different deliberate name can be entered directly.
Inline validation,44px controls and narrow/200percent text retain supported plain
keyword separators/phrase order, comma-name normalization and reserved-name rules.
These are keyword-driven scenic pools: creation still starts the existing crawl,
not a G5 manual image feed. No provider-availability or disk-persistence claim.

Only the narrow pool receipt is consumed. A missing-pool observation is admitted
into unchanged catalogue aliases to preserve disconnected-socket creation; newer
canonical catalogue references (including observed deletion), existing entries and
unsupported shapes refuse stale insertion. Other settings, current pool, photos
and frame are untouched; no full response/refetch replaces newer state. Receipt
wording is historical server-reported fact, not a claim of current admission.
Recovery validates the entire catalogue before matching or declaring absence:
malformed rows or duplicate identities, including unrelated rows after a valid
match, leave the read unconfirmed and same-name retry blocked. A genuinely valid
empty list remains a point-in-time absence control; no automatic retry is added.
After uncertainty the unchanged form requires an explicit read-only Check pool
status, distinguishing missing, matching, different and unavailable runtime facts.
No automatic POST retry or list replacement; explicit reset abandons local draft
only, never cancels a server operation or proves absence. Existing duplicate guards
still protect later deliberate creation. Network deadlines/cancel/global CAS and
durable drafts are not introduced. The best-effort writer can differ from runtime;
fixture disabled-writer checks prevent falsely claiming disk success.

Real existing POST/GET routes, conditional observations, isolated codec/disk reads
and built before/after fixtures cover held/newer/unmount, read failures, lost
success, differing/removed pools and late receipt after observed deletion. Existing
Image Feeds arrangement/source setup and settlement coverage remains required.
Backend/transport/codec/crawler/runtime/storage and modeled C4 responsibilities
are unchanged; no new store/dependency/controller/model redraw. Vision overflow,
G4/G5 identity/durability prerequisites, deletion/policy redesign, Spotlight and
the two later cycles remain excluded. Physical touch/AT/native zoom/provider health
remain unverified. Parent binding and independent R2 review ACCEPT resolve the
R1 malformed-catalogue blocker; the actual lost-success replay and46independent
pure checks preserve valid controls and the separate server duplicate guard.
Bound967shared/6affectedbrowser checks, fresh sourceSetup strict/no-added and exact
retained478native/13sensor/3compiler/eightotherstrict graphs remain valid; only
acceptance prose differs from the frozen candidate, no heavy checks repeated.
Separate release authority now ships this source in1.1.32 with named1.1.31
rollback and fresh preservation/guarded zero-mutation served-UI checks. Source
acceptance remains distinct from rollout authority; no next-source work follows
without parent admission. Source evidence:
`.agents/instruction-archives/scenic-pool-create-20261130/repair-r2/acceptance.json`;
release evidence: `.agents/instruction-archives/scenic-pool-create-release-20261130/handoff.json`.

### Responsive remote header — independently reviewed and released in1.1.14

Built baseline320/375px logo and floating mode switch collide; switch height35px.
One stable App-owned header/button now shares the existing brand/status and wraps
within the remote's actual content width. TV retains its floating switch placement;
44px target, visible keyboard focus, CSS hover/reduced motion and selected palette
are preserved. Keeping the same button DOM across modes retains keyboard focus;
RemoteControl still owns navigation, settings, preview and draft lifetimes. Resizing/
connection-status changes do not save or discard drafts. Existing cross-mode remote
unmount behavior is unchanged, not a new promise of persistent drafts across modes.
No new state/ref/timer/store/dependency/module/navigation framework or backend change.
Paired built captures/edge/intersection/containing-width/text/hit tests qualify320,
375 and1280px, long status, actual disconnect/reconnect,200% text, keyboard modes/
navigation, unsaved settings and all four themes. Old-assets oracle fails. Full
958shared/414native tests, lint/private build and56browser journeys pass, including
existing54TV-overlay layouts; stricter focused header assertions also pass. Strict
203configured/28direct inherited diagnostics unchanged; not strict-clean. Initial
source acceptance was source-only; separately authorized1.1.14 is recorded above. Physical touch/AT/native browser
400% zoom remain unverified;320CSSpx reflow is not a native-zoom claim. Independent
review accepted72 layout/theme/text probes,18TV-control checks and six focus-preserving
keyboard round trips. Parent acceptance complete; gallery epics remain planned, untouched.

### Permanent-collection gallery — released in 1.1.9, 2026-11-27

Accepted source adds **Image Feeds → Permanent Collection Gallery** independently
of the selected/visible rating deck. Permanent membership is exactly `loved === true`
in existing curated pools and the normalized Google cache (including unavailable
refresh metadata), not every temporary/feed image. Exact URL dedupe keeps the first
permanent occurrence's metadata in pool insertion order, then Google; no identity
migration or membership writes. Missing/invalid URLs and non-boolean legacy loved
values are not silently promoted into permanent membership.

Explicit 24-image pages bound browser state/DOM; a read-only projection scans existing
owners rather than adding a store. The API accepts positive integer pages and page
sizes up to60, clamps past-end requests and returns only URL/title/pool/exclusion
labels. Banned, marked-broken and keyword-excluded permanent images remain browsable.
The thumbnail grid opens an in-panel larger image; buttons/arrows traverse images
across pages, Escape restores grid focus, page changes focus the page heading.
Collection loading/error/retry/empty states and image-unavailable labels remain local.
If concurrent membership removal empties an expanded cross-page request, focus
returns to the gallery heading rather than the document body.
Rating/crop/comment/playback controls retain their existing owners and behavior.

Verification uses synthetic loopback collections and private candidate assets;
physical mobile/assistive-technology/real-provider rendering remains unverified.
Independent R2 review accepted the repaired empty-page focus behavior; required
tests, lint, private build and31 browser journeys pass. Strict checking retains203
inherited diagnostics, none added. Earlier parallel-load Google fixture timing
failure is retained; serial full rerun passes without test weakening.
Source acceptance was followed by the separately authorized1.1.9 release above.
Retained regression owners: `server/domain/permanentGallery.test.js`,
`server/services/googlePhotos.media.test.js` and `test_slideshow.js`.

### Gallery experience — planned epics and sequenced user stories

**Intent (Alex, 2026-11-28):** make the Permanent Collection Gallery stunning,
slick and genuinely useful for curation; provide the same capabilities for every
feed. Search, sort, select images to build feeds, and manage comments and supported
attributes without leaving the gallery. This is the single product roadmap, not a
second backlog or tracker. IDs are reference labels; planned does not mean selected,
commissioned or implemented. Existing acceptance above remains historical evidence;
released header acceptance remains historical evidence; only explicitly commissioned
slices may be implemented.

#### G0/G1 permanent browse/inspect — SOURCE ACCEPTED (2026-11-28)

This bounded source-only slice delivers the read-only inventory/identity limits and
permanent-gallery browsing/inspection, not all-feed rollout or later write stories.
Built regular aspect-safe grid and justified-row prototypes were compared at320/375/
1280px using the same24mixed images. Regular was chosen for predictable order/slots
and no natural-dimension row engine; prototype grid height is layout evidence, not
an efficiency benchmark. Dark restrained cards reserve4:3 media footprints, contain
originals and keep full titles available in the inspector; saved author attribution
is optional read-only text, unknown is explicit, not fabricated provider metadata.
Lazy source URLs remain in use, not generated low-resolution thumbnail derivatives.

The native modal retains the grid behind it, traps background interaction, focuses
the detail heading and provides previous/next/Close/Escape/browser Back. A same-URL
boolean-only history entry holds no photo URL/comment/identity. Same-page return
restores exact scroll/focus; cross-page return reveals the current-page thumbnail.
Loading retains labelled previous results with disabled interactions; error/empty/
unavailable remain distinct. Back during a delayed cross-page read prevents later
auto-reopening. Native history restoration required explicit current-grid restoration
on paint; retained failing probes cover the repaired hidden-focus case. No new
navigation framework/store/dependency/controller or persistence schema. Forward/deep-
link reconstruction is not implemented; existing page counts reflect each read,
not a frozen library snapshot. Native-dialog behavior is headless-qualified, not AT.

**G0.1 actual owner/scope inventory (not a new feed catalogue API):**

| Scope | Existing owner/read surface | Readiness and limits |
| --- | --- | --- |
| Permanent collection | `projectPermanentGallery`, `/api/admin/permanent-gallery`, curated `collections` then retained normalized Google cache | Strict `loved===true`, first exact-URL occurrence wins; bounded24UI rows/max60API; includes banned/broken/keyword-excluded rows, not playback filtering. Google read explicitly suppresses repair writes and includes unavailable metadata. |
| Named local pools / Independent Rating Deck | Existing collection snapshot/codec and domain pool commands; `/api/pools/:name/photos` returns full stored local pool | No new gallery scope delivered. Full-pool payload is unbounded, not silently reused for browsing; current counts are pool summaries, not a new query/selection contract. |
| Google Photos feed | `googlePhotos.js` normalized cache/media owner; ordinary pool access builds policy-filtered usable external collections | Ordinary getters can repair cache unless readOnly is explicit; current pool/playback reads are NOT the retained read-only gallery surface. Missing cache/zero known rows do not prove provider connectivity. |
| Provider within pool | Existing `feedConfigs`/crawler strategies: reddit, picsum, bing, unsplash, wallhaven, tumblr, tumblrTags, metmuseum, artic, nasaApod, midjourney | Strategy keys are not guaranteed complete legacy row provenance; providers can share pools. Membership, stable scope IDs and unavailable-source envelopes remain G2 prerequisites; never infer from domains. |
| Current playback feed | `/api/photos` and balanced-feed/selection owners | GET with category can dispatch category selection; not a side-effect-free catalogue/gallery route. Do not use it for discovery. |
| Explicit manual-selection feed | No dedicated snapshot-membership owner exists; add-pool requires keywords | G0.3/G5 contracts remain NOT implementation-ready; no invented keywords, new manual owner or rule/feed migration here. |

Current gallery **total** is distinct known permanent URLs; matching equals total
only because there is no search/filter query. Selection count is not applicable
(no selection feature); no formal eligibility count is exposed. Three displayed
exclusion labels are not a complete playback/provider availability decision.

**G0.2 bounded identity decision:** retain exact URLs/first-occurrence precedence
for this read-only milestone, with a local page/index inspection cursor—not durable
selection. Comments independently use `google:<mediaID>` or `url:<exactURL>`; these
are not equivalent identity systems. Duplicate URLs share one gallery occurrence;
same-looking distinct URLs remain distinct. Changed Google URLs can change gallery
occurrence even when comments retain media-ID identity. No canonicalization, merge,
migration, signed-URL durability, cross-view write conflict or human-data overwrite
is claimed. Stronger identity and all supported writer/retention/rollback decisions
still gate G4–G7. G2 per-feed availability/provenance/query contracts remain future;
G3 search/sort, G4 selection, G5 manual feeds and G6 editing are not delivered.

Fresh958shared/415native tests, lint/private build and57browser journeys pass;
configured203/direct28 and gallery import-graph17 diagnostics remain inherited,
zero added. Parent full-diff inspection and independent adversarial review ACCEPT
the exact frozen candidate: history/unmount, delayed paging, error/retry, clamped/
empty results, keyboard/long metadata and actual read-only API probes pass. Four
nonblocking lint warnings remain (three quote-style and one unused test binding);
lint exits0, not warning-free. Initial source acceptance made no deployment/push/live writes; the separately
authorized1.1.15 rollout is recorded above.
Physical TV, assistive technology, provider and native-zoom acceptance remain unverified.
The tiny sensor sparkline was outside this gallery slice; its later source-only
accepted source has its own current checkpoint above.

#### G2/G3 scoped read-only findability — RELEASED in1.1.16

One existing gallery now discovers permanent membership, named local pools and the
retained Google cache. Tagged scope keys distinguish a local pool literally named
Google Photos from cache ownership. Keys follow current names, not stable IDs:
rename/delete makes an old key unavailable; refresh discovers current names.
Empty local arrays are empty; malformed local owners are unavailable. The Google
getter conflates absent/invalid/empty cache, so zero retained rows is explicitly
unknown, never provider connectivity or confirmed emptiness. Cache rows can lack
refresh metadata; presence is not a promise that image bytes are available. Provider
subsets remain unready without reliable row provenance; no URL inference or I/O.

At the 1.1.16 release, bounded literal AND-word search covered only saved title, author and owning pool
name, with NFKC/case/whitespace normalization (200 code units, at most12 words). Release 1.1.59 adds the selected observation's recorded source; it remains unverified and is not inferred from URLs.
Private comments, descriptions, dates, ratings and inferred provider fields are
not searched or sorted. Sort choices are stored order and title/author/pool A–Z
or Z–A; missing saved title/author is last in either direction, normalized ties
use exact URL. First exact occurrence still owns metadata within the selected
scope. Filter/sort precede max60-row API paging (24UI); total and matching differ.
Counts describe each read, not a persistent snapshot or selection.

Scope/query/sort reset page; Apply search avoids per-keystroke requests. One
bounded lazy grid and native inspector retain query/scope/sort on return.
Previous results are labelled and inert during reads; cancellation and current
guards reject obsolete completions. Empty/no-match/unknown/unavailable/error
remain distinct, with explicit retry/refresh. No selection, comments/editing,
manual-feed creation, provider writes, identity migration or deployment.
Evidence owner: ignored gallery-scopes-20261128 implementation_plan and candidate
manifest and review-r1/report. Parent full-diff and independent review ACCEPT;
958 shared assertions,418 native tests,58 browser journeys,lint and private build
pass. Inherited203 configured/17 gallery strict diagnostics and4 lint warnings
remain, not strict-clean. Scoped feature/test/acceptance commits complete this
source-only sprint; the subsequent separately authorized1.1.16 rollout is recorded above. No further rollout or reminder is implied.
G4–G8 and provider-specific G2 galleries remain deferred.

#### G3 curation candidate finder — RELEASED in1.1.17

Extend read-only findability across the existing permanent/local/cache scopes:
saved-score state/exact-value, strict permanent membership and known exclusion
filters compose with lexical search before paging. A saved integer1–10 is a score,
not evidence of a human rating; null/undefined is unrated, everything else unknown.
Membership is strict true/false; nonbooleans/missing are unknown. The gallery's
opt-in read-only Google projection preserves saved membership for classification;
ordinary playback/repair normalization remains unchanged and no cache is resaved.
Already-normalized historical data cannot recover lost provenance.

The three existing exclusion labels remain the only supported reasons: numeric
rating1, marked broken and excluded keyword. Any/none/specific means known labels,
not all eligibility, availability or provider status. Total remains the distinct
selected-scope inventory; matching reflects AND-composed filters/search. Saved
score ascending/descending puts unrated/invalid last, with deterministic exact-URL
ties; no numeric-string coercion, inferred date/orientation/provider predicates or
private-comment search. First exact-URL owner is chosen before filters, not merged.

The default grid remains image-first: advanced controls are in a closed native
disclosure; an active summary makes applied state visible. Reset clears draft/
applied text, sort, all filters and page while retaining scope. Existing inspector
return and obsolete-request guards retain the query. Only classified score/state/
membership is exposed, never raw malformed metadata or private comments.
Source-only acceptance owner: ignored gallery-curation-20261128 implementation_plan,
acceptance.json and review-r1/report.md. Parent full-diff review and independent
ACCEPT cover the exact frozen candidate; 336 adversarial combinations, built-headless
interaction and actual disposable-cache probes passed. Full 958 shared assertions,
422 native tests, 59 browser journeys, lint and private build pass. Inherited strict
counts203/17/43 and four lint warnings remain; cache diagnostic signature text delta
is retained with its unchanged root cause. Physical/AT/provider/performance limits
remain unverified. Initial scoped source-only acceptance was followed by the
separately authorized1.1.17 rollout above. Selection, editing/manual feeds,
identity migration and G4–G8 remain deferred. No task continuation/reminder remains.

#### UX priority — make the Gallery substantially easier to use

Released1.1.27 from accepted cycle1 source: one clear Gallery entry for all existing library
scopes; compact Library/search and results before thumbnails. Sort/filters,
refresh/page-selection tools and technical explanation use native disclosure.
Applied search/filter/sort constraints and reset stay visible when details close.
A short selected-count/Review/Clear bar separates selection from opening an image.
Review remains bounded text-only saved observations, not validated availability;
selection spans pages/queries and closing Gallery/reloading still clears it.
Inspection keeps native modal Back/Escape, scope/query/scroll/focus and session
drafts, with image facts secondary. No second store, server/persistence/provider
change, dependencies, feature removal or weather work.

Adapted principles from [Immich search](https://docs.immich.app/features/searching/)
(primary search versus advanced constraints) and [digiKam interface areas](https://docs.digikam.org/en/main_window/interface_layout.html)
(source context, thumbnail/preview and secondary details), not copied layouts.
Paired private built fixtures at320/375/1280×850 measure first-image offsets
1361/1261/788px before versus423/403/289px in the candidate, with default
pre-image controls12→8. The intrinsic140px track retains the existing readable
thumbnail gate, rather than forcing too-small phone columns. New behavior covers
Library/search/reset, actual inspector return, selection review/remove/clear,
failed/unknown reads and bounded requests without persisted writes. Existing
comment/curation/Deck/selection capabilities and 200% text remain qualified by
the retained harness. Native evidence owner:
`.agents/instruction-archives/gallery-ux-20261129/`.
Independent review accepted the exact source; separately authorized1.1.27 rollout
retains the exact accepted assets. Paired browser captures and
keyboard/simulated pointer checks are not physical touch or AT proof.

#### Product experience and scope

An image-first library with generous imagery, restrained chrome, clear selection,
fast exploration, elegant detail inspection and discoverable editing—not a wall of
metadata forms. Narrow screens retain capabilities through an accessible sheet or
full-screen detail view; desktop may use a side inspector. Compare lightweight built
prototypes, not screenshots alone. Preserve aspect ratios and attribution; no false
sharpness, useful-content clipping, forced animation or hidden selection state.

Coverage means permanent images, each named local pool, future manual feeds, Google
Photos and every existing provider-backed feed/source with a distinct owner. An
aggregate is not a substitute for each feed's gallery. A catalogue names actual
scopes; disconnected/unavailable is not falsely empty. Determine provider-within-pool
membership from actual provenance, never URL-domain guesses. No new provider,
public sharing or external account writes are implied.

**Journeys:** discover → inspect → select across pages → create/extend a manual feed
→ verify/play; find → edit comment/rating → recover save failure → confirm across
views; enter any feed → browse/search/sort → understand exclusions/availability.

#### Shared Definition of Ready and Definition of Done

Ready requires accepted dependencies, user outcome, owning data/API/UI boundary,
representative fixtures, scope/exclusions, resolved behavioral decisions, measurable
success/failure cases, compatibility/privacy implications and required candidate,
review and release evidence. “Needs a decision” is NOT implementation-ready; its
bounded discovery story may be ready. Estimates/status labels alone prove nothing.

Done delivers a usable vertical journey, not an isolated component: meaningful
unit, actual persistence/transport and built-browser tests; old-path/disabled-boundary
negative controls where relevant; keyboard/narrow/wide visual review; immutable
behavior; exact-candidate independent review; scoped commits; rollback/data
compatibility; roadmap acceptance. Distinguish source, deployed and physical-device
acceptance. Do not worsen inherited strict debt or silently reopen wider migrations.

#### Sequence and readiness gates

1. G0 discovery/contracts and G1 interaction prototypes may be selected first.
2. G2 scoped browsing + G3 search/sort form the first coherent read-only milestone.
3. G4 selection + G5 manual-feed creation follow accepted identity/membership/durability.
4. G6 editing uses G0 contracts; design may overlap, but ship after navigation stabilizes.
5. G7 bulk curation and G8 optional enhancements follow evidence of need.

Every milestone uses G9. Parallel stories need independent writers and resolved
contracts; these priorities do not authorize automatically launching all epics.

#### G0 — Trustworthy gallery and feed contracts (P0 prerequisite)

**G0.1 — Know what every gallery contains.** As a curator, distinguish permanent
images, current feed members, provider subsets and filtered results. Ready inputs:
actual curated/Google/source owners, routes, metadata retention and private comments.
Deliver a membership/terminology table, total/matching/selected/eligible counts and
removed/unavailable-source behavior. Fixtures include duplicates, excluded/broken/
unrated images, empty feed, disconnected Google and providers shared across pools.
Slideshow eligibility must not silently define the whole gallery.

**Current read-only scope contract (2026-12-02):**

| Scope | Input and membership | Status and count limits |
| --- | --- | --- |
| `permanent` | Local pools then retained Google rows, selecting only explicit `loved === true` before exact-URL deduplication. | `total` counts the resulting unique observations; it is not an eligibility or distinct-asset count. |
| `local:<name>` | The named local pool's current rows; first valid exact URL wins within that scope, regardless of permanent status. | A known array is available, including an empty one; missing or malformed pools are unavailable. |
| `google-cache` | Retained Google observations returned by the read-only cache, including unavailable entries; not a live account inventory. | A nonempty cache is available; zero rows are unknown, not proof of an empty or reachable account. |

`matching` is the subset after lexical and selected metadata filters, before
paging. Excluded, banned or broken observations remain visible unless filtered;
no gallery count asserts playable or currently reachable media. Selection counts
are separate session observations, not verified membership. Current first-URL
projection can select different metadata in different scopes and must not be
mistaken for source-qualified durable identity. The snapshot codec also keeps
only the first exact URL **across local pools** on save; a shared occurrence in a
later pool can be lost. Through 1.1.61 the loader also rewrote a duplicate-
containing file on startup; an isolated old-loader fixture reproduces that loss.
Release 1.1.62 removes that automatic loader write but still collapses duplicates
in memory. Ordinary saves, including scheduled work after startup, may still
discard them. The fixture does not prove historical loss in a real library. This is a pre-existing
compatibility/data-loss risk, not permission to migrate or merge user data without
the G0.2/G0.3 decisions and rollback. Private comments use a Google media ID where recognized, otherwise the
exact URL, and are not returned in gallery rows. The multi-owner fixture in
`server/domain/permanentGallery.test.js` characterizes these read-only boundaries;
it does not establish provider health, durable identity or manual-feed readiness.

**Cross-owner synthetic identity journey:** The manual-feed HTTP/SQLite owner,
snapshot normalization and Gallery, curation and comment-key projections were
exercised together. A saved Google ID survives a changed proxy query, but an old
observed URL cannot authorize a new selection; duplicate Google IDs are ambiguous.
Distinct local occurrence references sharing a URL retain conflicting scores,
while Gallery deduplicates that URL for browsing and URL-wide curation observes
both. A matching URL cannot silently replace a missing local reference. The
fixture checks source immutability, response redaction and no subsequent SQLite
row writes. This is not provider refresh, crawler or comment-store integration,
durable identity, cross-writer safety or a real-data migration. Local occurrence
references are not cross-pool asset IDs; shared-versus-occurrence semantics and
all-writer/rollback custody remain open.

**G0.2 — Preserve image identity and human work.** As a curator, retain comments,
selection and manual-feed membership through refresh, duplicates and changed URLs.
NOT implementation-ready until a bounded identity decision is accepted. Current
[gallery projection](server/domain/permanentGallery.js) deduplicates exact URLs;
[comments](server/domain/photoComments.js) use Google media IDs or exact URLs.
Decide source-qualified references, collision/duplicate precedence, shared versus
occurrence attributes, refresh/removal/unavailable behavior, retention and any
migration/rollback. Never silently canonicalize public URLs, persist expiring signed
URLs as durable identity or merge distinct images. Test one image in two feeds,
same-looking distinct images, changed Google URL and conflicting legacy metadata.
If stronger identity is deferred for read-only browsing, document its exact limits;
that does not make editing/feed creation ready.

**Bounded design options, not yet accepted:** (1) keep current URL deduplication:
no compatibility change, but cross-pool occurrences and conflicting annotations
remain lossy; (2) guard duplicate-containing input against automatic rewrite and
later snapshots, with an explicit visible recovery path: protects bytes but may
block settings or crawler persistence until the conflict is handled; (3) introduce
source-qualified assets plus ordered per-feed occurrences: supports the intended
journeys but requires every loader, writer, curation path and legacy client to
preserve or reject the new contract. A new top-level field alone is unsafe because
the old snapshot writer reconstructs a limited field set. A version marker alone
is not a legacy-writer fence: the 1.1.61 and older loader can rewrite duplicate feeds.
Evaluate the narrow guard first, without claiming it makes multi-feed membership
work. Any eventual migration needs conflict-visible fixtures, protected fresh
backup, actual old-loader and old-writer downgrade tests, a fail-closed compatibility
fence, and forward reconciliation against latest data—not restoration of a stale
whole snapshot. No automatic URL canonicalization, silent conflict choice or
production data rewrite is approved by this analysis.

**Guard integration constraint:** the ordinary collection writer logs and
swallows errors unless its caller opts into strict mode; crawler and vision paths
therefore cannot be assumed to report a blocked save. Strict display/policy paths
propagate failure after applying memory, so failure is not rollback. One isolated
actual-HTTP/dispatcher fixture injects a display-write failure: the first PATCH
returns 500 with memory changed and disk unchanged; an identical retry after the
writer recovers calls it again and updates the fixture file. A disabled-writer
control fails that disk assertion. In a separate isolated fixture, the actual
recrawl pass using the composed best-effort writer continues and broadcasts its
in-memory update even when an injected writer failure leaves the file unchanged;
a strict-throw control rejects instead. These tests do not establish real disk or
provider behavior, general retry semantics, or the whole job-service lifecycle.
A duplicate guard must protect startup and all snapshot writers and make each
affected transport and job report the outcome truthfully before it can be called
safe.

**Split-crop snapshot guard (deployed in 1.1.77):** both modern interfaces
stage a transient crop draft and save explicitly through the strict writer.
Failure is unconfirmed, not rollback; retry may replace a newer value. Other
generic and no-dispatch writes remain outside this scoped protection.

**Dashboard layout parity (deployed in 1.1.76):** the Dashboard now uses the
same confirmed save and explicit retry as Remote. An older HTTP acknowledgement
cannot overwrite a client snapshot already advanced by another observation;
this does not establish a global write revision; crop was addressed in 1.1.77.

**Layout-switch snapshot guard (deployed in 1.1.75):** valid scale-mode
and split-portrait state patches use the strict writer, with explicit no-op
retry and visible unconfirmed-save feedback. At 1.1.75 the split-crop slider,
unrelated generic writes and no-dispatch fallback were outside this guard;
crop was subsequently addressed in 1.1.77. Memory may
change before a refused save; legacy socket clients receive no new acknowledgement.

**Global exclusion snapshot guard (deployed in 1.1.72):** the modern HTTP
exclusion patch refuses duplicate-containing disk or proposed memory and
reports a failed write. The explicit identical retry performs a real save.
Legacy socket exclusion commands retain the older unguarded writer; this is
not a cross-process lock, rollback or automatic recovery.

**Policy-only snapshot guard (deployed in 1.1.64):** the existing strict
pool-policy writer uses the same duplicate refusal; the real policy-only HTTP
path reports failure and leaves duplicate-containing fixture bytes untouched.
The editor keeps its draft but only shows a generic unconfirmed-save message.
At 1.1.64 a mixed keyword+policy request was not protected; 1.1.65 guards
each write in a policy-containing HTTP batch. The strict display writer was guarded
in 1.1.66; keyword saves and keyword-containing batches were guarded in 1.1.67, and source saves and pool-settings batches in 1.1.68. Other generic and no-dispatch legacy paths remain unguarded. No automatic recovery or global guarantee.

**Strict job snapshot guard (deployed in 1.1.63):** the actual composed
recrawl, Vision and daily-feed writer refuses to replace a snapshot if either the
current disk feed or proposed collection has repeated exact URLs. The explicit
jobs report failure rather than success, and daily refresh stops before success
effects; memory may already have changed. Duplicate-containing fixture bytes
remain unchanged. This is not recovery or global protection: ordinary/legacy and
strict display saves gained their own guard and QR retry feedback in 1.1.66;
policy-only saves gained a guard in 1.1.64 and policy-containing HTTP batches
in 1.1.65.
It does not protect concurrent external writers or close G0.2/G0.3.

**Consent-only write reduction (deployed in 1.1.61):** consent is runtime-only,
so a changed exact consent-only patch no longer asks the collection writer to
rewrite unrelated photos. An isolated actual-route/dispatcher/codec fixture showed
the old writer could remove a later duplicate occurrence; the new path leaves the
fixture bytes untouched. Mixed settings still persist under their existing rules.
This alone did not protect duplicate-containing data from startup cleanup or
other saves, and no-dispatch legacy fallback remains unchanged.

**Job-only safety increment (deployed in 1.1.56):** `7333026` makes explicit
recrawl and Vision analysis use the existing strict writer and report an
unconfirmed save as a failed job. Their in-memory changes may already exist; this
is not rollback or a guarantee that rerunning a job will save them. A later
no-update recrawl explicitly says that it did not save the in-memory feed; it
does not add a write or silently retry the earlier save. Vision reports zero or
partial analyzer results without claiming all photos were analyzed; when it
receives no tags, it explicitly says the pass did not save metadata. This does
not diagnose provider health. Isolated job and client-projection checks cover
failure, success and the visible warning;
generic writers retain their prior contracts; the daily path was changed in 1.1.57. Full
non-browser checks and focused browser qualification passed. The full browser suite
passed before the last two focused UI changes; actual provider and physical display
behavior remain unverified. This increment did not guard startup or ordinary
snapshots and does not close G0.2/G0.3.

**Daily-feed safety increment (deployed in 1.1.57):** `f9e62a1` extends the existing
strict collection-save adapter to the daily changed-feed path, forwarding its
feed timestamp. On a save exception the daily operation rejects before its
success refresh, broadcast and detached Vision run; the startup/scheduler callers
log the rejection. The changed feed may already be in memory, and neither rollback
nor recovery on a later no-update pass is implied. Fixture failure/success/no-update
tests exercise the composed writer and real daily runtime; generic and legacy
writers remain unchanged. This is not a duplicate guard or identity decision.

**Slideshow metadata guard — released in 1.1.80.** The normal
Dashboard emits a dimensions/orientation observation after an image loads. Its
legacy snapshot effect could remove duplicate memberships. A narrowly scoped
guard makes that automatic local save refuse duplicate-containing current or
proposed collections while retaining best-effort slideshow broadcasts and external
metadata effects. Refusal or a disk error is logged; the observation may exist
only in memory, and an identical report does not retry it. Other legacy writers
can still discard duplicates. This is not identity migration, a durability
acknowledgement or a recovery workflow. Registered-socket, real-file and old-
adapter negative fixtures exercise the guard.

**Broken-image recovery guard — released in 1.1.81.** A confirmed
broken-image report selects a healthy replacement and saves a snapshot. Its legacy
writer can discard duplicate memberships. The release shares the metadata
observation guard: refusal or disk error is logged while the replacement and
external metadata effects proceed. The broken mark may be memory-only, and an
identical report does not retry. Other generic and no-dispatch legacy writers
remain unguarded; this is not a durable identity or recovery mechanism. Socket,
real-file, old-adapter negative, repeated-report and injected-failure fixtures
pass.

**G0.3 — Define manual-feed semantics and ownership.** As a curator, know whether
membership is an explicit saved selection or a dynamic rule. Decide snapshot order,
append/replace/remove, rename/duplicate/delete, missing placeholders, source retention
and playback integration. Existing [pool commands](server/domain/commands.js) require
keywords: do not invent keywords or silently convert crawler pools into manual feeds.
Use the smallest existing domain/persistence extension, validated import/export,
legacy-writer preservation and latest-data rollback. Smart/rule feeds are optional,
separate from manual selections.

#### G1 — Beautiful, coherent gallery interaction (P0)

**G1.1 — Browse without clutter.** As a curator, see an image-first grid, consistent
spacing/hierarchy, clear scope/counts and on-demand metadata. Ready: representative
image/long-title/exclusion fixtures and interaction priorities. Compare at least two
lightweight layouts (aspect-safe regular grid versus justified rows) for scanability,
stability and implementation cost. Accept paired narrow/wide captures, skeletons,
empty/error/unavailable states and no jumps moving a target; no new UI framework
solely for polish.

**G1.2 — Inspect and return effortlessly — released in 1.1.29.** As a curator, open a crisp larger image,
source/attribution and compact inspector, traverse previous/next and return to exact
grid context. Test Escape/back, focus restoration, retained query/sort/page/scroll,
cross-page boundaries, portrait/landscape, long metadata, missing media and reduced
motion. Detail browsing is not slideshow control: errors never mark media broken or
advance playback. Gestures are optional, never sole navigation or conflicting with
selection/crop gestures.

The native inspector keeps Back, position and Previous/Next together above the
photo and scrollable optional details/editors. A single modal/history entry
survives cross-page reads; pending/error states remove old media and editor
targets, disable traversal and offer explicit same-page retry or Back. Off-page,
empty or query-removed observations remain contextual until explicit dismissal; they
never substitute another photo for an editor. No request on within-page movement
or Back, and no original prefetch or server/store/API change: only the existing
24-row page contract is used.

Return rule: within the opened page, Back/Escape restores the opening thumbnail
and exact document scroll. After a page boundary (or explicit curation refresh),
return targets the current inspected exact URL on the latest accepted page and
scrolls only as needed. Closing a pending boundary returns focus to results;
the requested page can finish in the grid but cannot reopen the inspector.
A missing URL means only not observed on this page, not deletion or absence from
the whole query. Unknown/unavailable libraries have distinct retry states.
Query/scope/sort/filters persist, including after an edit removes its photo.
Original URL-keyed selection and shared bounded comment/curation draft owners
remain unchanged. A late save refresh follows the latest navigation intent;
obsolete reads and receipts settling before Back traversal cannot mount stale
interactive media. Missing media is presentation-only, never broken-photo or
playback mutation. Since 1.1.70, a successful explicit collection refresh also
retries a previously failed same-URL gallery image; a failed refresh does not.
Keyboard shortcuts exclude form/button/disclosure controls;
native modal focus, reduced motion and 44px pointer targets remain required.

Built before/after private fixtures cover narrow/short/wide, first/last and both
page edges, held error/retry/close, obsolete failures after a changed query,
response-before-history-settlement, draft retention and explicit-editor query
removal. Independent review passed, including real nonempty page clamping and
a delayed explicit save after Back and a changed query. The source acceptance is
now separately released in 1.1.29; the current release checkpoint owns qualified
rollout, preservation and guarded live scope.
Physical touch/assistive technology/native zoom remain unverified. Existing
Gallery/admin-to-REST/editor responsibilities are unchanged; no C4 redraw or
Spotlight work. Evidence owner:
`.agents/instruction-archives/gallery-inspector-ux-20261129/`.

#### G2 — The same gallery for every feed (P0; after G0/G1)

**G2.1 — Open any feed's gallery.** Release 1.1.60 adds read-only entry from
scenic catalogue cards to the existing name-based local pool scopes and from
Google Photos to the retained cache; it does not establish durable feed identity.
As a curator, enter from a named card/catalogue
and switch to permanent images without losing context. Ready: G0 membership table
and stable scope IDs. Test every supported scope, rename/deletion during viewing,
selected-but-hidden playback feeds, exclusions and unavailable-source retry. Preserve
Image Feeds arrangement/focus/drafts; do not permanently mount every image grid.

**G2.2 — Load large collections predictably.** As a curator, browse thousands without
freezing the remote or downloading every original. Ready: existing pagination versus
measured virtualization need, deterministic ties and concurrent-change policy. Test
bounded payload/DOM/image loads, lazy thumbnails, visible progress, cancelled/ignored
obsolete responses, honest partial/unknown counts and context-preserving retry. Do
not reuse full-pool endpoints as unbounded gallery payloads or add an index/database
without measured need.

**Synthetic large-scope measurement:** On the reference host at a 35% CPU
cap, a 375px headless client and isolated loopback fixture switched among
1,500- and 10,000-image scopes within one shared 11,500-generated-row collection.
Three alternating trials each returned and rendered 24 rows; decoded JSON page
bodies were 5,410 and 5,486 bytes respectively. Time from automated scope
selection until the requested scope's first button was visible ranged 301–793 ms
and 391–602 ms respectively. Warm-up, Playwright and scheduling affect these
samples. They do not measure image decode/paint, real LAN, provider latency or
physical clients. Selection timings include automation and do not establish an
interaction budget. Page-two and descending-sort responses, rejection of an
overlarge page, no admin/state mutation requests and unchanged fixture persistence
were checked. Offscreen original-byte savings and full G2.2/G9 acceptance remain
open. An independent review found a stale-grid timing race, which was fixed before
these results; the reviewer inspected but did not rerun the corrected fixture.

**Wallhaven thumbnail increment (1.1.74):** exact matching full-image jpg/png
paths request the provider's corresponding large thumbnail, with original-image
fallback. Identity, inspector and storage remain unchanged. The mapping follows
documented examples and sampled API responses, not an immutable provider
contract; physical quality and other-source bandwidth remain unverified.

**Unsplash thumbnail increment (1.1.73):** cards request a smaller variant
only for the exact known unsigned crawler URL form, with a single fallback to
the unchanged original. The inspector, saved and selected identities remain
original URLs; signed, other provider and Google URLs are unchanged. One public
provider sample showed smaller transfer, not a universal performance result.
No thumbnail cache, physical-device quality claim or complete G2.2 acceptance.

**Sort projection increment (1.1.71):** precomputing transient normalized keys
reduced a 10,000-row synthetic title-sort median from 391ms to 85ms on Playwright
under the 40% cap, without an index or persistent cache. Existing ordering,
filters and page contracts passed route/domain/browser and sampled old/new parity
checks. These are not physical-TV measurements, a general memory-reduction
claim, or full G2.2 acceptance.

**Google cache integrity increment (1.1.69):** a small or cropped request used
to populate the single per-photo playback cache, so a later full-screen request
could receive those bytes. The service now caches only default-size uncropped
requests; isolated HTTP/file tests cover the original failure and concurrent
ordering. Existing files are not classified or repaired, cache hits need not
honor requested dimensions, and uncached variants can refetch. This is not a
thumbnail delivery solution or acceptance of G2.2.

#### G3 — Find the right images (P0; scoped browsing contracts)

**G3.1 — Search within a gallery.** As a curator, search actual titles, descriptions,
source names, tags and authorized private comments, knowing which fields participate.
Ready: available-field inventory, null/locale/case/diacritic semantics, query limits
and server matching before pagination. Start lexical, not AI/embeddings. Test whole-
scope results, clear/reset, no-match versus unavailable, special characters, delayed/
reordered responses and private-comment isolation. Never invent missing metadata or
send comment text to shared snapshots, public endpoints, logs or providers.

**G3.2 — Sort/filter honestly.** As a curator, sort known title, human rating or known
acquisition date; filter unrated/ranges, permanent, source/feed, orientation, comment
presence and exclusions only where fields exist. Ready: supported fields, stable ties,
directions, missing-last policy and counts; filesystem/refresh time is not “date
added.” Test cross-page determinism, zero versus missing, unrated versus10, banned
versus broken, combined filters/reset/scopes. Query/sort resets page, not selection.
Explain/omit unsupported filters; no fake controls or inferred human/default provenance
for legacy scores.

**Recorded-orientation filter increment (1.1.79):** the existing scope/query
projection can filter the selected observation's exact recorded portrait,
landscape or Unknown orientation before paging; the inspector exposes that
observation. Missing/invalid values are Unknown without dimension/URL inference.
A server that does not echo the requested filter is reported unavailable, rather
than silently displaying unfiltered results. This does not define durable identity,
square geometry, physical measurements or complete G3.2.

**Acquisition-date sort increment (1.1.78):** gallery projections use only
the existing recorded `addedAt` acquisition value. Oldest/newest sorts put
missing or invalid values last, with exact-URL ties; the inspector shows a
canonical timestamp or Unknown. No filesystem, provider creation or capture
date is substituted and no metadata is written. Scoped paging, query, selection
and read-only browser tests pass. This does not complete G3.2's remaining
filter/contract work or establish durable gallery identity.

#### G4 — Deliberate multi-image selection (P1; G0 identity/G2/G3)

**Temporary explicit/page selection — RELEASED in1.1.18.**
This bounded G4.1/page-only slice retains up to200 ordered observations while the
gallery is mounted. A separate accessible checkbox selects without opening the
inspector; Add current page means only the ready page, not all matching results.
Page additions exceeding the cap reject completely, with visible feedback.

Exact URLs dedupe first observation across scopes; the original label/scope/score/
membership/attribution/exclusion metadata is copied and retained. Changed URLs
remain distinct, including Google observations; no canonicalization, ID merge or
durable references. Selection survives paging/search/filter/sort/scope/refresh and
inspector Back/Escape. Closing/unmounting the gallery or reloading clears it, with
no browser storage, URL/history payload, server command or collection write.

Total/current-ready-page/off-page counts expose hidden selections. When reading
or failed, current-page/off-page counts are unknown, bulk/checkbox additions are
disabled, and labelled prior rows cannot be selected. Previous scope choices stay
available on error for recovery. One shared request transition makes rows inert
immediately, before fetch effects run. A closed native review disclosure contains
an insertion-ordered, scroll-bound text-only list (at most200), remove/clear and
focus restoration. Observations remain explicitly unvalidated, not current
membership or availability—even after source removal/rename. No validation API,
all-row fetch, review image mounts or eager original fetches.

The accepted slice extends existing state/browser/native tests and helper; evidence
owner is ignored gallery-selection-20261128 implementation_plan/acceptance.json.
Independent review ACCEPT: 1,000 model-based transitions and focused headless
probes passed. Bound958shared424native60browser/lint/privatebuild pass; strict
203/17/43 and four lint warnings inherited. Initial source-only acceptance was
followed by the separately authorized1.1.18 rollout above.
All-matches/range selection, persistent identity/recovery, G5 manual feeds and
editing/provider subsets remain deferred. Physical/AT/nativezoom/provider/RSS/GPU
qualification is not established by bounded DOM and fixture checks.


**G4.1 — Select across pages without surprises.** As a curator, select individuals,
optional ranges/all on this page, and see persistent count/reviewable tray. Ready:
identity, lifetime, keyboard model and query/scope-change policy; prefer session-local
unless durable recovery is justified. Test exact retention through sorting/pages,
disclosed hidden selections, explicit remove/clear and deduped occurrences. Separate
touch selection from opening; modifiers need accessible button equivalents. Document
back/refresh behavior.

**G4.2 — Distinguish page from all matching results.** As a curator, intentionally
select all matches, never accidentally act on unseen content. NOT ready until query
snapshot versus live membership, caps/cost and concurrency are decided. Test visible
scope/count, review step, deselection exceptions and disappearing images. If deferred,
ship explicit/page selection only and state limits; “all” must never imply more.

#### G5 — Build feeds from selected images (P1; G0/G4)

**G5.1 — Create a manual feed.** As a curator, name selected images, preview exact
membership and choose playback enablement. Ready: accepted manual-feed/identity/
reference/retention/order contract, name collision/validation, durable command and
compatible rollback. Test explicit save/count, playback disabled by default unless
chosen, disk/cold reload, identical retry without duplicate feeds/members, selection
retained on failure, missing placeholders and unchanged source ratings/comments.
A timeout never authorizes replaying uncertain creation.

**G5.2 — Maintain a manual feed.** As a curator, append/remove membership, reorder,
rename/duplicate with clear results. Ready: atomicity/conflict/precondition policy
and referential cleanup. Test dedupe, concurrency, unavailable media, no silent
replace and distinct remove-from-feed/unmark-permanent/delete-original meanings.
Every supported writer/import/export must preserve membership and human metadata.
Destructive source-file deletion is excluded.

**G5.3 — Preview before use.** As a curator, see eligible/total counts and reasons
members cannot play. Preview never advances live TV. Explicit activation reuses
existing fairness, sequence, weight, crop and policy owners, not a second engine.

#### G6 — Comments and supported attributes in any gallery (P1; G0/G2/G1 detail)

**G6.1 — Private comments in the inspector — released in1.1.20.**
The current release checkpoint above owns qualified scope/evidence; G6.2
is the separately commissioned source-only candidate below. As a curator, view/add/edit/clear without
leaving the gallery. Ready: existing private-comment owner and cross-view/concurrent-
edit policy. Test compact saved cue, distinct loading/no-comment/read-error, per-image
drafts, explicit save/cancel, no navigation loss, failed/identical retry, delayed-ack
isolation and cold reload. Resaving a stale value must not overwrite another client:
review conflict/precondition semantics. Comments stay private; clear is explicit.

**G6.2 — Edit human attributes; inspect provider facts.** As a curator, rate/unrate,
change permanent membership and supported user-owned fields while inspecting origin,
dimensions/tags/attribution/exclusions. Ready: ownership/editability/validation matrix,
identity scope, playback effects, AI/provider overwrite rules and concurrency. Human
values survive refresh/all writers; provider facts and advisory AI stay read-only
without a separate override contract. Captions are not private comments. Distinguish
rating1 ban, broken state, permanent and delete; unrate neither repairs broken media
nor changes the playback default. Reuse the [metadata foundation](#metadata-foundation).

**G6.2 independently accepted after R2 review — released in1.1.21.** The inspector adds a compact
score/membership disclosure, explicit per-image drafts/save/cancel, conflict review
and deliberate retry. The new conditional no-store admin contract edits only exact
URLs jointly present in saved/current curated-local rows. It updates every matching
local occurrence without merging identities; response detail is capped at20 rows,
with the actual total shown. Google proxies, external/mixed ownership, missing rows
and saved/runtime divergence are disabled with reasons; browsing and comments remain.
Unknown legacy fields stay untouched unless explicitly replaced. Provider facts,
exclusions, comments, crops and global weight are not part of the patch.

A narrow synchronous current-file CAS/merge/rename precedes runtime application;
failed disk writes cannot apply the draft to playback. Existing rating1 recovery
runs through the same reducer; unrate leaves broken/default state untouched.
Lost-ack identical retry observes disk before confirming. An uncertain committed
rename before memory apply recovers without rewriting only from the original
runtime observation/occurrence positions and an exact disk-with-patch match;
untouched saved fields and owners must agree. GET alone cannot authorize repair.
Refresh retains scope, query, filters, sort and comment/selection state; removal
from a query returns focus to its heading. Up to16 protected curation drafts live only in the mounted gallery.

Compatibility is deliberately bounded: old generic REST/socket controls retain
last-writer behavior and best-effort persistence. A completed legacy change conflicts
with a different new-inspector save; a later legacy write is not globally prevented.
Broad legacy saves/cold loading may deduplicate URLs as before, and divergence is
not silently repaired. No multi-process lock, ABA revision, cross-file transaction,
provider edit, new store or schema is claimed. Legacy mutation-consumer migration
remains deferred; the next explicit priority is
[indoor sparkline TLC](#next-priority--indoor-sparkline-tlc-third-additional-source-milestone),
not an unsafe fallback from this editor. Native candidate/review owner:
ignored gallery-curation-edit-20261128/repair-r2 acceptance, handoff and review.
An actual rename-then-throw HTTP test now confirms 500→200 without rewriting;
eleven independent refusal controls protect concurrent fields and ownership.

**G6.3 — Crops with context, if justified.** After comments/ratings, preview existing
supported crop at actual playback ratios. Ready: existing crop owner, shared/per-feed
scope and portrait-side effects. Test keyboard alternative, cancel, aspect-safe view,
save/reload; live playback changes only on explicit save. Provider originals stay untouched.

#### G7 — Safe batch curation (P2; G4/G6 durable contracts)

**G7.1 — Supported edits on a reviewed selection.** As a curator, batch-rate/unrate
or change permanent membership and know what succeeded. Start reversible simple
fields; batch comments await explicit replace/append need. Ready: bounded size,
atomic/partial policy, per-item conflicts/retry identifiers. Test mixed/indeterminate
values, exact scope/count, progress/cancel, per-item failure, reload and retry only
failed items. Cancellation never pretends committed items were rolled back.

**G7.2 — Recover mistakes safely.** As a curator, undo supported reversible membership/
attribute changes or see confirmation before consequential actions. Ready: small
session inverses with concurrency preconditions versus justified durable history,
never blanket snapshot restore. Undo cannot overwrite newer edits; explain unsupported
recovery. Safe actions must not accumulate unnecessary confirmation dialogs.

**Undo identity prerequisite:** curation revisions fingerprint current rating
and permanent-membership projections and owner positions, not mutation history.
An intervening edit can change and later restore those values (ABA), producing
the same fingerprint. A reverse patch cannot therefore guarantee that no later
edit occurred. A matching requested value can also be confirmed without a write
as an identical retry. Safe undo requires a suitable mutation-identity,
cooperating-writer and restart/rollback contract; a limited review-and-restore
action would not establish that guarantee.

#### G8 — Evidence-led options (P2/P3; not first-delivery prerequisites)

**G8.1 — Revisit useful views:** recent scopes/session queries first; named saved
views need usage evidence and retention/privacy/version rules.

**G8.2 — Smart feeds:** reviewed saved search/filter rules need preview, refresh,
membership/exclusion semantics; separate from manual selections.

**G8.3 — Rich discovery:** related suggestions, advisory tag editing, duplicate review
or comparison need metadata/provenance and measured need. No automatic merge/delete,
AI provider calls or human-score replacement.

**G8.4 — Portability:** validated local feed definitions/compatible metadata import/
export follow reference/permission/rollback contracts. No private comments by default;
references contain neither image bytes nor usage rights. Each option first needs a
full DoR-ready story, not a falsely ready commitment.

#### G9 — Non-functional acceptance across every epic (P0 gates)

- **Accessibility:** target WCAG2.2AA for changed journeys: keyboard, unobscured visible
  focus, names, logical DOM order, quiet status, non-color selection, contrast, reduced
  motion and zoom/reflow. Prefer44px targets; justify exceptions. Test320/375/desktop,
  200% text and400% zoom/reflow; touch and real AT separately from headless evidence.
- **Performance:** measure the reference host with realistic1,500/10,000-image sets.
  Proposed budgets:≤60rows/page, no full-resolution offscreen thumbnails/unbounded
  mounted collections, local feedback≤100ms, first useful page≤2s on documented LAN
  and cache conditions. Validate/adjust before readiness. Separate provider latency;
  measure payload/DOM/RSS/CPU as needed, never invent efficiency. Index/virtualize only
  on evidence.
- **Consistency/durability:** query/sort/count share membership and stable ties;
  obsolete-response isolation, explicit concurrency, disk/cold-reload confirmation.
  Test refresh/removal during inspection, missing media/disk failure; preserve playback
  and metadata across all supported writers/rollback.
- **Privacy/security:** keep private admin boundaries private, sanitize rendered text,
  validate queries/attributes/references; no traversal, arbitrary fetch/SSRF or browser/
  log secrets. No new exposure/credentials assumptions or claim of hostile-client
  hardening. Respect licenses/attribution/retention; available references are not
  permission to copy, redistribute or permanently cache originals.
- **Resilience/polish:** distinguish loading/empty/no-match/partial/offline/unavailable/
  read-error/write-error; retries preserve work. Images/long text must not move targets
  or overflow. Define focus/back/scroll/drafts/dark contrast for every state; media
  failure never triggers curation/playback writes.
- **Maintainability/delivery:** pure query/projection/selection with explicit I/O reuse
  existing owners. No parallel library store, mandatory framework or background index
  without need. Inspect configuration/writer consumers, measure complexity, simplify
  existing paths and retain meaningful regressions/negative controls and limitations.

### Metadata foundation

- **Accepted source-only:** canonical `rating: null` for new/missing scores and explicit reset, with matching live admission, persistence, Google refresh and both admin controls. Existing defined scores are preserved, not reclassified.
- **Released in1.1.11 — configurable unrated playback weight.**
  One existing global playback setting accepts an integer2–10, default10 for
  compatibility. Only nullish photo scores use it; no stored Unrated or explicit
  legacy score is rewritten or assigned new provenance. Weighted and smart-feed
  selectors, domain-state adapter and app wrapper share the policy. Bans/broken/
  keyword/time exclusions, equal pool selection/rotation and sequential playback
  retain their existing contracts. System→General offers a compact explicit-save
  keyboard/mobile form, explains that effective weight is not a human rating,
  and keeps newer drafts across delayed acknowledgements. Failures keep the draft
  and offer identical-value retry through the existing strict preference sink.
  Persist through the existing collection snapshot, preserving unrelated fields;
  no new store/dependency/controller, source-policy or identity migration.
  Accepted source:958shared/371native checks, lint/private build and35
  built-browser journeys pass. Strict remains203 inherited, zero added/removed.
  Deterministic old-fallback, disabled-writer/old-codec and nonconfirming-response
  controls detect the corresponding regressions. Independent R1 review and parent
  source acceptance complete; later1.1.11 rollout is recorded above, without live-setting writes.
  Initial source acceptance excluded rollout; separately authorized1.1.11 is recorded above. Older writers omit the new preference; an authorized downgrade
  must preserve it separately and reconcile into latest data, not restore an old
  whole snapshot. Physical/AT and live preference-save acceptance remain unverified.
- Keep rating`1` as banned and `isBroken` as a separate exclusion. Going forward numeric scores are explicit selections; do not infer human/default provenance for existing values.
- Extend image metadata to support:
  - acquisition timestamp (`addedAt`)
  - human rating
  - AI-derived tags and keyword matches
  - exclusion or mismatch signals
  - optional description or caption
  - provenance and source flags
  - visibility and share eligibility
- **Delivered in 1.1.0:** admin-authored comments alongside image ratings,
  distinct from captions and AI descriptions and private by default. One comment
  follows the same identity across pools and supported refresh/reconstruction;
  see the [accepted milestone and explicit limits](#selected-milestone-private-photo-comments--2026-11-25).

### Advisory AI metadata

- Store detected concepts, confidence, and mismatch warnings as advisory metadata.
- Keep human ratings and exclusions authoritative unless explicit automation is added later.
- Treat vision-generated descriptions the same way: persisted metadata first, optional policy later.

### Local platform work

- **Blue light filter — accepted source-only, 2026-11-27.**
  Manual, off-default warm TV presentation through System → General. A single
  boolean uses existing widget/state/REST/socket/collections boundaries; no
  intensity, scheduler or separate store. Explicit TV mode warms images,
  portrait pairs and widget/settings layers; remote and automatic/admin preview
  keep original colors. Source image bytes are unchanged. Save failures offer
  an identical-value retry; unrelated saves retain the preference. Older writers
  drop the field: preserve it separately on downgrade and merge into latest data
  before forward return, never restore an old collections file over newer edits.
  Route/socket/disk and built-browser fixtures cover the contract; physical-TV
  color judgment and assistive-technology testing remain unverified. Source only;
  this milestone does not authorize a release or claim medical/power benefits.
  Independent review accepted the exact candidate; required tests/lint/private
  build and 28 built-browser journeys passed. Strict diagnostics remain inherited
  (203, zero additions); physical and downgrade limits above remain open.
  No automatic next sprint or reminder is selected.
- Add a background job subsystem for recrawls, vision analysis, later AI generation, and sensor polling or ingestion.
- Add a typed frontend API client as the transport boundary for the remote UI.
- Add a persistent admin control to hide the city/region label on the TV weather
  card independently of the weather widget. Hiding the label must not disable
  location selection, forecasts, or weather-based photo selection; keep the
  location available where needed in the admin UI.
  **Feedback clarified by Alex, 2026-11-24:** for a single current location the
  label is usually redundant; make its screensaver-side display optional. A
  future multi-location forecast may make explicit labels useful again, but this
  option does not commission multi-location tracking. Reuse one existing
  presentation-setting boundary, not a second location model. Test persistence,
  hidden/shown TV layout and unchanged forecast/location-dependent behavior.
  **Selected, 2026-11-24:** the second commissioned sequence implements this
  existing Phase1 item through the current widget/collection boundary.
  **Delivered in1.0.2:** remote System→General and TV widget settings expose
  “Show weather location.” Existing/legacy snapshots default visible; hiding
  persists and forecasts remain enabled. Both layouts and synchronization/reload
  behavior pass headless checks; the rebuilt native release is live. This is
  presentation only, not multi-location support or physical-TV visual acceptance.

### Photo source investigation

- Investigate subscribing to Unsplash collections as a distinct feed option
  alongside existing keyword search. Verify supported APIs, authorization,
  attribution, licensing and rate limits before choosing an implementation;
  evaluate collection identifiers, periodic refresh, removed items, duplicates,
  failures, and existing pool lifecycle and metadata-preservation rules. Record
  feasibility and tradeoffs before committing to a subscription design.

**Feasibility checkpoint (2026-12-02; no integration commissioned):**
- Unsplash's [official API documentation](https://unsplash.com/documentation#get-a-collections-photos)
  describes `GET /collections/:id/photos`, paginated `page`/`per_page` and
  optional orientation/order. Public requests use an application access key;
  private/user-specific collections require user authorization. Pagination defaults
  to 10 and max 30. The same documentation says demo 50 requests/hour and
  approved production 1,000/hour; actual account headers and terms must govern,
  not a hardcoded entitlement.
- Official [API guidelines](https://help.unsplash.com/en/articles/2511245-unsplash-api-guidelines)
  require API photo URLs to be hotlinked, photographer/Unsplash attribution and
  profile links, confidential keys and download-event tracking for applicable
  user selections. Their [image URL guidance](https://unsplash.com/documentation#dynamically-resizable-images)
  requires retaining `ixid`; [download guidance](https://help.unsplash.com/en/articles/2511258-guideline-triggering-a-download)
  says use the returned `download_location` with its parameters and authorization.
  The guidelines also prohibit replicating core Unsplash experiences including
  wallpaper applications and describe the API as non-automated; applicability to
  Lumina's use and any permission or exception are **not established**. Do not
  assume a personal project or a demo key overrides those restrictions.
- Current [crawler](server/services/crawler.js) uses undocumented
  `unsplash.com/napi/search/photos`, not the documented API collection endpoint;
  it strips the original URL query before adding image transforms and stores
  author name rather than the official API's profile/download fields. Dashboard
  and Gallery display author text; a source search found no `download_location`
  or Unsplash UTM implementation in server/client source. This is a compatibility
  and provider-policy risk for any official API adoption, not proof that an
  `ixid` existed in current NAPI results or a legal determination about existing
  private use. The undocumented path can change without the documented API's
  deprecation notice. Existing Unsplash behavior was not changed by this review.
- **Malformed-row safety (deployed in 1.1.58):** `fa0db09` skips malformed
  rows and retains valid results later in the same response instead of aborting
  them. After a malformed row it stops remaining Unsplash work for that pass;
  `f78ee18` reports the partial result through existing provider/job warnings.
  Other providers and cached data remain available. Existing premium exclusions,
  normal query limits and URL transformations remain unchanged. Offline fixture
  tests do not validate the NAPI path, resolve official API terms, or authorize
  a new collection subscription.
- **Decision:** do not implement an automated collection subscription on the
  official API until the applicable wallpaper/automation policy and credentials
  are resolved. No permission has been obtained or provider contacted. A viable
  authorized design would need source-qualified collection/photo IDs separate
  from expiring image URLs, retained attribution/profile and tracking metadata,
  preserved `ixid`, bounded paging/quota, conditional user-action tracking,
  safe URL allowlists and explicit unavailable/rate-limited states. A partial or
  failed page must never imply deletion; reconcile removals only after an
  authoritative complete observation, preserve human edits and other-pool
  membership, and qualify old writers/rollback under G0.2/G0.3. Compare that
  against retaining the current behavior unchanged; neither alternative approves
  a migration, a provider request or a background sync. Reassess official terms
  when selected and do not contact a person without Alex's explicit authorization.

### TypeScript Migration (Transition Bridge)

**Runtime upgrade candidate — Alex, 2026-11-23.** Evaluate a newer supported
Node.js release to enable useful recent language/runtime features and simplify
TypeScript/tooling where appropriate. This is a planned evaluation, not a runtime
change or a premature TypeScript rewrite. Select the target from current upstream
support status and a concrete feature payoff, not merely the highest version.
**Qualification accepted, 2026-11-24:** the commissioned runtime/release slice
selects official LTS/security Node 26.13.1, declared once in `.nvmrc`. It exposes
native Temporal, Map upsert and iterator composition without adding polyfills;
using these APIs remains a separate, need-driven code choice. Locked-dependency
suites, native history compatibility and headless/client-build checks pass.
The existing service/launcher are aligned; native promotion/live acceptance completed
for release1.0.1. The owner verified process, served assets, HTTP/Socket.IO and
private-data preservation. Editing the pin alone still does not authorize deployment.

- Compare the current application runtime with the candidate using the locked
  dependencies, native-addon compatibility, full tests, strict diagnostic
  baseline and relevant client build checks. Browser language targets remain a
  separate decision; a server upgrade does not upgrade the kiosk browser.
- Verify the developer/test commands, launchers and existing service resolve the
  intended runtime consistently. Keep the node-agent runtime independent; do not
  silently change a global/default runtime or duplicate version configuration.
- Retain the current runtime, define a scoped rollback, and qualify candidate
  failure/recovery before any separately commissioned service switch. Record
  benefits, incompatibilities and the go/no-go decision in the developer journal.


Convert the stabilized local codebase to TypeScript to build a bulletproof type contract before expanding into Phase 2's public services and third-party sensors.

- **Frontend Migration**:
  - Configure `tsconfig.json` in the Vite client.
  - Rename `.js`/`.jsx` files to `.ts`/`.tsx`.
  - Type-safe React components, canvas bokeh particle engine, state selectors, and hooks.
  - Integrate type definitions for Socket.io-client.
- **Backend Domain Migration**:
  - Convert `server/domain/` from JSDoc `@ts-check` JS files to native `.ts` files.
  - Establish compile-time validation for the command reducer, selectors, and state models.
- **Backend Service & Daemon Migration**:
  - Use the qualified project runtime's supported native type stripping for an erasable TypeScript subset, or standard transpilation where language/tooling semantics require it. Verify module resolution and non-erasable constructs before migration; do not copy obsolete runtime flags.
  - Ensure the regression test runner (`run-tests.js`) and integration tests are updated to support TypeScript imports without breaking the zero-dependency execution model.

## Phase 2

Goal: make Lumina socially extensible and context-aware without mixing public and private data.

### Public sharing service

- Build a separate first-party online service that connects to Lumina instances through an API.
- Support public pools, feed definitions, public image ratings, public image metadata, and shared collection import or export.
- Base the service on Phase 1 export/import and metadata contracts.

### Privacy boundary

- Do not publish Google Photos content.
- Do not publish local secrets, tokens, or private host/runtime configuration.
- Merge shared ratings and descriptions by stable public asset identity only for share-eligible assets.

### Review workflows

- Gallery unrated/search and reversible bulk curation are planned in the
  [gallery experience epics G3/G7](#gallery-experience--planned-epics-and-sequenced-user-stories),
  not a second workflow backlog. Cross-library coverage reporting remains separate.
- Add publish-facing AI review that surfaces keyword mismatches, exclusion warnings, and missing descriptions before publish.
- Persist generated descriptions for analyzable public-safe items, but only expose them publicly for non-private assets.

### Local sensor platform

- Initial Ecowitt GW1200 adapter slice is implemented: normalized indoor readings are available through a read-only API and an intentionally subordinate weather-card presentation, with stale fallback and independent outdoor-weather behavior.
- Add a normalized local sensor platform with Ecowitt as the first adapter.
- Ingest local-device readings through a general adapter model rather than device-specific UI wiring.
- Done: normalized GW1200 readings are recorded as one latest snapshot per UTC hour in the local `sensor_history.db` SQLite database, with outdoor Open-Meteo fields included when available.
- Done: history is exposed through `GET /api/environment/history` and CSV/JSON export through `GET /api/environment/history/export?format=csv` (with `/api/environment/export` as a short alias) for Grafana integration and direct downloads.
- Done: rolling day/night temperature and humidity aggregates are exposed through `GET /api/environment/history/stats` with bounded day-window parameters.
- Done: each hourly history row preserves the complete Ecowitt `get_livedata_info` payload under `gateway_metrics`, so optional rain, wind, UV/light, lightning, air-quality, soil, leaf, leak, distance, and multichannel sensor blocks are retained without schema changes.
- Done: introduced a general capability-aware sensor adapter platform; Ecowitt GW1200 is now the first registered adapter rather than the platform contract itself, with adapter discovery at `GET /api/environment/adapters`.
- Have widgets consume normalized sensor records plus source/device capability metadata.
- **Environment admin partial-read recovery — independently accepted, released in1.1.33,2026-11-30.**
  Selected follow-on milestone1 repairs a demonstrated admin availability gap:
  on the exact1.1.32 build, history503 discards valid current/settings/adapter
  replies, falsely showing Backend unavailable, No devices and0history. Initial
  settings/adapter failure also lacks a recovery action without remounting.
  The existing Environment view now admits independent resource successes and
  offers scoped keyboard/44px retries. Failed refreshes retain previously loaded
  readings/snapshots with an unconfirmed cue and original timestamps; unknown
  settings/history are not known empty catalogues. Genuine empty responses stay
  distinct. History copy describes the recent loaded rows, not total storage.
  Retrying reads never reloads known settings or erases device/units/JSON drafts;
  the existing save reconciliation remains separate. Per-resource mounted tickets
  prevent duplicate/obsolete read admission, including old owners and pre-save
  observations after an accepted explicit settings save. Pending Retry stays
  focusable with aria-disabled and moves focus only when the user remains on it.
  The existing60second current/history cadence and24row request stay unchanged;
  no new timer/store/controller/API/dependency/backend/provider/schema or C4 redraw.
  The environment GET can poll a device, so every source fixture intercepts it:
  no live/private/provider probes, actual settings writes or physical-health claim.
  Existing best-effort settings persistence, whole-settings save/conflict semantics,
  history storage, TV/weather plots and source/location policies are unchanged.
  Vision overflow, G4/G5/manual feeds, outdoor provenance, weatherTTL/ABA,
  Spotlight and further milestones remain excluded. Parent exact binding and
  independent R1 review ACCEPT qualify the frozen source; focused actual built
  probes cover partial/malformed/retained/empty history, pending Retry focus and
  duplicate suppression, preserved drafts and disposed settings replies.
  Bound967shared/lint/privatebuild/2affectedbrowser evidence and exact retained
  478native/13sensor/3compiler/9strictzero-added mapping remain valid; acceptance
  changes only this status prose, without redundant heavy reruns.
  Separately authorized release1.1.33 now ships this source with fresh native/core,
  actual1.1.32 rollback, preservation and guarded zero-mutation served-UI checks.
  Source acceptance remains separate from rollout authority; no next-source work
  follows without parent admission. Source evidence:
  `.agents/instruction-archives/environment-admin-recovery-20261130/acceptance.json`;
  release: `.agents/instruction-archives/environment-admin-recovery-release-20261130/handoff.json`.
- **RELEASED in1.1.7 — compact timestamp-aware indoor temperature/humidity trends.**
  Initial scope is indoor only: outdoor history stamps cached weather with indoor
  poll time, so outdoor observation freshness cannot be proven. Historical device
  labels are constant; new observations carry an opaque configured-profile/URL key
  in the existing device column, no schema/data migration. Legacy unproven rows
  stay silent. Compare nearest observation24elapsed hours earlier within1hour;
  current reading <=10minutes old, no future timestamp, matching source/device and
  exact finite configured location; finite real metrics only. Label “vs ~24h ago”,
  signed temperature delta in display units and humidity percentage points, no
  charts/new timer/store. Missing/stale/failure/incomparable contexts render nothing.
  Preserve other display/settings behavior. Narrow-screen qualification exposed
  existing480px weather-card clipping and an implicit credits column: stack the
  existing widgets below1000px without dropping forecasts; desktop layout unchanged.
  Opaque identity is configured connection/profile, not physical hardware attestation;
  no detection of an unconfigured relocation. New history may need a day to qualify.
  Independent review accepted; 958 assertions/345 native cases, lint, build and
  26 browser cases passed with exact candidate evidence. Initial source acceptance
  excluded deployment/push; the separately authorized1.1.7 release is recorded above.
  **Short-height follow-up — independently reviewed and released in1.1.12.**
  Built baseline reproduces attribution clipping at320x568 (more with the optional
  badge/long metadata), severe568x320 overflow, and badge/split-credit collisions.
  Existing short-screen CSS now composes clock/weather/indoor/trend/three forecasts
  and attribution below the top controls; no forecast or unique credit is hidden.
  The optional badge stays clear of split attribution. Short landscape pairs use
  a labeled Left/Right credit rail, retaining original image/crop layouts; ordinary
  desktop/tall clock/weather geometry remains unchanged. One Google capture-date
  caption is consolidated into the existing attribution card instead of competing
  duplicate overlays. No new store/timer/dependency/controller or preference change.
  Bounded matrix:320x568,375x667,568x320,1280x720,1920x1080,900x1400;
  split/non-split and badgeon/off, regular/long metadata plus Google capture date.
  Short-screen text stays at least12px; title/location can clamp to2lines, author/
  category to1line, and split labels remain single-line. Desktop/tall attribution
  allows3title lines and2author/category lines for long values. Full strings remain in
  DOM/title attributes, not a promise of full text or touch/AT disclosure on-screen.
  Synthetic QR geometry is qualified, not scanning. Physical-TV/AT and arbitrary
  viewport/font/metadata fit remain unverified. Existing tall/desktop imagery and
  blue-light behavior are retained. Fresh958shared/371native checks, lint/private
  build and44browser journeys pass;54paired matrix combinations have zero final
  widget overflow/collisions and tall/desktop clock/weather edges match within1px.
  Strict remains203 inherited, zero added/removed. The same old-assets oracle
  fails on320x568 credit overflow. Independent review accepted after192 optional-widget
  combinations and6Google layouts. Initial source acceptance was source-only; the
  separately authorized1.1.12 rollout is recorded above. Physical acceptance remains
  outstanding. No automatic continuation selected.
- **Tiny indoor temperature/humidity sparkline — released in1.1.19, 2026-11-28.**
  The separately commissioned candidate uses the existing environment/history path,
  not a chart framework or extra request owner. See the current release
  checkpoint above for scope and evidence. Outdoor timestamps remain unproven, so
  outdoor series are deferred. Configured-profile identity is not hardware
  attestation; an unconfigured physical move/replacement remains undetectable.
  Hourly storage replaces the current hour's observation rather than preserving
  every poll. Draw only those retained points, with independent numeric scales and
  explicit gaps/coverage; no implied full-day sampling or new hardware precision.
  Released1.1.7 delta/no-chart behavior above is historical, not a chart prohibition.
  Independent source acceptance and separately authorized1.1.19 rollout are complete.

## Phase 3

Goal: expand Lumina from a static-photo ambient display into a broader media engine.

### Rich playback

- Add video playback before AI image generation.
- Start with long-form ambient video sources such as fireplace, nature, and walking loops.
- Model video as a first-class media type rather than a photo-source hack.

### Generative media

- Add AI image generation on demand after the playback model is stable.
- Treat generated images as another provider class with prompt, settings, moderation, and provenance metadata.
- Persist generation metadata separately from human ratings.

### Platform reuse

- Reuse the background job subsystem for video refresh, vision analysis, public publishing/import, AI generation, and sensor polling.
- Keep widget consumers adapter-agnostic so more sensor sources can be added later without changing the rendering layer.

## Domain Additions

- `rating: number | null`
- configurable unrated-selection policy
- AI analysis metadata with confidence and provenance
- optional image description or caption
- public/private/share-eligibility flags
- media-type abstraction for photo, video, and generated assets
- normalized sensor/device readings and device capability metadata

## Acceptance Plan

### Phase 1

- Remote/admin flows work with REST mutations as the default path.
- Socket disconnects do not break correctness of persistence or controls.
- Unrated items remain stored as `null`.
- AI analysis is persisted as advisory metadata and does not silently override human judgment.
- Admin image comments survive supported refresh and restart paths, remain
  independent of ratings and captions, and are private by default.
- Hiding the city/region label persists and leaves weather data and
  location-dependent behavior intact.
- Unsplash collection feasibility documents API/policy constraints and a
  refresh-and-identity design or a clear reason not to proceed.
- Domain tests cover REST and socket adapters producing the same command semantics.

### TypeScript Migration (Transition Bridge)

- Frontend runs entirely on TypeScript (.ts/.tsx) with Vite compiler checks passing.
- Backend uses the qualified runtime's supported erasable-TypeScript execution or standard build transpilation, with module/language compatibility tested.
- Domain logic compiles under strict mode and all existing `run-tests.js` tests execute successfully without errors.
- The TV client stays within a measured memory budget on the reference host. The
  existing sub-80MB aspiration must be validated against total process RSS and
  GPU allocations, separately from the V8 heap limit.

### Phase 2

- Public bundle export excludes private feeds and secrets.
- Shared ratings, descriptions, and analysis round-trip cleanly between local instance and the public service.
- Publish flows omit non-shareable assets such as Google Photos.
- Ecowitt-class devices ingest into normalized sensor records that the UI can render without device-specific logic.
- Hourly sensor snapshots are recorded into local SQLite database and served via REST query/export API for Grafana.
- Indoor temperature/humidity candidate includes a tiny sparkline with two
  distinguishable lines sharing an explicit time window, readable units/labels
  and non-color-only identification. Acceptance covers proven indoor
  sources, time boundaries, missing/sparse/stale/incomparable history without
  fabricated points, honest unlike-unit presentation and bounded readable
  short-screen geometry. Outdoor provenance remains deferred; the indoor slice is
  independently accepted and released in1.1.19 at the qualified boundaries above.

### Phase 3

- Video playback fits the same backend playback state model without photo-specific hacks.
- AI generation runs as asynchronous jobs with observable status and persisted results.
- Additional sensor adapters can be added without changing widget consumers.

### Continuous guardrails

- Keep `npm test` as the regression gate.
- Expand pure domain tests before UI tests whenever possible.
- Preserve transport-parity tests during the migration window.

## Defaults

- Three phases.
- First-party public sharing service in Phase 2.
- Selective FP-library adoption only when it improves clarity.
- Canonical unrated model: `null`.
- AI keyword and exclusion analysis stays advisory by default.
- Vision descriptions are stored for analyzable public-safe items, but shared only for non-private assets.
- General local sensor platform, with Ecowitt first.
- Video before AI generation.
- Blue light filter belongs in Phase 1.
- Typed frontend API client, public bundle contracts, source/device capability metadata, and background jobs are part of the intended platform foundation rather than optional extras.
- TypeScript migration happens as a transition bridge between Phase 1 and Phase 2.

## Resource pressure follow-up (2026-10-25)

- Done: the Lumina user service uses `MemoryHigh=1536M` and `MemoryMax=2G`;
  active manual pools recover from OOM or service restarts. The 2 GiB ceiling
  leaves headroom above the measured 1.4 GiB peak on the 8 GiB reference host.
- Next: collect several days of `MemoryCurrent`, `MemoryPeak`, and `memory.events`
  data under ordinary kiosk use. Revisit the ceiling only from those measurements;
  investigate host-wide pressure separately from Node.js heap growth.
- **Existing-counter snapshot, 2026-12-02 18:21 UTC:** the active 1.1.58
  `lumina.service` cgroup reported approximately 890 MiB current, 1,135 MiB peak,
  and zero `high`, `max`, `oom` or `oom_kill` events since its 18:19 restart.
  Systemd journal summaries for 31 completed lifetimes in the preceding three-day
  window reported per-lifetime peaks of approximately 260–1,331 MiB and swap
  peaks of 44–456 MiB; this window includes frequent maintenance restarts, not
  continuous ordinary-use sampling. The owned TV browser can span a sibling
  cgroup, so service counters are not whole-display or host pressure. These
  existing counters need no new collector, but do not establish GPU, physical
  image-swap, several-days continuous use or a safe revised budget.

## Detailed findings and acceptance history (2026-10-04 onward)

These detailed findings and historical acceptance records support the milestone
portfolio above; they are not a separate backlog. Individual status and deferrals
remain as stated; proposals do not imply current behavior has changed.

### Admin navigation accessibility — released in 1.1.39, 2026-11-30

Direct Control, Image Feeds and System buttons expose the active selection to
assistive technology, retain native keyboard activation, have 44px minimum
height, and wrap at enlarged text. Isolated browser checks cover selected
panel, Tab/Enter/Space, target bounds and doubled text; old assets fail the
selection oracle. Independent static and native-node evidence reviews found
no remaining source blocker. Fixture HTTP interception covers non-read API
requests only, not socket writes; physical assistive-technology and TV use
remain unverified. Source was separately promoted in 1.1.39. Evidence:
`.agents/instruction-archives/admin-navigation-accessibility-20261130/`.

### Direct photo controls accessibility — released in 1.1.40, 2026-11-30

The selected photo crop slider now has a side-aware accessible name, 44px
Direct-only target and visible keyboard focus; pairing is a native, labelled
switch with the existing selected-photo action and persistence behavior.
Isolated browser tests cover both sides, keyboard and fixture persistence;
independent review accepted the source. Existing cross-side crop debounce
behavior is unchanged, not a general concurrency guarantee. Physical AT/TV
and real provider behavior remain unverified; released in 1.1.40. Evidence:
`.agents/instruction-archives/direct-photo-control-accessibility-20261130/`.

### TV mood choices accessibility — released in 1.1.41, 2026-11-30

Four Direct Control mood choices now use native keyboard-accessible buttons
with selected state, preserving the existing theme action. At narrow widths
and enlarged text, the mood grid and adjacent manual controls reflow. Empty
state follows the existing displayed Zen default; unknown themes are not
invented as a selection. Independent source review and fixture keyboard,
state, patch and responsive checks passed; physical TV/AT and live persistence
remain unverified. Released in 1.1.41. Evidence:
`.agents/instruction-archives/mood-choice-accessibility-20261130/`.

### Rating Deck photo controls accessibility — released in 1.1.42, 2026-11-30

The independent Rating Deck crop slider has an accessible name, visible focus
and 44px target; portrait pairing is a stable labelled native switch. Selected
photo actions and storage are unchanged. Narrow enlarged-text navigation, crop
and pairing rows reflow. Independent review and isolated keyboard/pointer,
selected-photo persistence and adjacent Deck checks passed. This is not a
physical TV/AT, provider or live-data guarantee; released in 1.1.42.
Evidence: `.agents/instruction-archives/deck-photo-control-accessibility-20261130/`.

### General range controls accessibility — released in 1.1.43, 2026-11-30

The split crop balance and evening/night ratio ranges have accessible names,
visible focus, 44px targets and narrow enlarged-text reflow. Existing defaults,
conditional display, bounds, steps and actions remained unchanged in 1.1.43.
Split crop changed to an explicit draft/save in 1.1.77. Independent review and
isolated keyboard/pointer, exact fixture PATCH, boundary and
responsive checks passed. Released in 1.1.43.
Production persistence, physical TV/touch and assistive technology remain
unverified. Evidence: `.agents/instruction-archives/general-range-accessibility-20261130/`.

### Future product idea — simple admin mode (Alex, 2026-11-30)

Consider a **simple mode** for the admin section that shows only the most
important controls. Other settings should start with reasonable defaults and
remain available to change in normal mode. Define which controls are essential
and what the defaults should be through a UI/UX review before implementation.
Switching modes must not silently reset existing settings or overwrite changes
made in normal mode; hidden controls retain their actual values. Decide the
initial mode, how users discover and switch modes, and how mode preference is
remembered as part of the design. This is a future roadmap idea, not selected
implementation work or a change to current priorities.

### Vision settings discoverability — released in 1.1.43, 2026-11-30

System > General exposes the existing primary and fallback Vision settings even
when News & Weather Mood is off. The fields have associated labels and visible
focus; the fallback consent switch supports keyboard interaction, and narrow
layouts reflow. Existing configuration actions and fallback consent behavior are
unchanged. Independent source review and isolated fixture checks passed. This
is released in 1.1.43; it does not repair or establish provider
availability, actual settings durability, physical touch or assistive technology.
Evidence: `.agents/instruction-archives/vision-discovery-20261130/`.

### Rating Deck curation hierarchy — released in 1.1.44, 2026-11-30

The deck's expanded curation editor keeps its save scope, score-1 playback
warning, selected photo and existing save/conflict status visible, while a
keyboard-accessible disclosure groups draft details and saved occurrences.
Same-fixture measurements show a shorter editor at narrow and wide widths;
selection, persistence, conflicts and Direct/Gallery presentation are unchanged.
Independent review and isolated desktop/mobile, 200%-text, draft and failure
journeys passed. Released in 1.1.44; actual touch, assistive
technology and production persistence remain unverified. This is one bounded
step, not a claim that the entire Image Feeds tab is redesigned. Evidence:
`.agents/instruction-archives/deck-hierarchy-20261130/`.

### Compact Scenic Feed Source Manager — released in 1.1.45, 2026-11-30

Each source keeps its name, on/off state and request status visible. Parameter
editors open on demand with configured counts; per-pool drafts and expansion
survive panel navigation, and failures keep visible recovery actions. Keyboard
focus stays on an open editor or visible status. Paired fixtures show a shorter
source grid at narrow and wide sizes; source settlement, pool and arrangement
journeys and independent review passed. Released in 1.1.45;
actual providers, storage durability, physical touch and assistive technology
remain unverified. This is one bounded part of the wider Image Feeds UX request.
Evidence: `.agents/instruction-archives/source-compact-20261130/`.

### Google Photos Picker setup — released in 1.1.46, 2026-11-30

The setup fields have associated labels, keyboard focus and useful missing-field
and unconfirmed-save feedback. A bounded request prevents indefinite UI locking;
no retry is automatic, and a late success cannot navigate after leaving the
Image Feeds view. A confirmed save after departure offers an explicit continue
link. Credential save and Google authorization remain distinct. A timed-out
server write may still have succeeded; manual retry can overlap a late write,
since the endpoint has no conditional-write contract. Independent review and
isolated fake-credential/browser tests passed. Released in 1.1.46; real
credentials, storage and Google authorization were not tested.
Evidence: `.agents/instruction-archives/google-picker-setup-20261130/`.

### Vision configured-model discovery — source accepted, 2026-11-30

An explicitly configured model is selected when the configured provider
catalog lists its exact ID, even when its name lacks Vision keywords; automatic
discovery retains the existing conservative name heuristic. The optional
primary API key is supplied to the catalog, with authenticated redirects
rejected. Independent review and isolated mock/loopback tests passed. A listed
model is an operator choice, not proof that it accepts images. This milestone
is source-only: no version bump, push or deployment. The currently configured
model was absent from the live primary catalog; actual Vision inference and
provider recovery remain open, as do existing fallback-consent semantics.
Evidence: `.agents/instruction-archives/vision-model-selection-20261130/`.

### Product feedback — Vision and Image Feeds (Alex, 2026-11-30)

- **Vision analysis setup and recovery.** Investigate why analysis is failing
  and make its provider/model setup discoverable and configurable in the admin
  experience. Existing primary and fallback fields are nested under News &
  Weather Mood and hidden while that toggle is off; they are not hardcoded.
  Trace runtime/provider availability before deciding the recovery repair. Preserve credentials securely, existing
  settings and user data; provide honest actionable status for unavailable
  providers/models, test configuration persistence and failure/recovery, and
  do not assume live provider availability from a fixture. Address the known
  narrow-screen Vision settings overflow as part of the relevant UX review.
  The earlier 320px overflow was addressed by the released 1.1.43 reflow; a
  later isolated 320px/1280px and simulated enlarged-root-font check found these
  fields within the viewport. This does not close the broader Vision recovery
  request or establish physical touch, assistive technology or native zoom.
- **Independent Rating Deck ergonomics.** Review the whole rating journey and
  make its layout more intuitive, ergonomic and compact while retaining photo
  context, existing selection/actions and accessibility. Evaluate narrow and
  wide screens, enlarged text, keyboard, touch targets and failure states; do
  not trade clarity or image visibility for density.
- **Image Feeds menus and forms.** Review all or most journeys in this tab,
  not only the Rating Deck, and improve them for compact, intuitive and
  ergonomic use. Preserve in-progress drafts, saved preferences and existing
  effects, and test realistic mobile/desktop and enlarged-text layouts. Sequence
  changes as bounded independently reviewed milestones rather than declaring the
  whole tab finished after a single control fix.

These are open product requests, not claims of delivery. The Vision runtime
failure already observed may have more than one cause and needs fresh diagnosis.

### High priority

- **Remember QR & IP Badge visibility; default off — Alex, 2026-11-27.**
  User reports that the badge keeps returning to on after deployments. Treat
  this as a persistence/release regression to investigate, not intended behavior.
  Default the badge to **off** when no saved preference exists. Persist an explicit
  on or off choice through the existing configuration owner, just like other
  settings; neither startup nor deployment may overwrite that saved choice.
  Preserve explicit false during defaults/migration as well as explicit true.
  **Acceptance:** isolated fresh-config startup is off; both saved off and saved
  on survive save/reload, process restart and the normal upgrade/deployment path;
  restart/deployment never re-enables a saved-off badge. Cover the existing
  configuration migration and release fixture, not only the in-memory toggle.
  **ACCEPTED, independently reviewed and released in1.1.6 — QR/IP badge persistence.** Root cause: state defaults
  the badge on, while snapshot serialization/restoration whitelist weatherLocation
  only, discarding the badge after save/restart. Persist this boolean in the same
  collection settings owner; preserve explicit true/false, default only unset off.
  Qualify actual REST/socket commands, unrelated saves, cold reconstruction,
  failed-write identical retry and release-style data reuse. No live preference
  change, deployment, other-widget persistence expansion or new store. Explicit
  badge saves use a narrow strict writer and same-value retry after applied-memory
  failure; no rollback or general transaction/retry layer. REST/socket/file tests
  and old-default/old-codec/disabled-writer controls cover this boundary. Earlier
  versions cannot retain this new preference when they rewrite snapshots; do not
  claim backward-writer preservation. Independent review accepted the frozen candidate; default-off and explicit on/off reconstruction, failed-write retry and socket containment passed. Source acceptance excluded deployment; the separately authorized1.1.6 release is recorded above.


- **Separate image identity from pool membership.**
  `server/config/collectionsCodec.js`
  currently deduplicates persisted rows by exact URL and keeps the first pool's
  row. This prevents repeated rows, but can erase a later pool's membership and
  pool-specific metadata. URL variants and expiring signed URLs can still refer
  to the same underlying media. Define a canonical media identity and represent
  one stored asset with explicit pool memberships, or explicitly document
  first-pool ownership if memberships are intentionally exclusive. Preserve
  metadata conflict rules, visible-feed uniqueness, and equal-turn pool
  playback through migration and regression coverage.
- **Make pool lifecycle limits understandable and actionable.** A policy update
  persists the new value, while crawler retention/capping runs on later crawl
  work; lowering `maxPhotos` does not itself trim the existing collection, and
  loved photos may exceed the cap. Choose whether the field is a prospective
  ingestion target or an enforceable current limit. Expose that behavior in the
  UI and, if immediate cleanup is supported, preview affected rows and preserve
  explicit loved-photo and legacy-date rules.
  **Accepted2026-11-26; released in1.1.1:**
  prospective crawl target, no immediate cleanup or hard current cap. Compact
  per-pool disclosure explains curated/loved/legacy exceptions, existing oversized
  pools, Google cached-feed reconstruction/sync/import differences, and independent
  daily local-time schedules. Per-pool pending/saved/error feedback retains drafts
  through failed/delayed saves and ignores superseded acknowledgements; no stale
  whole-state refresh. Drafts survive disclosure/focus changes in the mounted
  editor, not reload or tab navigation. Pool-policy persistence alone opts into
  propagated disk failures; other collection commands and background saves retain
  best-effort behavior. Socket errors are contained/logged with no success signal.
  A failure can leave memory changed, explicitly disclosed with retry; no rollback
  or persistence format change. Independent R1 rejected broad strict persistence;
  narrowed policy persistence and socket containment passed R2. Required959
  assertions,228 native cases,25 browser cases, lint and isolated build passed.
  Acceptance evidence is held in local project records rather than this public
  repository; it retains both reviews and exact candidates. Existing strict debt
  and headless-only UI evidence remain explicit. Source acceptance did not
  itself authorize rollout; the subsequent1.1.1 release is recorded above.
  No automatic next milestone.
- **Harden the Google OAuth callback boundary.** The current authorization URL
  has no OAuth `state` value and the callback rebuilds its redirect URI from the
  request `Host` header. Add a one-time state check and use a configured,
  trusted public origin for callback construction; cover callback mismatch and
  replay behavior with focused tests.
  **Accepted source-only, 2026-11-26:** bind each Google code callback to its initiating browser with a bounded, expiring, one-time state challenge; use an explicit HTTPS `GOOGLE_REDIRECT_URI` (loopback HTTP for development only); ignore request/forwarded host headers; preserve the local sandbox flow. Full regression/lint and nine focused OAuth scenarios pass; independent review rejected remote HTTP, then accepted the loopback-only repair. At source acceptance, actual Google login/configuration and live application were unverified; no credentials, account flow, `.env` edit, deploy, version bump or push occurred. The subsequent1.1.1 release verifies local trusted-callback/state-cookie configuration, not actual Google login. No automatic next milestone.

- **Bound failed-provider work and expose degraded capability.** The November24
  rollout found repeated Unsplash401/Reddit403 responses and aborted background
  vision analysis; the OLD process journal confirms the same provider failures
  before the runtime upgrade. Cached playback and saved data remain available.
  In a separately selected slice, classify auth/policy/rate/capability failures,
  bound retries per run instead of repeating hundreds of rejected queries, and
  present a concise degraded result through existing job/status boundaries.
  Preserve cached pools/metadata and manual-operation failure semantics. Cover
  rejected/unavailable providers and recovery with injected transport fixtures.
  Do not add a health daemon/state mirror, silently rotate credentials, enable a
  model fallback, or change source policy.
  **Second sequence, 2026-11-24:** targeted Unsplash/Reddit run-local bounds and
  request deadlines are independently accepted;12 offline cases cover rejection,
  decoding/transport/deadline failure, cache and recovery. Existing job/daily
  reporting now preserves warnings through modern and legacy events, including
  no-change passes, and clears them on recovery; independently accepted.
  **Live1.0.2 acceptance:** this crawl logged one Reddit403 and one Unsplash401,
  not one per query/pool. Wallhaven429 and AIC403 still repeat; the old process
  journal confirms both, so they remain the next concrete source-boundary
  candidates, not a new runtime regression or a claim of full provider health.
  Unavailable vision keeps its existing three-failure bound and separate auth/
  capability gate. No extra health service, retry timer or model fallback.
  **Third sequence source acceptance, 2026-11-24:** Wallhaven now shares the
  existing run-local policy across configured queries and keyless AI fallback.
  Rejections/deadlines stop later Wallhaven work, not Lexica or retained results;
  fallback identity/order/full cardinality and next-pass recovery remain covered.
  Art Institute now also receives the existing pass-local policy, preserving IIIF
  identity/base/fallback and display metadata. Both source repairs are independently
  accepted with awaited offline failures/recovery. Unsplash now retains already
  accepted fresh results after a later transport/JSON/deadline interruption in
  the same query, preserving its existing filters/identity/count and truthful
  warning. Independent differential review confirms the former loss case. Final
  **Live1.0.3 acceptance:** native rollout/lifetime/API/data checks pass. Observed
  startup has one Art Institute403, one Reddit403 and one Unsplash401; Wallhaven
  answers successful requests in that observation, so its429 branch remains an
  offline failure qualification, not an observed live429 recovery. Other providers
  and unavailable vision/auth remain open; partial/cache preservation and bounded
  rejections are not full provider recovery.

### Medium priority

- **Await legacy asynchronous regression checks — accepted,2026-11-24.**
  The eight old async assertTest callbacks and their catch-and-ignore/live-provider
  checks are removed. The existing awaited native crawler owner now covers their
  mappings, fixture-local absent credentials and real custom-keyword requests,
  with delayed transport/JSON and rejected-transport cases. A native AST inventory
  guards against direct async callbacks returning to the synchronous helper.
  The actual npm test entrypoint exits1 for an injected late NASA assertion and
  passes normally afterward:145native/922legacy/13sensor/3compiler checks.
  The legacy count fell by8 because false labels were removed, not because those
  behaviors lost coverage. This does not turn the synchronous helper into a
  general Promise-aware assertion API, qualify live providers or alter crawler
  production behavior; rendering extraction remains preserved/accepted.

- **News & Weather mood signal — accepted 2026-11-30; released in1.1.31.**
  Renewed milestone2 accepted after parent binding and independent R3 review.
  Keep the Canadian English Google News edition (`en-CA` / `CA`), which can
  include stories outside Canada; do not call it a representative global sample.
  Baseline1.1.30 treats HTML titles and empty RSS as new neutral observations,
  has unbounded fetch/body and displays cold zero-headline fallback as observed.
  The accepted source admits only direct `rss/channel/item/title` text through the
  existing lexical score/classification core. Structure-aware reading excludes
  comment/description-CDATA/nested-metadata imitations, preserves real title CDATA
  and refuses malformed/excessively nested markup and DTD/entity declarations.
  Only unprefixed, effectively unnamespaced RSS ancestry is admitted; prefix or
  default-namespace extension items/titles are not headlines. Normal `xmlns:media`
  declarations and genuine title CDATA remain compatible. Genuine neutral headlines
  and legacy raw-analysis callers remain valid. R1/R2 rejections remain retained
  history; R3 namespace repair passed independent review and the separately
  authorized1.1.31 rollout. One request-local5second fetch+body
  deadline bounds the existing attempt, with no retry/new poll. Existing app
  lifecycle and owner-local ordering suppress stopped/older publication.
  Ephemeral status and successful-check time travel in existing newsSentiment
  snapshots; invalid/unavailable replies retain last usable score/mood/time,
  never manufacture a neutral observation. Cold, usable, unavailable and retained
  results are distinct. Check time is not headline publication time.
  A direct labelled native On/Off switch supports keyboard and44px targets; news
  source/status/preference text fits320px/1280px and200percent text. Existing
  alignWeather runtime behavior is unchanged: its disk-codec omission is not
  repaired or called durable here, and news metadata is not persisted. Weather
  forecast/location/history, snow/rain precedence,80percent eligible-photo
  preference/fallback, cadence/endpoints/provider/lexicon and other settings stay
  unchanged. Guarded release checks deliver no user-data writes or explicit
  provider probes. No credentials/schema, C4/model, Spotlight or schedule changes.
  Existing neighboring
  Vision model/key columns overflow at320px; measured and deferred to separate
  settings UX, not clipped or redesigned here. Physical touch/AT/native zoom and
  live provider behavior remain unverified. Evidence owner:
  `.agents/instruction-archives/news-mood-signal-20261129/repair-r3/acceptance.json`.
- **Recoverable manual recrawl feedback — independently accepted R2, source-only/unreleased, 2026-11-30.**
  Final follow-on milestone2 repairs the existing System→General action, not the
  crawler or a new job platform. The exact1.1.33 build leaves Queueing indefinitely
  after a refused request and hides provider warnings behind a generic successful
  image-count banner. Keep request pending distinct from an observed queued/running/
  terminal job or unconfirmed receipt; retain meaningful warning/failure text and
  describe reported counts as the completion snapshot, not new images or current
  playback. Keep outcomes visible rather than resetting a newer job on an old timer.
  Offer a44px keyboard-accessible explicit re-request, with the existing server's
  semantics stated: active jobs are reused, but after completion a request starts
  another crawl. No automatic retry, status poll, forced reconnect or new endpoint.
  Modern identity/observation ordering must refuse obsolete HTTP receipts and old
  job events, while legacy-only completion and404 Socket fallback remain usable.
  Requests cannot erase other settings drafts or escape their mounted owner.
  Qualify refused/lost/malformed/held/failed/success/reused and warning responses,
  terminal-before-receipt, duplicate activation, tab changes, stale resets, mixed
  events and narrow/wide/200percent text using isolated built fixtures. Real provider
  availability, actual crawls/durable writes, physical touch/AT/native zoom and
  resource budgets are not established. Existing REST/Socket/job service, active-job
  reuse, providers/crawl policy, storage/runtime ownership and C4 boundaries stay
  unchanged. Vision overflow, G4/G5/manual feeds, identity/deletion/policy redesign,
  outdoor provenance, weatherTTL/ABA, Spotlight and schedules remain excluded.
  R2 repairs the inverse response order found in independent review: an older job
  replay during a request cannot suppress a strictly newer queued HTTP job. Compare
  modern identity/time and same-job lifecycle progression, retaining newer live
  progress over older or equal-phase receipts; tied identities and unscoped legacy
  completion remain conservative. No new network action or owner is introduced.
  Parent exact binding and independent R2 review ACCEPT close this source scope;
  the original rejection and repair evidence remain preserved. Bound 976 shared
  checks, two recrawl browser journeys, lint and unchanged strict debt qualify the
  exact source; unaffected native/sensor/compiler/adjacent checks retain their
  explicit reuse mapping. Acceptance changes only this status prose, with no
  redundant heavy reruns. Source acceptance is not rollout: version 1.1.33 and
  production assets stay unchanged, with no deploy/restart/push/live/provider work
  or next-scope admission. Evidence:
  `.agents/instruction-archives/recrawl-feedback-20261130/repair-r2/acceptance.json`.

- **Establish measured TV resource budgets.** The two-slide DOM bound and
  `--max-old-space-size=256` are implementation controls, not evidence of an
  80MB total footprint or a particular CPU reduction. Measure renderer and
  server RSS, GPU allocation where observable, idle/active CPU, and image-swap
  behavior on the reference device; then set a reproducible budget and update
  the existing sub-80MB aspiration from that evidence. An initial passive backend-active
  owner attribution is recorded in [development evidence](./docs/DEVELOPMENT_EVIDENCE.md#reference-display-resource-attribution).
  It demonstrates that the daemon unit and browser ownership can span distinct
  cgroups; it does not close the idle, GPU, physical-swap or budget requirements.
- **Automatic IP geolocation — accepted 2026-11-25; released in 1.1.0.**
  `fix(weather): bound and validate automatic location lookup` replaces insecure,
  unbounded lookup with one HTTPS request, a three-second fetch-plus-body deadline,
  finite geographic validation, exact configured fallback and manual bypass.
  Native offline service/composition tests and independent adversarial review
  verify failure, cancellation, cleanup, fresh recovery and weather/cache updates.
  **Design learning:** a headers-only timeout leaves stalled body reads unbounded;
  partial provider labels must fall back as one coherent location, never attach
  guessed names to unrelated coordinates. Keep pure unknown-to-location projection
  separate from the local async/abort shell; no new request framework or retry loop.
  **Provider decision:** ipapi.co free access is development-only, so use keyless
  HTTPS ipwho.is instead. Its [documented free tier](https://ipwhois.io/documentation)
  permits commercial use,1,000/day per client IP and no SLA. Require explicit
  success and canonical country. Check deployment terms, quota and privacy with
  schema before implementation; the late policy check caused avoidable rework.
  **Limits:** IP lookup exposes server egress IP and is approximate; manual
  selection avoids that lookup, not forecasts. Original source acceptance made
  no live-provider or physical-TV claim. At 1.1.0 promotion an upstream forecast 503
  was diagnosed against byte-identical old/new forecast code and request inputs;
  direct provider and live weather then recovered 200 without another restart.
  Provider availability remains external; physical-TV acceptance is still open.
  See [weather/location behavior](./README.md#weather-and-location) and the
  [design lesson](./DEVELOPER_LOG.md#2026-11-25--bounded-weather-location-and-provider-suitability).
- **Bounded forecast refresh/recovery — accepted2026-11-26; released in1.1.1.**
  Bound Open-Meteo headers AND body with one five-second deadline; one attempt,
  no generic request/retry framework. Preserve successful URL/query/WMO behavior.
  Periodic failure retains valid prior cache/physical state without success
  broadcast; a cold HTTP failure returns the existing500 contract without a
  poisoned cache, and the next existing trigger recovers. Location edits keep
  cache invalidation and obsolete in-flight selections must not republish it.
  Validate only required finite current temperature/code to prevent NaN physical
  state; daily schema hardening, TTL/UI, IP-lookup changes and general concurrency
  redesign stay excluded. **Source findings:** use a shared pure cache projection
  and location-selection fingerprint, not object identity or a new request store.
  Physical alignment stays last-known on failure; stale-age UI/TTL remains a
  separate possible follow-up, not a hidden freshness guarantee. Require actual
  entrypoint probes, stalled native
  headers/body cancellation, late non-cooperative outcomes, cleanup and deadline
  negative controls. Independent review accepted the frozen candidate: full959
  assertions/262native cases and lint passed;38targeted review tests plus paired
  guards-disabled controls confirmed stale-publication protection in both consumers.
  Existing strict debt remains203configured; expanded898→893, no new diagnostics.
  Unchanged frontend evidence reused only for unaffected frontend behavior.
  Follow-up opportunities remain explicit: stale-age UI/TTL, full daily schema,
  same-selection/ABA ordering and physical-display verification; none is selected
  automatically. Source acceptance was source-only; the subsequent1.1.1 release
  verified live weather recovery and retained state through the native owner.

- **Daily forecast schema resilience — independently reviewed and released in1.1.13.**
  Required current observations remain independent of unavailable daily forecasts.
  The provider boundary admits real ISO calendar dates, finite numeric WMO/max/min
  and coherent min<=max rows without coercion. Invalid consumed rows become aligned
  null/unavailable slots; unused provider daily fields remain opaque, not validated.
  The defensive legacy display selects original slots1–3 BEFORE omitting unusable
  rows, so an invalid slot zero cannot shift tomorrow or backfill later days.
  Missing/all-invalid daily data leaves current conditions visible and announces
  daily forecast unavailable; no invented0/NaN/date labels. Zero/negative values
  and unknown finite WMO fallback survive. Calendar labels use local dates rather
  than UTC-midnight conversion. No sort/contiguity/freshness or physical-location
  attestation is implied; provider slot zero still means today by contract.
  Existing cache/current/physical update, timeout, location invalidation and recovery
  ownership stay unchanged; no new store/timer/dependency/controller or live write.
  Service/actual HTTP/background and built-browser fixtures cover malformed/partial/
  misaligned/all-invalid daily, immutable data, valid recovery and normal layouts.
  Sanitizer-disabled HTTP/background oracles and the released-assets browser oracle
  detect the old failure; paired synthetic captures retain the visible rationale.
  Fresh958shared/414native tests, lint/private build and55browser journeys pass,
  including the existing54overlay layouts. Strict203 and direct-graph28diagnostics
  remain inherited, zero added. Independent review accepts the exact candidate with
  424 schema/calendar probes and nine built-browser timezone cases. Initial source
  acceptance was source-only; the separately authorized1.1.13 release is recorded
  above. No physical/provider acceptance. Generic lessons/regressions stay in existing owners.
  TTL/stale-age UI, location ABA ordering and other deferred work remain unselected.

### Backlog maintenance

- The agent guide's roadmap list named Google Photos OAuth as unimplemented,
  although credentials, token persistence, login, and callback routes already
  exist. That item is retired in favor of the callback hardening work above.
- The agent guide's geolocation item described adding a flow that already
  exists; it is replaced by the transport/resilience work above.

### Selected: Google Photos content-transfer resilience — 2026-11-26

**Accepted2026-11-26; released in1.1.4.** Independent review accepted53 media tests plus5 additional cancellation/stale-result probes; full957 assertions/315 native cases and lint pass. Existing compiler debt unchanged; exact frontend build/25 browser evidence reused. Bound each proxy/background
content attempt across headers and body with15s deadline and owned cancellation;
ignore late outcomes before any cache write. Reject empty bodies and treat empty
local files as misses, retaining safe nonempty local hits and existing containment.
Proxy failures retain502/no-success-cache behavior; downloader failures remain
per-item so later entries and the next existing trigger recover. Existing URL,
authentication and bounded Picker refresh sequencing stays unchanged. Metadata/
token/Picker control-plane deadlines, general retry framework, MIME policy,
identity migration and atomic file publication remain separate explicit deferrals.
Acceptance requires actual offline HTTP/service/downloader late/stalled/empty/
failed-body and recovery tests, not only an inner helper spy. Source acceptance was
source-only; the separately authorized1.1.4 release verified native restart,
read-only API/socket/admin behavior, exact served assets and data retention.
No Google account flow or physical-display acceptance is claimed.

Content-transfer discovery: sync persists selected metadata and returns before
its background downloads finish; metadata presence is not byte availability.
Only nonempty, completed content is accepted by the byte cache. Existing empty
files remain misses if recovery fails (no preemptive unlink); the next existing
trigger retries them. Both initial proxy candidates and its existing final Picker
content retry share the deadline. Late headers do not begin body consumption,
and late body completion cannot reach filesystem writes. Caller settlement is
bounded even if a mocked transport ignores abort; native-fetch peer cancellation
is separately checked. This does not guarantee forcibly terminating an arbitrary
noncooperative transport, cap payload size, or bound total batch/control-plane
time. Whole-body buffering, existing MIME truthiness and non-atomic writes remain
unchanged in1.1.4. Its failed writes can still leave partial nonempty files;
atomic publication is now separately source accepted below, not retroactively claimed
as part of content-transfer acceptance.


### Selected: atomic Google Photos byte-cache publication — 2026-11-27

**ACCEPTED, independently reviewed and released in1.1.5.** Replace the byte
writer shared by proxy initial/final content attempts and background downloads,
not the separate metadata JSON writer. Stage complete bytes with an exclusive
random same-directory name and0600 permissions; validate regular/single-link
descriptors, close before rename, recheck destination/staging and publish atomically.
Failed writes/renames retain prior complete destination bytes or its prior
absence/empty state, never a new partial cache hit. Cleanup unlinks only owned
staging, not an exclusive-open collision. Invalid IDs and observed unsafe targets
still fail; nofollow reads and final-target rechecks remain. Identical next
requests/triggers recover, with downloader later-item continuation.

Discovery: both existing consumers skip nonempty local content; partial in-place
writes therefore poison later recovery, even after an HTTP502. Real HTTP/service/
downloader tests inject partial writes and failed renames and inspect durable
files, not save spies. Restoring the old writer must reproduce partial-cache hits.
Open readers retain the old inode through replacement. Synchronous publication
does not interleave with same-process orphan cleanup; overlapping remote requests
use independent staging and last complete publication wins, not newest-start wins.
Cleanup failure may leave an unreachable temporary orphan; the existing orphan
cleanup can remove it. No new queue, lock, state store or retry framework.

Exclusions: fsync/power-loss durability, hostile local ancestry/staging replacement,
metadata JSON atomicity, detecting historical nonempty partial/corrupt files,
identity/MIME/size/control-plane redesign. A crashed process can leave temporary
files; no startup repair/background sweeper is introduced. Full regression/lint
and independent HTTP/downloader review qualify this source boundary, with existing
compiler debt unchanged. Scoped commits closed source acceptance; the separately authorized1.1.5 release
and push are recorded above. The historical Selected heading is
retained for stable links; the acceptance status above supersedes selection.
