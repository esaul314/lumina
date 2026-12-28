# Lumina architecture: current, target and bridge

This is the architecture decision record, not another roadmap or runtime ledger.
The executable model is [workspace.dsl](workspace.dsl); diagrams below are generated
from that single source. Product priorities remain in [ROADMAP](../../ROADMAP.md);
the ordered bridge and current checkpoint live in the
[engineering companion](../../FUNCTIONAL_REFACTOR_ROADMAP.md#architecture-bridge--2026-11-24).

## Why C4 here

C4 separates context (who/what interacts), containers (running applications/data
stores), and components (responsibilities inside the daemon). A C4 container is
NOT a request for Docker or a new service. Code-level diagrams and one node per
function would obscure the important boundaries; omit them unless a real question
needs that detail. Diagrams expose dependencies, not enforce purity or measure
performance. The import audit found the cycle; the diagram makes its direction
and the intended removal reviewable.

## Read the views

| View | Question answered |
| --- | --- |
| [System context](diagrams/context.svg) | What does Lumina interact with? |
| [Containers](diagrams/containers.svg) | What executes/stores data? The target is unchanged. |
| [Current components](diagrams/current-components.svg) | Where are responsibilities mixed or pointing backwards? |
| [Reference target components](diagrams/target-components.svg) | What should depend on what after bounded simplifications? |

![Current backend responsibilities](diagrams/current-components.svg)

![Reference target responsibilities](diagrams/target-components.svg)

CURRENT describes the source after callback injection, vision extraction, lifecycle and concrete writer injection (AR-1–AR-4), qualified in release 1.0.3, and the later deployed removal of the no-dispatch socket fallback. The private manual-feed store and its service/route boundary are also represented; it is a separate optional SQLite file, not the sensor-history database. AR-5 test navigation and the selected provider repairs are also accepted. The target is a reference responsibility view, not another runtime module queue; AR-1–AR-4 runtime bridge work is accepted at the documented source boundary.
Both component sets share one modeled daemon to make responsibility views comparable;
they do not represent two concurrent backends. The container boundaries remain the same.
Arrows describe runtime use/dependency, including injected callbacks; they are not
all static imports. AR-1 removed a fallback static back-reference and AR-2 supplied its callback from the vision-job module; the unused fallback is subsequently retired in the current source.
Views deliberately omit some startup wiring/read-model details for readability.
The current boot component uses an explicit factory. Neither view proves
multi-instance isolation or that any particular installation runs this source.

The TV and admin/remote are roles of ONE React bundle in different browsers.
Browser-local timers, preload state and UI drafts are not duplicate durable domain
stores. Collections/settings JSON, the separate Google cache JSON and local media, the sensor-history SQLite file and the optional manual-feed SQLite file are existing stores, not database-server processes. Configuring the manual-feed directory permits lazy opening; this diagram does not assert that a particular installation has an open or nonempty feed store.
The development control plane (orchestrator, task tracker and command node) is
outside Lumina's runtime: Beads is not an application dependency or state owner.

## Source-grounded observations

The initial import scan described a prior source version; the current model follows the source reviewed below.
A literal-runtime-import scan with the already installed TypeScript AST covers
91 application JS/JSX files and 169 relative edges. JSDoc imports are excluded.
The historical audit found one strongly connected set: `app.js -> sockets.js -> socketLegacyCompatibility.js -> app.js`. AR-1 removed the back-reference and AR-2 moved execution to the vision-job boundary. Current source retires the unused no-dispatch socket compatibility module altogether; sockets require the dispatcher before registering listeners. Static acyclicity is not a claim that every runtime callback points in one direction.

| Responsibility | Actual source and important qualification |
| --- | --- |
| Composition and startup | `server.js` is inert on import. When run directly it constructs an application through `server/app.js`'s exported `createApplication`, which loads adapters and may acquire the configured writer lock. `startServer` initiates listening and starts runtime work after the listener is ready; retryable `stopServer` disposes tracked resources and joins concurrent calls. The native entrypoint handles process signals. |
| Transport | `server/routes.js`, `server/sockets.js` and `server/photoLinkRoutes.js`: durable command adapters plus deliberate source-local read/auth/media and telemetry endpoints. Photo-curation reads invoke an injected saved-collection reader; occurrence-curation routes invoke an injected workflow that reads persistence and commits before publishing state. |
| Command/effect shell | `server/domain/dispatch.js` plus `snapshot.js` helpers `replaceCollections`, `applyDomainState`, `syncLegacySnapshot`: mutate caller-owned collections/legacy state, run ordered effects and emit events. Dispatch receives concrete collection/env writers through existing dependencies; it still mutates, awaits effects and emits. No direct I/O import does NOT make these helpers pure. |
| Functional core | Reducers, selectors, deterministic policy/codecs and `snapshot.js` projections `buildDomainState`/`buildSnapshot`, NOT its mutable application helpers. Relative non-dispatch domain imports in this candidate stay in domain/utilities; this excludes built-in imports and is not a purity proof. For example, occurrenceCuration imports node:crypto and creates a process-local observation key at module load. Time/RNG defaults and caller callbacks require explicit deterministic inputs. |
| Workflows | `server/jobs`, `server/runtime`, `server/services/manualFeedService.js` and the service in `server/services/photoLinks.js`: existing jobs, refresh, idle/kiosk, schedules, manual-feed and photo-link orchestration; image-analysis execution has one home in jobs/visionAnalysis, with concrete effects supplied by app. |
| External adapters | `server/services` excluding history, private-note, manual-feed and photo-link owners: network/device/desktop effects. Google Photos also owns its separate cache JSON and local media files and invokes an injected manual-feed inventory callback for guarded sync; the crawler and Google sync use shared domain retention policy. Crawler failure policy bounds Unsplash/Reddit/Wallhaven/Art Institute, including the shared Wallhaven keyless-fallback path. Unsplash retains accepted partial-query results after later request/JSON/deadline failure; other providers retain explicit limits. |
| Persistence | `server/config` codecs/writers (excluding the state singleton), `server/services/sensorHistory.js`, the local `server/services/photoComments.js` owner, the optional `server/services/manualFeedStore.js` SQLite owner, the photo-link store in `server/services/photoLinks.js` (within collections JSON), and Google Photos source cache. Keep source-specific formats and atomic file replacement; read/merge/write is not serialized against independent writers, while a configured lock coordinates cooperating participants. |
| State owner | Existing shell-owned display state/collections and necessary runtime caches; the optional manual-feed SQLite store owns its persisted feed membership. Domain and client snapshots are projections, not new authoritative stores. |
| Client boundary | `App.jsx` normalizes live snapshots; API/hooks interpret requests; `client/src/state` literal imports stay within that directory. |

Audit-baseline application sizes (physical lines, including comments/types; not a current-state mirror):
reducer 1,794; Google Photos 1,459; Image Feeds tab 1,294; crawler 1,249;
Dashboard 1,235; routes 1,012; app 742. Size guides review, not mandatory splitting.
The existing scanner's 13,393-line largest-file flag is the test runner.
Its 22 state-path references include fixtures/pure modules, not 22 demonstrated
shadow ledgers; its Python-only control-flow score does not analyze JavaScript.

The app module imports without loading adapters, opening history or scheduling
resources. Explicit construction is still effectful: config/environment reads,
snapshot normalization and source-adapter directory creation are deferred, not
called pure. The module exports an explicit factory rather than a lazy default
facade. Separate factory calls are not qualified multi-instance hosting;
module-level state remains. Startup owns history/polling/listening. Stop attempts
owned teardown, joins concurrent calls and permits cleanup retries after errors.
An acquired writer lock remains held for the process lifetime and coordinates
only cooperating writers using the same stable inode; it does not guarantee a
restart handoff. Disposal is terminal per constructed instance; a fresh
constructor/native process is simpler than an in-process Socket.IO reattachment
layer. Small in-memory handle sets/generation tokens prevent stale work; they are
not persistent runtime ledgers. Previously dispatched adapter effects are not
transactionally cancelled/rolled back; the native process/unit owns final
interruption.

Concrete persistence is now supplied by composition, not hidden dispatcher imports. Writers/thenables finish before flags/later effects/events; callers await completed dispatch rather than rely on mid-flight microtiming. The dispatcher and snapshot application helpers remain effectful shells despite their domain paths and bounded import dependencies.

The private-note owner is separate from playback state, not a universal privacy
boundary. The public snapshot redacts known fields but can preserve unfiltered
state and photo metadata. Ordinary pool export preserves saved metadata: opting
out excludes the separate note section, not arbitrary metadata or image links.
Explicit Gallery note search returns the normalized search query and match
information to the requester. These source boundaries are not a whole-codebase privacy audit.

Static acyclicity alone is insufficient: injected callbacks, mutation, ambient
time/randomness and import-time effects require behavior tests and inspection.
Do not advertise the entire domain directory or snapshot module as pure. Review initially caught that false mapping: no I/O imports does not exclude mutation. Correct the conceptual boundary without inventing a module solely to make the picture cleaner.

### Boundary check against 1.1.26 source

The private-comment REST path resolves the photo in composition and uses
`server/services/photoComments.js` as a local persistence adapter: it read/merge/
renames `privatePhotoComments` in the existing collections JSON, not live photo
rows. The conditional curated-field path uses the same REST, dispatcher and
composition boundaries and the existing collections codec. Its explicit
`set-photo-curation` branch confirms the file before updating memory or emitting
events; that ordering does not apply to generic legacy commands.

Both paths fit the modeled command, persistence and file-store relationships.
The Gallery presentation update changes none of them. No DSL/view redraw was
needed for these changes. This targeted source check is distinct from the
historical import audit and 1.0.3 runtime qualification above and below.

### Architecture-pattern sweep against 1.1.133 and later source

A fresh literal TypeScript-AST scan of 116 non-test JS/JSX/MJS application
files at the 1.1.133 baseline found 254 resolved relative import edges and no
multi-node static cycle. Client state imports remained inside that directory. This scan is limited to literal relative imports, not built-in modules, dynamic dependencies or runtime effects.
The scan found one lower-layer exception: photo-comment identity imported its
Google proxy decoder from the service cache module. That module also uses the
clock, so moving the whole cache into the pure core would misrepresent it.

The reviewed source moves the existing decoder and shared prefix to a single
domain-owned codec. Photo comments and the cache adapter use that same function;
the cache retains its actively used export. This removes the backward dependency
without a second parser, generic port or runtime state. Caller coercion and
decoding errors remain part of the contract. The private manual-feed store was
also missing from the previous container view: it is now modeled separately
from sensor history. These are source/model observations, not a live-provider,
physical-display or data-migration claim. The collections JSON's atomic file
replacement is not cross-process serialization: two existing TODO tests in
server/config/collectionsCodec.occurrence.test.js demonstrate that an independent
writer's update can be lost between read and rename. Guarded writes can detect
some conflicts but do not eliminate that race; the current design depends on a
single writer for the affected operations. Do not infer multiwriter safety from
the storage or state-owner boxes.

Absolute sizes are not a mandate to split a module. Prefer the existing explicit
composition, functional core/effect shell and bounded owner-specific services;
only introduce a pattern where it removes a demonstrated coupling or clarifies
a real failure boundary.

Other candidates are deliberately not automatic migrations:

- The manual-feed setup in the composition root includes substantial identity,
  owner-observation and callback wiring. A future bounded move into its existing
  service may improve navigation only if it actually removes composition logic
  and retains lazy opening, fail-closed source observations, writer ordering and
  teardown. It must not prejudge the separate durable-identity decision.
- The quick-setting, badge and layout save hooks look similar, but differ in
  per-field retry ownership, stale observations and retained drafts. A generic
  save framework would hide those contracts; keep the specific policies until
  an actual duplication can be removed without losing their failure behavior.
- No change remains preferable when a proposed layer only renames or forwards
  existing calls. C4 is a guide to real dependencies, not a request to create
  modules for every box.

## Target decision

Keep a modular monolith with a functional core and an explicit effect shell:

- ONE daemon and native service; existing shell-owned display state and source-specific persistent stores retain their distinct ownership.
- A composition root supplies concrete dependencies and explicitly starts/stops
  owned resources. Lower layers never load the entrypoint.
- Transport adapters decode/dispatch/present; retain deliberate source-specific
  boundary operations, not a forced command for every read.
- Reducers/selectors/codecs calculate; the existing shell interprets ordered
  effects. Inject concrete persistence callbacks when that removes real test/I/O
  coupling; no DI container, universal repository or pass-through wrapper.
- Existing jobs/runtimes own bounded workflows. Reuse the tested source request
  policy as affected providers are repaired; keep failure facts run-local.
- Client normalization and transient presentation effects retain their current
  owners. No second client state manager or server-shaped UI domain.
- Tests enforce one touched boundary at a time through the existing entrypoint.
  Move coherent bodies when it reduces navigation burden, not to meet file quotas.

Rejected now: microservices, a message broker/event bus, event sourcing, a generic
plugin/effect algebra, full TypeScript rewrite, new task synchronizer or automatic
diagram service. These add costs without evidence of a corresponding need.
A file move alone is not a simplification. Do not rename dispatch merely to make
the directory tree look pure; document the exception until a real change pays for
the move. Keep useful compatibility until measured callers/tests justify retiring it.

The bridge has bounded acceptance/removal criteria in the engineering companion.
It preserves existing product priorities, reported physical-TV limits and explicit
security/provider/strict-type debt. This audit does not silently commission those
implementation steps or claim that they are complete.

### Source-backed sweep through 1.1.147

A bounded source sweep inspected Gallery recovery, occurrence
persistence, transient media failures, display lifecycle, private search and
socket removal. The literal import scan covered 118 JS/JSX/MJS files and 278
resolved relative edges, with no multi-node static cycle; it does not prove
runtime callback direction or purity. Independent source review found that the
photo-curation reads directly use an injected saved-collection reader, while
occurrence routes invoke a workflow that reads persistence and publishes committed
changes. The current component view includes these previously omitted relationships. They predate the sweep baseline, not a new
service or a migration. The occurrence workflow commits before publication,
but JSON replacement still does not serialize independent writers. Kiosk intent
is process-local; first-restart transfer and physical display behavior remain
limited. No new layer or automatic migration is justified by this sweep.
Detailed operational verification is separate from this source review.


### Source-backed sweep through 1.1.155

A later source review includes
Gallery selection and manual-reference review, same-source replacement, and
local/Google automatic-retention protection. A manual reference is a source
occurrence, not proof that two photos are the same; browser selection and review
are transient observations, not another durable owner. The replaced member is
checked against current source observations and the feed's SQLite revision.

The current model now distinguishes the existing Google cache JSON and local
media from collections JSON and the feed SQLite file. `googlePhotos.js` directly
reads and replaces its own cache and files, calls shared retention policy, and
uses injected synchronous manual-feed inventory admission during a Picker sync.
The route's sync poller can refresh the selected in-memory photo list and emit
an uncorrelated success/failure notification; success does not wait for
background downloads, and failure does not prove no file or cache write occurred.

The local crawl snapshots reference IDs before provider I/O and rechecks the
current inventory and tagged rows before publication. The configured, existing
manual-feed store coordinates cooperating writers with SQLite `BEGIN IMMEDIATE`;
if no store exists, the empty-inventory case relies on the current single-process
owner, not a database lock. File writes and in-memory updates are not part of a
SQLite transaction and independently writing older processes are not fenced. In
particular, local crawl updates memory before its JSON writer; an unconfirmed
write can leave memory changed. Neither the diagrams nor this sweep establish
identity migration, real-provider behavior, physical display, or rollback safety.
No new service or persistence owner is proposed. Detailed review and test
evidence remain in the existing project plan.

### Source-backed sweep through 1.1.182

A bounded source review inspected the private Google review, existing feed and
comment owners, snapshot projection, slideshow delivery and current socket
adapter; it is not a full repository or independent review.

The private Picker review is ephemeral and scoped to the initiating socket and
authorization epoch. It observes existing cache/media, comment and manual-feed
owners; its legacy-data summary omits note text and owner IDs. New-only
selections use one provider listing and at most one cache publication;
overlaps require an explicit choice. A reviewed source change keeps its
pending Undo receipt in that photo's existing Google-cache row, and the public
snapshot removes that receipt. Resolving the decision rechecks the source and
image observation. A backend downgrade must account for pending receipts; old
code does not necessarily preserve or hide them.

The existing diagram's transport-to-adapter, transport-to-persistence and
adapter-to-cache relationships cover these calls; no new owner or model edge is
needed. Feed SQLite admission, the Google-cache rename and media files are not
one cross-file transaction, and uncooperative or older writers are not fenced.
An unconfigured manual-feed owner cannot provide the same review guarantees.
The source review does not establish real Google, physical-display or rollback
behavior.

The route and Google adapter have grown substantially; size alone does not
justify another layer. Their admission and I/O boundaries should be simplified
when a concrete duplicate can be removed without hiding ownership or failure
semantics. A later change removed unreachable socket acknowledgement code; existing socket and consent tests covered that cleanup.

### Source-backed sweep through 1.1.221

This bounded comparison through release 1.1.221 covered Gallery, Picker review,
requester snapshot recovery, manual-feed, private-comment and batch-report boundaries; it
is not a full repository audit or a real-provider/physical-display test.

The reviewed Google Picker is opened in the browser after server admission, and
authorization also navigates the browser to Google. The container view now
shows that existing direct browser-to-Google relationship; the daemon still owns
authenticated source operations and its cache/media. In unconfigured manual-feed
mode reviewed batch publication requires explicit acknowledgement that dormant
feed references cannot be checked; this is not proof of account ownership.

Gallery projects the current in-memory slideshow list through the existing
bounded read route. A list snapshot is neither durable source identity nor a
promise of playback. Requester-only socket snapshots reuse the existing public
projection and request marker; they do not add a second state owner or guarantee
global ordering. Private comments remain in the existing collections JSON.
Optional batch recovery reports live in browser session storage and may contain
image URLs and titles. Loading a report never replays edits; remaining or
unconfirmed items require re-review, while reported saves are historical.

These uses fit the existing transport-to-core/state and persistence edges.
SQLite feed admission, JSON/cache replacement and runtime state are not one
cross-file transaction; independent or older writers remain outside the
cooperating-writer boundary. No new service, registry or runtime layer is
justified. The socket registration cleanup was delivered in 1.1.219.

### Source-backed sweep through frontend 1.1.251

This bounded comparison covered the current Google-cache curation, manual-feed,
socket observation and batch-report boundaries. It is not a whole-repository
audit or a real-provider/physical-display test.

For eligible Google-cache curation, the command shell invokes the existing
Google adapter through a callback supplied by composition. The adapter checks
the current observation and updates the local cache before the shell applies
runtime state. The current component view shows that dependency; it neither
writes to Google Photos nor establishes a cross-process compare-and-swap.

Batch recovery reports can remain in browser session storage or be explicitly
downloaded as a user-controlled JSON file. The file can contain private image
URLs, titles and edit outcomes. Opening a report does not replay edits; it is
neither an automatic backup nor durable photo identity.

The manual-feed store, requester-only socket snapshots and source owners remain
within existing boundaries. Snapshot ordering and cross-file updates are not
global transactions; independent writers remain outside these checks.

### Source-backed sweep through frontend 1.1.269

The existing transport boundary includes a state publisher composed in the
application and used by the socket adapter. It caches a serialized photo list
and revision in memory for negotiated compact broadcasts; updated clients reuse
a matching list and request a full snapshot when needed. These caches are not
durable photo identity or a new source of truth. Initial, changed-list and
recovery snapshots remain full. HTTP compression is scoped to state and pool
routes, not media or socket traffic.

The existing atomic-file owner has a process-local mutation generation for
eligible batch-curation guards, including Google-cache edits. It is not a
durable revision, cross-process transaction or fence for independent writers.
Manual-feed batch-add Undo separately uses feed revisions and original local-source
observations; later preparation can invalidate an earlier guard. A startup
collection-load failure blocks that process's local collection saves; Google
cache and manual-feed owners remain separate.

An optional manual-feed create retry may be stored in the current browser tab.
It contains the feed name and source references and is readable by same-origin
scripts; opening it sends no write. It is not a backup or proof of identity.
The existing batch report and download privacy limits still apply.

These changes fit the existing components and relationships; no new service,
database or diagram is implied. This source comparison is not a real-provider,
independent-writer, physical-display or restore test.

### Source-backed sweep through frontend 1.1.335

The bounded comparison from public source `6ec0d259` through `d24c213`
covered the changed composition, reference-retention, private-note, Gallery,
Undo and Remote settings seams. Its 52 reachable commits include merges and
documentation; the count triggers review, not a quality score. Source-only
independent review and focused follow-ups found no reason for another runtime
component, database or service. The boot caption and local note-owner
classification are corrected in the existing model.

A configured manual-feed inventory checks selected feed IDs during admission.
The crawl snapshots local reference IDs before network I/O, then rechecks the
inventory before publication and refuses a result that drops, changes or
ambiguously aliases an affected referenced row. Missing or unsafe owners can
stop a crawl; an absent store is treated as empty only without a selected manual
feed. The crawl publication callback and writer are synchronous: a writer
failure stops the subsequent in-memory assignment, while later refresh or
broadcast failures
do not roll a successful write back. JSON replacement and SQLite admission are
not a cross-store transaction or a fence against independent writers.

Private notes remain a separate logical owner in the collection JSON, not a
playback field or a new database. The ordinary note reader and bounded explicit
review reader have different availability limits. The user-initiated Undo text
download may contain image links, titles and prior values; it is a sensitive
point-in-time report, not an importable recovery file or proof of current state.
The separate original-batch recovery JSON is an optional hint, not write authority.
A note can outlive a removed photo. These boundaries are not universal redaction,
durable photo identity, or proof that a real provider, physical display or
independent restore works. Existing slice tests and runtime evidence retain
their own scopes; the review did not run them again.

### Source-backed sweep through frontend 1.1.348

The bounded comparison from `d24c213` through `bbec86a` covered 51 reachable
commits, including merges and documentation. The system and container views
still describe the existing service and stores; no new service, store, external
dependency or authoritative state owner was found. The current component view now shows the existing
private-note source guard's read of local Google-cache observations and the
transport's direct use of that guard. The reverse component relationship is the
separate Google-sync feed-inventory check; these arrows do not establish a static
import cycle.

Private-note admission uses existing local rows and, when needed, bounded
read-only Google-cache projections plus the cache ambiguity helper. Invalid or
inconsistent observations can make a note unavailable. These reads do not call
the provider, prove account identity or form an atomic snapshot against an
independent writer. Notes remain in the collections JSON; the private-comment
command awaits its effect without rebuilding an unrelated playback snapshot.
JSON replacement, Google cache, manual-feed SQLite and in-memory publication
are not a cross-store transaction. When configured, the lock coordinates only
cooperating writers using the same stable inode.

Terminal application disposal may wait up to five seconds for the existing
CPU-policy writer after the kiosk stop completes; ordinary display stops do not
wait for that drain. A timeout reports work may still be running, not cancellation
or proof of governor restoration. Gallery thumbnail admission, source captions,
pending deletion notices and 15-second feed-read deadlines remain browser-local
observations and effects, not new durable owners or proof of photo identity.
The reviewed feed and batch controls do not automatically replay unconfirmed writes.

This was a source-backed comparison, not a whole-codebase privacy audit, a
real-provider or independent-writer test, a backup/restore rehearsal, a physical-TV
check or a measured runtime performance improvement. One independent GPT-6.2
Sol source review found the model relationship gap; its actual reasoning setting
was not exposed, and it did not run tests or inspect live data.

### Source-backed sweep through frontend 1.1.364

The bounded independent source review compared `bbec86a..39f601c` (51 reachable
commits, including merges and documentation); the later inspector-key,
stopped-link admission and restart-guidance changes through `0d1c0d2` received
separate focused reviews. The existing process and stores remain the boundaries;
no new service, database or client state owner is proposed.

Explicit photo links are user assertions between a local and a retained Google
observation, not proof of identity. The private route invokes the link service;
its store writes the existing collections JSON. During a new link, the store
synchronously invokes an injected source-confirmation callback before writing.
That reverse runtime call is not a static import cycle or a transaction across
JSON, Google cache, SQLite and memory. Notes and ratings are not merged by a link.
The route refuses a request reaching admission after application stop begins; it
cannot cancel a write already admitted. The Remote's restart guidance is an
observation of the existing paused-save response, not automatic recovery.

The link store reads the whole collection document and its 10,000-link count
limit is not a byte limit. Bounded local-pool export and private-note review read
that same document with an 8 MiB limit; strict link source review separately uses
a bounded Google-cache read, while earlier manual selection can use its ordinary
cache read. Growth can therefore affect availability; this review does not
measure a live failure or justify a new cache. The configured writer lock remains
advisory and coordinates only participants using its inode.

This source review did not run tests or inspect real provider data, physical TV,
independent writers, backup restoration or live performance. It is not milestone
acceptance or a whole-codebase privacy audit.

### Source-backed sweep through frontend 1.1.375

The bounded source review compared `0d1c0d2..83ba31e` (51 reachable commits,
including merges and documentation). The existing process, stores and modeled
components remain the boundaries. The current view already shows transport
invoking workflows; the reference view deliberately omits some read-model wiring.
An explicit saved-link review is a read, not a durable command-dispatch write.

A saved-link review reads the assertion in collections JSON, re-observes the
local collection and strict Google cache, and checks the submitted link revision
and in-process mutation generation. A ready result means the saved source-pair
fingerprint still matches; it does not prove photo or account identity, guarantee
that previews render, or form a transaction across independent writers. Notes and
ratings remain separately owned. The private response can include current source
addresses; showing the images is a separate user action.

The explicit local preview makes a browser request to the stored source or a
derived thumbnail host, which can see the IP address, requested URL and browser
origin. Its CORS fetch omits credentials and referrers, refuses redirects and
bounds the response stream and time; this is neither a domain allowlist nor network
isolation. The Google preview reads a locally cached JPEG thumbnail; this path does
not contact Google.

Manual-feed admission remains lazy. When a store is expected or a manual feed is
selected, an absent store refuses the dependent inventory or feed operation;
ordinary first use remains possible without that expectation. Playback can fall
back to an empty projection. This is not daemon-wide startup validation, a proof
that a valid replacement database is the intended one, or protection from an
uncooperative writer. The writer-lock requirement is a separate setting.

The crawler rechecks application activity after its asynchronous work. The
inventory callback itself has no lifetime check, and ordering an already-started
Picker operation against disposal was not tested. Previously dispatched adapter
effects are not transactionally cancelled. This source review does not establish
a production incident or change the deferred Picker recovery scope.

The coordinator used `openai/gpt-6.1-terra` with think max; one independent
`openai/gpt-6.2-sol` source review had no exposed reasoning setting and ran no
tests. This comparison did not inspect user photos, a real provider, physical TV,
independent writers, backup restoration or live performance. It is not milestone
acceptance, a whole-codebase privacy audit or a measured performance gain.

### Source-backed sweep through frontend 1.1.388

The bounded independent source comparison covered 51 reachable commits from
`83ba31e` through runtime source `0fa6f0b`. The existing daemon, stores and
components remain the ownership boundaries. Occurrence publication applies the
existing mutable snapshot helper after a confirmed commit; it does not dispatch
a command at that point. Google sync and recovery can invoke a route-supplied
protected-ID reader as an in-process callback, not a static import. The
manual-feed store also invokes its service validator synchronously under SQLite
admission; this does not create a transaction across the other file owners.

The source review identified a pre-existing possibility of losing an unsaved
credential draft after an earlier response; that UI behavior is tracked
separately. Synthetic reproduction does not establish a real incident. The
review did not test a real provider, independent
writer, backup restore, physical display or live performance. It is not milestone
acceptance or a whole-codebase privacy audit. One independent GPT-6.3 Astra
source review inspected the changed runtime paths; its reasoning setting was not
reported and it did not run tests.

## Repeat the source-backed sweep

The latest bounded sweep inspected the public runtime revision below. The
2026-12-22 development sweep covered source equivalent to `6ec0d259`, not
the later revision; equivalent files did not imply shared Git ancestry. Neither
review was a provider, physical-display, independent-writer or restore audit.
Count all reachable commits, including merges and documentation; roughly 50 is
a review trigger, not a quality score or an emergency-release gate.

```sh
baseline=0fa6f0b2523fc5126f185d6a8fe99d453b4cc7de # last source-backed sweep
git merge-base --is-ancestor "$baseline" HEAD && git rev-list --count "$baseline"..HEAD
```

Revisit the source, ownership, effects and failure paths against this record and
the C4 model during normal development, especially after substantial changes.
Check the functional-core/effect-shell boundary, persistence owners, dependencies
and lifecycle. Record the inspected revision and meaningful findings in the
project's normal review; a no-change result is valid. Update the model only when
responsibilities actually change. This is a development practice, not a watcher
or an emergency-repair gate.

## Maintain and validate without another service

Edit only workspace.dsl for modeled boundaries. Regenerate these SVGs in the same
commit when responsibilities or dependencies change; don't redraw them manually.
Update current and target views when a bridge slice is accepted. Routine leaf
features that do not change a boundary need no new diagram or history entry.
Keep this README as the rationale/source map; the companion owns task ordering.

Validated with the current official Structurizr 2026.09.19 WAR, PlantUML
1.2026.10, Java 25 and Graphviz 15.1.1. The former standalone Structurizr CLI
repository is archived. Use locally obtained, trusted tool releases; rendering
is local and does not submit the model to a diagram hosting service.

From the repository root, set `STRUCTURIZR_WAR`, `PLANTUML_JAR` and a
disposable `ARCH_OUTPUT` directory, then run:

```sh
java -jar "$STRUCTURIZR_WAR" validate -workspace docs/architecture/workspace.dsl
java -jar "$STRUCTURIZR_WAR" export -workspace docs/architecture/workspace.dsl -format plantuml -output "$ARCH_OUTPUT"
for view in context containers current-components target-components; do
  java -jar "$PLANTUML_JAR" -tsvg "$ARCH_OUTPUT/structurizr-$view.puml"
  cp "$ARCH_OUTPUT/structurizr-$view.svg" "docs/architecture/diagrams/$view.svg"
done
```

`ARCH_OUTPUT` is disposable, not another source checkout. The DSL and generated
PlantUML have no remote includes, plugins, scripts or hosted themes. Rendered
exports are read-only derivatives. Parser validity does not replace source-map
review.


## Qualified bridge boundary

The bounded bridge ships without new runtime services, repositories, schedulers or
state owners. Source/test acceptance and canonical views are distinct from runtime
evidence:1.0.3 passed native promotion and candidate-owned graceful stop/start.
The kiosk was inactive at candidate SIGTERM; natural activity dismissal/normal exit
and focused active-kiosk fixtures are separate evidence, not physical-TV proof.
The engineering checkpoint owns exact counts/coverage/next selection. Preserve the
reference target as responsibility guidance, not an unimplemented module backlog.
