# Candidate evidence and lean verification

Use the declared Node runtime on the authoritative host. This helper is a small
stdlib-only input check, not a test runner, approval gate, deployment tool or
replacement for the candidate-verification policy in CONVENTIONS.md. For a normal
committed PR, the commit and its test/review results are usually enough; use this
helper when uncommitted or isolated inputs need binding.

## Terminal kiosk CPU-policy drain

Ordinary kiosk dismissal and a later launch do not wait for CPU-policy work.
During terminal application shutdown, after the owned kiosk closes, the same
serialized policy owner is allowed up to five seconds to settle its latest work.
A timeout is reported as incomplete cleanup; in-flight or queued work may still
continue afterward. Even a settled queue does not prove the governor changed,
and this deadline is not a whole-service shutdown guarantee. A failed kiosk
close retains the existing ownership and failure behavior.

Run the following with the normal isolated fixture setup:

~~~sh
node --test server/runtime/lifecycle.test.js server/services/system.kiosk.test.js server/app.test.js
~~~

The synthetic controls cover held operations, the real deadline and concurrent
cleanup; they do not operate a real governor, prove the cause of a systemd
warning, or test a physical display.

## Crop geometry

TV single/split rendering and the corresponding Remote and Rating Deck previews
share a pure contain-to-cover dimension calculation. Each view still supplies
its own frame, crop default and vertical position and formats its own CSS; the
shared calculation does not make preview and TV layouts pixel-identical.

Run `node --test client/photoCrop.test.js` and the isolated
`LUMINA_TEST_ONLY_SPLIT_SYNC=1`, `LUMINA_TEST_ONLY_SPLIT_CROP_SAVE=1`,
`LUMINA_TEST_ONLY_DECK_CROP_HANDOFF=1` and
`LUMINA_TEST_ONLY_CROP_PREVIEW_GEOMETRY=1` browser journeys against the intended
frontend build. The latter checks both split sides and drag position, allowing one
pixel for rounded frame dimensions. These use synthetic images and do not verify
physical-TV paint.

## Explicit photo links

Run the photo-link domain, codec, service, route and application tests with the
normal isolated fixture setup, and run `node tools/photo-links.browser.cjs` at
`LUMINA_LINK_TEST_WIDTH=320` and `375`. The synthetic browser journey covers
explicit local-reference preparation, current-source review, confirmation,
source-status checks, unlink and deliberate recovery from lost acknowledgements.
The status for an accepted capture names the local or Google source and says no link was saved;
repeated captures of the same source can still produce identical status text.
`node --test client/photoLinkAnnouncement.test.js` checks the source labels.
Photo links shares the existing Gallery toolbar so its closed disclosure leaves
more room for images; the link fixture checks keyboard use and target sizes.
The two initial inspector visits also fail on React duplicate-child-key warnings.
With `LUMINA_LINK_RACE_PROBE=status-focus`, the same fixture holds a source-status
read to check keyboard focus, disabled semantics, duplicate activation, failure
and deliberate focus movement; no source or link is changed by the read.
With `LUMINA_LINK_RACE_PROBE=list-focus`, held list reads also check focus,
duplicate activation and explicit recovery after an unconfirmed save.
With `LUMINA_LINK_RACE_PROBE=filter-focus`, held Gallery reads check deliberate
focus movement, disabled triggers, errors and obsolete responses at 320/375px.
With `LUMINA_LINK_RACE_PROBE=compare`, a second loopback origin and a synthetic
cookie canary check explicit pair previews, keyboard focus, no cookies or HTTP
authentication, no writes and reset on disclosure close or a new review. `compare-missing`,
`compare-unsupported`, `compare-cors`, `compare-redirect`, `compare-large` and
`compare-hold` exercise unavailable thumbnails, refused sources, real browser
CORS and redirect handling, a no-length oversized stream and cancellation.
`review-focus` checks a held pair review and `origin-check` checks the fixture's
foreign-origin guard. `saved-preview` checks the separate saved-link read and
explicit image display, source-change refusal, narrow layout, list/status
invalidation and late decoded responses after cancellation, including while a
newer review is pending. It also checks that one live-status node persists
through checking, success and failure, and that the focused action describes the
pending check. DOM assertions do not establish what assistive technology announces
automatically. `saved-scores` separately checks source-qualified score labels,
no preview/image request, focus, same-tick duplicate activation, held and late
responses, cross-control busy ownership, list/page revision changes, invalid
values and a delayed deadline callback at 320/375px. Both saved-link actions refuse a stale click after a
same-tick disclosure close/reopen. The assembled app fixture also checks two
local references sharing one address and the strict
synthetic Google cache. These checks do not establish real-provider or physical
device behavior. Both `compare` and `saved-preview` force a disclosure
close/reopen and stale Show click in one synchronous commit; neither should
start a local read or create a Google thumbnail. These synthetic origins do not
prove real source availability. `node --test client/photoLinkPreview.test.js` checks the bounded
reader and cancellation directly. The synthetic fixture does not verify
real provider access or photo identity; use the network-isolated runner as well.
The restart-required link probe checks both preparation and an explicit recheck,
retaining the draft without displaying raw server errors or replaying a write.
The `LUMINA_LINK_RACE_PROBE=duplicate` control checks guidance for an existing
pair of source reference IDs; `duplicate-retry` keeps a lost-response attempt
uncertain after an explicit identical retry receives a duplicate response.
The assembled-app fixture also holds a link request before its router while the
application stops; a stopped lifetime refuses it without rewriting the file.
This synthetic hold does not establish a real network race or roll back an earlier write.
The same app fixture creates two disabled feeds sharing a local reference, links and unlinks
one synthetic local/Google pair, and checks source-owned notes over HTTP and saved ratings
and ordered members through a synthetic Google URL refresh. It reopens the feed
store after the app stops in the same process; this is not a process-crash or restore test.
The focused `reviewed source association preserves linked feed and note custody`
test in `server/routes.auth.test.js` joins the reviewed-source route handlers and
production cache writer against temporary fixtures, with a pre-seeded link,
separate note owner and in-memory SQLite feed store. It checks the changed-source
warning and explicit undo;
its socket and provider inputs are simulated, not a real-provider or restore test.
The browser fixture blocks non-fixture origins; use the documented
network-isolated runner as well.
These controls do not contact a provider or establish real-data recovery,
independent backup, physical-device or screen-reader behavior.

## Frontend-only publication

For a reviewed frontend-only release, use the pinned Node runtime and run:

~~~sh
python3 tools/frontend_release.py --target /path/to/live/client/dist \
  --expected-index CURRENT_INDEX_SHA256 --commit EXACT_SOURCE_COMMIT \
  --url http://127.0.0.1:PORT --test-selector LUMINA_TEST_ONLY_GALLERY_UX
~~~

Choose the existing browser-test selector relevant to the change. The tool builds
and tests in temporary storage, checks the current index, publishes content-named
assets before switching the index, and verifies loopback HTTP readback. On readback
failure it restores the prior index when still safe, preserving its access metadata.
It retains prior assets; newly added assets may also remain after a failed switch.
The backend is not restarted. Temporary files are cleaned on ordinary exit; SIGKILL
can leave them behind. The directory lock coordinates cooperating publishers only.

## Manual-feed read deadlines

The saved-feed catalogue and GET-based feed reviews have a 15-second deadline,
composed with any caller cancellation. Reference/cache checks retain their
existing shorter deadline. An initial catalogue timeout offers the existing
retry; a refresh timeout keeps the prior list and marks it potentially stale.
Review failures use their existing messages. No read is automatically retried.
POST, PATCH and DELETE requests, including POST-based reads, are unchanged.

Run the isolated `LUMINA_TEST_ONLY_MANUAL_CATALOG_DEADLINE=1` and
`LUMINA_TEST_ONLY_MANUAL_READ_DEADLINES=1` browser journeys. They use held
synthetic responses and native timeout signals; they are not real-network or
physical-client tests.

## Quick Gallery rating draft feedback

The compact rating editor includes the current draft score in its existing polite
status. An unrated draft is named explicitly; score 1 warns that saving it bans
playback. This is draft feedback, not a save confirmation or an automatic write.
Polite announcements can be coalesced by assistive technology.

Run `LUMINA_TEST_ONLY_QUICK_RATING_DRAFT_FEEDBACK=1 node test_slideshow.js` and
`LUMINA_TEST_ONLY_GALLERY_QUICK_RATING=1 node test_slideshow.js` against the
intended frontend build. The synthetic journeys cover draft changes, no write
before Save, conflicts and deliberate retry. Held saves and refreshes also check
focus movement, disabled controls and overlapping saves; they are not physical-device
or screen-reader compatibility tests.

## Gallery recovery after navigation

A confirmed playback recovery still refreshes its Gallery observation. If the
curator has closed the inspector, the refresh preserves a still-focused control
or pending Gallery focus intent, using the existing heading fallback if the
control becomes unavailable. It does not retry or undo the recovery save.

Run the isolated `LUMINA_SLIDESHOW_CASE='gallery recovery focus after leaving inspector'`
and `LUMINA_SLIDESHOW_CASE='gallery recovery preserves'` browser cases with
the intended frontend build, using `LUMINA_RECOVERY_FOCUS_WIDTH=320` or `375`
(default 375). They hold synthetic saves and reads, check focus and one write,
and do not establish real-provider or physical-device behavior.

## Recovery confirmation during overlapping saves

A Gallery refresh may reflect more than one edit. The existing recovery result
remains explicit, while a persistent status says it does not confirm other edits
or explain the page. When another read owns the view, a same-image notice reports
only an earlier saved recovery; it does not confirm later edits. This changes no
writes or retries and does not establish durable image identity.

Run the isolated `LUMINA_SLIDESHOW_CASE='gallery overlap recovery'`,
`'gallery reviewed ordering'` and `'gallery attribution uncertainty'` cases with
`LUMINA_RECOVERY_FOCUS_WIDTH=320` and `375`. They hold synthetic responses and
check both orders, lost acknowledgements, filtered and failed reads, explicit
retry, another image and no automatic replay. Also run the existing
`gallery prior recovery cannot confirm a later curation save` case. These are
not real-provider or physical-device checks.

## Gallery selected-source cue

A temporary selection retains its original source observation. Permanent and
All saved rows carry their existing local-pool or Google-cache source when
available. An untagged Permanent row remains unqualified rather than guessing.
If a card with the same URL later represents a different source in either
combined view, Gallery shows the existing explicit uncheck/reselect hint; it
does not infer image identity or change the selected source automatically.
Selection review and manual-feed batch results label the retained source,
including local pools whose names match provider names. These captions do not
confirm present availability or photo identity.

Batch curation shows the original Gallery source, a different current selection
source when known, and the last reviewed targets. These are observations, not
write guards: a mismatch does not automatically block an edit. Recovery reports
do not retain the original Gallery source. A target pool name of 200 characters
may have been shortened by the server; matching labels do not prove identity.

Run `LUMINA_TEST_ONLY_BATCH_SOURCE_LABELS=1 node test_slideshow.js` with an
isolated synthetic fixture and the intended frontend build to check the labels,
unknown sources, and unchanged Undo and recovery behavior.

Run `node --test client/permanentGalleryThumbnail.test.js` and the isolated
`LUMINA_TEST_ONLY_SELECTION=1` browser journey. The journey checks both
cross-library and same-view source changes with synthetic observations. After
the initial selection it checks for unchanged fixture-file bytes and no
non-Socket.IO HTTP mutations; it does not establish absence of socket mutations,
real-provider behavior or physical-device behavior.

Run `LUMINA_TEST_ONLY_PERMANENT_SELECTION_OWNER=1 node test_slideshow.js`
against the intended build to exercise a synthetic Permanent-to-mixed-feed
journey and a same-URL source change. Preview can assign a local reference;
the feed is saved only after explicit confirmation. This does not prove durable
identity, real-provider behavior or independent-writer safety.

For unconfirmed local-reference preparation, run the focused
`node --test --test-name-pattern='unconfirmed local reference pauses|local preparation reports uncertainty|local preparation does not report|explicit local preparation retries' server/app.test.js server/config/collectionsCodec.occurrence.test.js`
and `LUMINA_TEST_ONLY_LOCAL_REFERENCE_UNCERTAIN=1 node test_slideshow.js`
against an isolated candidate build. Synthetic controls cover the attempted save,
failed reconciliation or runtime publication, paused local saves, fresh-app
review and warning without replay. The existing exact-assignment retry remains in place. They do not prove
independent-writer safety, a real disk failure, or a production restore.

## Gallery disclosure label

Run `LUMINA_TEST_ONLY_GALLERY_TOGGLE=1 node test_slideshow.js` against the
intended built frontend. The synthetic journey checks that the visible button
label and accessible name stay “Gallery,” the closed-state browsing hint is an
associated description, and keyboard activation, focus and expanded state work
at 320, 375 and 1280 pixels without a fixture write. This does not establish
real voice-control, physical-device or screen-reader acceptance.

## Gallery search-mode layout and focus

Run `LUMINA_TEST_ONLY_GALLERY_SEARCH_LAYOUT=1 node test_slideshow.js` against
the intended built frontend. The synthetic journey checks full labels, responsive
layout, 44px label targets, keyboard focus and exclusive modes, including a
held obsolete search response. Its 200% root-font simulation is not native
browser text zoom or physical touch/assistive-technology verification. Use
`LUMINA_TEST_ONLY_GALLERY_COMMENT_PRESENCE=1` for private-search behavior.

## Combined Gallery source search

The all-saved view chooses the first row per exact URL before search and filters.
When it has no matches, Gallery can explicitly search the retained Google cache
or focus the existing source-library selector. These actions keep the applied
search and compatible filters, not an unapplied draft; they do not change the
selection or establish photo identity. A source library can still hide duplicates,
and an unknown cache is not evidence that the provider is empty or connected.

Run the isolated LUMINA_TEST_ONLY_GALLERY_SOURCE_SEARCH=1 browser journey with
LUMINA_GALLERY_SEARCH_WIDTH=320 and 375. Its fictional duplicate-URL rows check
retained selection, keyboard focus, private crawl-query POSTs, unknown or
unavailable scope inventory, and a delayed old response delivered after a later
library read. The controls do not establish real-provider or physical-device
behavior.

## Gallery thumbnail visibility

One shared observer admits each mounted thumbnail when its reserved slot comes
within a 600px viewport margin. An admitted thumbnail stays available while its
card remains mounted; the unsuppressed inspector assigns its original image URL
eagerly. If the observer API is unavailable, its construction fails or a slot
cannot be observed, Gallery falls back to native lazy loading. The gate does not
cancel started requests: a margin, a previously admitted card or a thumbnail
fallback can still request an offscreen original. Source suppression and explicit image retry remain separate.

Run the isolated `LUMINA_TEST_ONLY_GALLERY_VISIBILITY=1` and
`LUMINA_TEST_ONLY_GALLERY_PERFORMANCE=1` browser journeys, plus
`LUMINA_TEST_ONLY_GALLERY_THUMBNAILS=1` and
`LUMINA_TEST_ONLY_GALLERY_IMAGE_RETRY=1` for image recovery. These use synthetic
fixtures and do not measure real-provider bytes, LAN or physical-client behavior.

## Batch Undo outcome snapshots

During or after a session-only batch Undo, the curator can explicitly download a
human-readable, private, point-in-time results file. It distinguishes confirmed,
conflicting, protected, unattempted, in-flight and unconfirmed inverse requests,
and includes each intended prior value. An in-flight or unconfirmed restore may
already have applied. The file does not update, prove image identity or authorize
a write, and it is deliberately not an importable recovery report. Existing
saved recovery reports describe the original batch rather than this Undo.

Run `node --test client/batchRecovery.test.js` and the isolated
`LUMINA_TEST_ONLY_GALLERY_BATCH_UNDO=1` browser journey with the intended
frontend build. These use synthetic data; they do not prove current real-photo
values, durable identity, independent-writer safety or physical-TV behavior.

## Photo-edit draft unload warning

While Remote remains open, changed private comments and curation, individual-row
edits and unconfirmed or in-flight photo saves ask supported browsers for the
native leave-page warning. The browser controls whether a warning appears; it
does not save or persist drafts. Switching to TV View asks for confirmation
when those photo edits are at risk; proceeding closes Remote and discards its
local drafts. A save may already have applied or may still finish. Neither
warning covers other forms, temporary Gallery selections or every mobile
lifecycle event.
An unconfirmed comment write remains unresolved through later reads until the
user explicitly cancels/reconciles it or a save is confirmed. A still-changed
draft may instead show “Unsaved comment.” A read is only a current observation;
cancelling cannot undo a write that may have applied.

Opening a clean, previously loaded comment refreshes its observation before a
new edit. Closing and reopening the disclosure for the same selected photo does
not silently refresh a draft, conflict or unconfirmed write; navigating away and
back may still read the latest value. A failed read disables Save and Clear until
a deliberate retry; previously loaded text remains available as a local draft.
An already-running first read is not restarted, and a later concurrent edit can
still cause a guarded conflict.
`LUMINA_TEST_ONLY_COMMENT_FRESH_OPEN=1` exercises these boundaries with
synthetic data, including a delayed older response and an unconfirmed clear.

Run `LUMINA_TEST_ONLY_PHOTO_DRAFT_RELOAD=1 node test_slideshow.js` against the
intended frontend build. The synthetic Chromium fixture exercises both dismiss
and proceed, clean and edited states, failed and confirmed writes, tab navigation
and individual-row edits. `LUMINA_TEST_ONLY_PHOTO_DRAFT_TV=1` checks the
separate view-switch confirmation, cancellation, deliberate discard and pending
or unconfirmed saves. Neither is a physical-device or browser-compatibility test.

## Unconfirmed Next/Previous

A failed or timed-out Next/Previous request requests the existing current-photo
observation and shows a session-local notice even after that observation succeeds.
The action may already have changed the TV; check before trying again. Dismissal
restores focus to the active Remote tab and never retries the action. Leaving
Remote clears the notice; a sent request may still complete. Next/Previous also
require a JSON success marker and reject redirects rather than following them.
A success receipt does not prove which image the physical TV displayed. Run `LUMINA_TEST_ONLY_NAVIGATION_NOTICE=1 node test_slideshow.js`
and `LUMINA_TEST_ONLY_NAVIGATION_RECEIPTS=1 node test_slideshow.js` against the
intended frontend build for synthetic failure and misleading-receipt controls.

## Credential submission redirects

Google, UseAPI and Tumblr credential submissions reject HTTP redirects rather
than forwarding a credential-bearing POST. A rejected redirect does not prove
the first save failed; the existing form keeps its entry and reports an
unconfirmed result. Any retry is deliberate and may replace a newer credential.
The credential endpoints must respond directly, including in proxy deployments.
The synthetic `LUMINA_TEST_ONLY_CREDENTIAL_REDIRECT=1 node test_slideshow.js`
journey covers fictional 307/308 responses, retained entries and explicit retry;
it does not contact a provider or establish a real incident.

UseAPI and Tumblr keep later edits when an earlier save is confirmed; those
edits are not automatically submitted. While one Remote instance is mounted,
each field allows one pending client attempt at a time. A 15-second active-time
deadline stops the client waiting; it does not cancel or undo a server write.
Retrying can replace a newer value; the connected badge only indicates that a
credential is configured, not which value was saved. Drafts survive switching
Remote tabs. A typed credential draft, in-flight save or unconfirmed result
uses the existing unsaved-work warning when switching to TV View; supported
browsers may also warn on reload or close after user interaction. Proceeding
still discards local drafts/status, and a write may already have applied or may
finish later. Browser or process termination is not prevented; a new Remote
instance can submit while an earlier write resolves. The fictional
`LUMINA_TEST_ONLY_CREDENTIAL_DRAFT=1 node test_slideshow.js` and
`LUMINA_TEST_ONLY_CREDENTIAL_EXIT=1 node test_slideshow.js` journeys cover
draft saves and departure guards, not real-provider or physical-device behavior.

## Current-photo edit guard

Direct Control sends the observed slideshow revision and frame side with crop,
rating, Permanent and pairing changes. The server checks the current selection
immediately before dispatch. A rejected attempt remains visible while Remote stays
open and is not automatically retried; an earlier attempt may already have applied.
Leaving Remote or reloading discards the notice. Rating Deck can still edit a
different observed photo without that selection precondition. The guard does not
order socket/REST snapshots, cover comments, fence independent writers, or detect
secondary-photo A→B→A when the primary revision does not change.

Photo-edit PATCH requests require a valid acknowledgement and reject redirects
instead of automatically repeating the write. A rejected redirect does not prove
the first attempt failed; an explicit retry retains any supplied selection guard.
Run `LUMINA_TEST_ONLY_PHOTO_EDIT_REDIRECT=1 node test_slideshow.js` against the
intended build for synthetic committed-write, 307/308 and deliberate-retry cases.
This does not establish real-network behavior or cross-client ordering.

The Rating Deck crop debounce belongs to the mounted Remote, so switching its
internal tabs no longer cancels the latest pending crop. Leaving Remote cancels
an unsent timer; an already-sent request may still complete, and reloading can
interrupt work. The `LUMINA_TEST_ONLY_DECK_CROP_HANDOFF=1` synthetic browser
journey checks coalescing, tab-switch delivery, failure/retry and Remote exit; it
is not an independent-writer or physical-client guarantee.

The `LUMINA_TEST_ONLY_DECK_CAST_RECEIPT=1` synthetic browser journey checks a
confirmed cast, failed and committed-but-unconfirmed replies, malformed or
mismatched receipts, explicit retry, narrow layout, and a real-time request
timeout. The warning does not automatically repeat a cast or establish what
appeared on a physical display; a request can complete despite a failed reply.

If Remote receives a photo hint without its full snapshot, it pauses guarded
current-photo controls (not comments or off-screen Rating Deck edits) and requests
the existing public snapshot once on the same socket. It does not disconnect an
active Picker session or poll; if no valid snapshot arrives, the pending status
remains visible. Finish active work before reloading. This does not establish
ordering between REST and socket snapshots.


A successful photo-edit receipt does not patch over an already observed,
different snapshot. If its fields disagree with current photo aliases, or another
photo observation is already pending, Remote keeps the view pending and requests
a correlated read without repeating the write. A matching current observation
normally needs no extra full-list read. If TV View inherits a pending correlated
read, it retries that read every 30 seconds while connected; success, disconnect
or leaving the pending state cancels the interval. Offline reads use the existing
complete-snapshot guard. This does not establish global ordering across clients
or independent writers.

A matching receipt also invalidates the previously captured view identity even
when its fields already agree. A later conflicting receipt therefore uses the
existing correlated read rather than directly applying a patch tied to a
superseded view. This is
a client-local observation guard, not a durable revision or a global ordering
contract; arbitrary stale socket packets remain a separate limitation.

The additive synthetic case runs with
`LUMINA_TEST_ONLY_PHOTO_RECEIPT_ORDER=1 LUMINA_PHOTO_RECEIPT_WIDTH=375 node test_slideshow.js`
(and width 320). It delays one fictional write, holds another response and
later broadcasts, checks the numbered retry against a later fixture edit, and verifies that writes
are not replayed. It does not establish real-network, provider or physical-device
behavior.

For the held-acknowledgement regression, use the existing
`LUMINA_SLIDESHOW_CASE='a delayed older photo edit acknowledgement keeps the newer rating'`
with the isolated slideshow fixture and build. The synthetic case covers an
older acknowledgement, an already-pending request, an older reply, dropped TV
reads, an incomplete offline response and leaving Remote; its clock is advanced
manually and it does not establish real-network or physical-device behavior.

## Compact active-list transport

The socket uses one revisioned snapshot protocol. Each client receives a
complete active list initially and after reconnect. Unchanged lists may be omitted
from later broadcasts only when the client has the matching process-local list
revision. The revision compares the serialized public list, including ordering and
metadata; it is not a durable photo identity or a cross-process revision. The
publisher may retain that serialized list in memory after clients disconnect.

A rejected versioned packet—for example, a mismatched revision or missing
required photo or view fields—starts a complete read on the same connection and
pauses guarded current-photo edits. During this recovery,
Remote keeps its last accepted photo preview and its explicit retry control;
other navigation remains available. The TV uses its existing synchronization
overlay until a valid correlated snapshot arrives. While connected and pending,
this recovery sends one read-only request after one second and retries at most
once per 30 seconds; it never repeats a photo action. A successful reply,
disconnect or unmount cancels the retry. A changed list, an uncertain broadcast,
and initial or explicit recovery reads use complete snapshots. All supported
clients use the same socket contract; HTTP state reads and mutation receipts
continue to contain the complete list.

For the synthetic TV/Remote and timer-failure journey, run
`LUMINA_TEST_ONLY_COMPACT_SYNC=1 npm run test:slideshow` on the declared Node
runtime. For the 6,427-item synthetic browser check, use
`LUMINA_TEST_ONLY_COMPACT_SCALE=1 npm run test:slideshow`; its reported sizes are
serialized fixture JSON, not live network bytes.
`node --test server/sockets.privacy.test.js client/frameSelectors.test.js`
checks the publisher and pure decoder. These fixtures do not establish actual
network traffic, physical-TV performance, independent-writer safety or a durable
photo identity; compare the full and compact emissions in the relevant environment.

## Private notes and routine cleanup

The shared Direct Control and Gallery comment editor explains that a comment
alone may not protect a photo from routine cleanup. Permanent protects eligible
photos from age and size cleanup; it does not prevent explicit removal or prove
provider availability. If a photo is removed, its saved note remains in the
private collection owner. Reviewing it via “Find a saved note” requires another
accessible photo editor and an available note store and review reader, subject
to the existing reader and size limits. No note is moved or saved automatically,
and cleanup policy is unchanged. The
`LUMINA_TEST_ONLY_GALLERY_COMMENTS=1` journey exercises both editors and
the accessible help; existing saved-note recovery journeys cover explicit review.

## Google cache observation

Feed projection and existing-local-media lookup read the Google cache without
writing a normalized copy, whether or not manual feeds are configured. An automatic
Picker refresh updates only its unambiguous raw row and preserves unrelated rows.
Before fetching a missing local image, a point-in-time raw identity check refuses
ambiguous or unreadable cached identities. Without manual feeds, already-present
local bytes remain readable; configured manual feeds check identity earlier.
Automatic metadata reports and direct edits use the same raw-row owner in both
configurations: unrelated cache rows remain. An ambiguous automatic report skips
persistence with a warning but still announces its in-memory update; strict edits
remain refused.
Reviewed additions also work without configured manual feeds after an explicit
acknowledgement that older feed references cannot be checked. Known local items,
notes and cached rows remain protected. After acknowledging unknown feed references,
an eligible overlap without a local-owner conflict can use the existing explicit
comparison and pending Keep/Undo flow. A later reattached feed may contain
references that were unknowable at import. Preserve-existing downloads recheck
their source before publication. Missing either Google client credential leads
to setup guidance, not a mock exchange or cache sync. Authorization returns to
reviewed selection instead of implicitly starting Quick import. Quick import
requires complete non-mock credentials and a non-mock token immediately before
Picker. Both Quick import and the no-cleanup shortcut require a callable
manual-feed inventory owner; otherwise they direct the user to reviewed
selection before starting Picker. A callable owner can still fail later, so the
start check does not guarantee inventory availability. Explicit configured Quick
import still applies retention and can clean old files; configured no-cleanup
recovery keeps its existing contract. Playback hides unavailable and
duplicate rows in its projection. Other or direct legacy cache writers can still
normalize data; this is not durable identity or independent-writer fencing.

## Runtime dependency handoff for collection preservation

The collection codec requires the lockfile-pinned `jsonc-parser` at module load.
Before deploying source that contains this dependency, stage and verify the
production dependency set from the same package/lockfile; source-and-assets-only
promotion is insufficient. A missing dependency prevents normal application
startup. During a transition, keep a verified way to restore the prior source and
compatible node_modules without overwriting newer user data; discard temporary
copies after acceptance unless needed for a specific current recovery. A clean
isolated `npm ci
--omit=dev --ignore-scripts` is useful evidence, but does not by itself prove the
live service's resolution, actual startup or rollback. For unknown top-level JSON
extensions the generic snapshot, guarded curation and comment writers share
source-range preservation; known sections, including the existing private-comment
document, retain their established serialization semantics. Snapshot replacements
refuse invalid UTF-8; legacy best-effort callers may still swallow a failed save
and retain changes in memory. Direct or older writers that ignore the shared owner
remain outside its guarantee.

Do not run `npm ci` against a live dependency directory: it replaces its contents.
Stage a lockfile-matched tree separately; include development dependencies when
the installation also serves development tooling. Qualify the actual owner
transition before relying on this handoff.
The pre-change collection writer can drop unowned top-level fields on save. Before
starting it, inspect the latest stopped-writer snapshot for those fields; if any
are present, do not assume downgrade is safe. Preserve the latest data and use a
separately qualified recovery plan rather than restoring an old whole snapshot.

## Google Gallery cached thumbnails

Gallery can request a 512px JPEG derived in memory from a safe existing Google
cache file whose bytes have a JPEG signature. Other formats use the original,
preserving possible animation or transparency. The original media endpoint,
playback bytes and saved identities do not change. Missing or unreadable
thumbnail data returns a no-store error and the Gallery's existing one-attempt
fallback uses the original media URL; that
fallback may contact Google if the original is not cached. The thumbnail
endpoint itself never fetches from Google or creates a thumbnail cache.

This path requires the lockfile-pinned native `sharp` package and its platform
binary. Install and verify dependencies from the same lockfile in a separate
candidate tree before the service transition; do not run `npm ci` over the live
dependency tree. If the dependency cannot load, the service cannot start.
Apply the transition and data-safe recovery rule described above.
The image library uses one libvips thread per image and no sharp cache; this
does not limit concurrent image requests. Page concurrency and process memory
still require measurement on the target.

## Capture and verify

When an input manifest is needed, run from the repository root after required
checks pass and before review:

~~~sh
mkdir -p .agents/tmp/ACTIVITY
node tools/candidate-evidence.js capture \
  > .agents/tmp/ACTIVITY/candidate.json
node tools/candidate-evidence.js verify \
  .agents/tmp/ACTIVITY/candidate.json
~~~

Replace ACTIVITY with a task-owned temporary directory name. Keep the manifest
outside Git or in an ignored directory; otherwise the manifest itself becomes a
new input. At closure, remove the task-owned manifest, build outputs and test
captures after recording concise check and review outcomes; retain details only
while needed for an unresolved issue. Capture includes all tracked and new
**unignored** files, even an unstaged new module/test, plus their working bytes,
HEAD and actual Node version.
Deleted tracked paths are explicit nulls. Ignored live/config/cache data is not
read or hashed by default. The helper prints JSON; it never writes source files.

For a built frontend, add explicit regular files from the isolated output:

~~~sh
node tools/candidate-evidence.js capture \
  --artifact .agents/tmp/ACTIVITY/dist/index.html \
  --artifact .agents/tmp/ACTIVITY/dist/assets/EXACT-BUNDLE.js \
  > .agents/tmp/ACTIVITY/candidate.json
~~~

List every relevant built asset, not only index.html; use the actual build output,
not guessed names. Verify reads those artifact paths from the manifest while
review is active.
All paths must be inside the repository without symlinks or traversal; explicit
artifacts must exist. Git paths must be losslessly decodable UTF-8; unsupported
filename bytes fail explicitly rather than appearing deleted. Literal Unicode
replacement characters and leading BOM characters remain valid filenames. Keep
manifest/log files private when paths are sensitive.

Exit codes: **0** captured/matched; **1** differences (JSON lists changed source/
artifact paths and HEAD/Node drift); **2** malformed arguments/manifest or I/O.
A nonzero result is never approval. Keep the evidence while classifying the
difference: code/test/config/runtime changes invalidate affected checks; a
documentation-only or accepted-commit HEAD change may retain checks after exact
input/diff inspection. Record that mapping instead of silently editing history.

## Reuse the existing owners

- `npm test` and `npm run lint` are broad checks. For localized changes, run
  relevant focused tests and lint; use wider checks when the risk warrants them.
  Candidate evidence tests are included in the shared entrypoint; targeted:
  `node --test tools/candidate-evidence.test.js`.
- Build in an ignored activity directory with Vite's explicit `--outDir`; run
  `test_slideshow.js` using `LUMINA_TEST_DIST` for that exact absolute directory.
  The standard `npm run test:slideshow` also builds in a unique temporary
  directory and removes it on normal exit or ordinary failure, rather than
  replacing the live `client/dist`. A SIGKILL may leave temporary files behind.
  Browser captures use a temporary directory removed on normal exit. When captures
  must be kept, set `LUMINA_TEST_ARTIFACTS` to a fresh, empty directory unique to
  the run: fixed capture names can collide. The caller owns that directory and its
  cleanup. Abrupt termination may leave temporary files. Do not replace the live
  index, open a GUI or install another browser to test.
  `LUMINA_SLIDESHOW_CASE` selects named slideshow/gallery cases by substring;
  it runs every match and fails if there are none. Clear other focused-selector
  variables first: earlier `LUMINA_TEST_ONLY_*` branches can take precedence.
- `LUMINA_TEST_ONLY_REMOTE_CONNECTION_STATUS=1` selects the synthetic two-client
  Remote status journey. It checks the connected and disconnected status,
  keyboard focus and narrow header, then holds one successful settings receipt
  while a second disconnected client changes the same fixture setting. The
  first client can display an older value, so the disconnected status says
  settings may be out of date. A held reconnect snapshot keeps that caution
  until the existing fresh-state guard accepts a snapshot; the guard also
  covers consent, so the caution can be conservative. The connected label is
  not a global freshness guarantee. Observed writes are not replayed. This
  does not order independent clients or establish real network, physical-device
  or assistive-technology behavior. The initial HTTP-bootstrap status is covered by the existing
  `LUMINA_TEST_ONLY_HTTP_REMOTE_STARTUP` journey.
- After an isolated frontend build, `LUMINA_TEST_ONLY_BLUE_LIGHT_ACK=1`
  selects the Remote blue-light acknowledgement journey. It intercepts malformed
  and mismatched synthetic receipts, exercises an already-committed fixture write
  with an unconfirmed receipt and deliberate retry, and observes the request's
  timeout signal and absence of replay during 30 seconds of fixture time. The
  broader `LUMINA_TEST_ONLY_DISPLAY_PREFERENCES=1` selection includes this case
  alongside existing persistence, layout and filter journeys. These tests do not
  establish cross-client serialization, real-provider behavior or physical TV paint.
- After an isolated frontend build, `LUMINA_TEST_ONLY_MANUAL_DELETE_NOTICE=1`
  selects the synthetic saved-feed deletion notice journey. It checks a refused
  deletion, a successful fixture deletion whose browser response is replaced by
  a 503, failed/list refresh, two retained notices, confirmed deletion, review
  navigation and keyboard dismissal. Only the observed requests and synthetic
  sources are checked; it is not a real lost TCP response, provider, physical
  client or assistive-technology test. The notice is in-memory for the open
  Gallery; the current list cannot establish the earlier request's outcome.
- `LUMINA_TEST_ONLY_MANUAL_DELETE_RACES=1` selects a separate synthetic
  partial-catalogue/reappearance and held-DELETE/remount journey. It checks
  that an unresolved notice remains visible after reappearance, a second DELETE
  is not sent while the first browser request is pending in the same mounted
  Gallery, and one confirmed fixture deletion leaves the Google-scope source
  projection unchanged. This is not a cross-tab lock, server-side cancellation,
  real provider, physical-client or assistive-technology test.
- `node --test --test-name-pattern='^local reference recovery persists across fresh app processes$' server/app.test.js`
  exercises the assembled local-feed HTTP journey in four orderly, separate
  Node processes on Linux with /usr/bin/flock, using one disposable JSON/SQLite owner and real writer
  lock. It checks healthy reopen, a different same-URL fixture row, explicit
  replacement in only one of two feeds, private-note preservation and lock
  handoff. The selected category and host/provider adapters remain injected.
  This is not a native service restart, crash or backup/restore, cross-writer
  safety, real provider recovery or physical playback.
- `node --test --test-name-pattern='^mixed manual-feed exact create retry survives fresh app processes$' server/app.test.js`
  exercises mixed-source create, a deliberately discarded successful response,
  explicit identical retry with an injected unavailable Google owner, and cold
  reopen across three orderly Linux processes using disposable JSON/SQLite and
  the same cooperating lock. It verifies ordered membership, disabled playback,
  conflict on changed requests and preserved local metadata. This simulates the
  client discarding a response, not a real TCP loss, crash, provider, independent
  writer, backup/restore or physical-client journey.
- New modules need direct compiler coverage when the existing graph omits them.
  Distinguish new diagnostics from newly reachable existing/imported errors.
- Review coherent risk/acceptance boundaries, not each commit. Passing checks
  precede freezing; independent review adds adversarial/negative controls rather
  than repeating the same full suite. Record rejection reasons and recheck repairs.
- Lifecycle acceptance must inspect durable artifacts and fail if the claimed
  path is disabled. Seed after earlier normalizers so the path is actually reached.

## Limits

The manifest is an observation under the project's one-writer discipline, not an
atomic snapshot or lock against concurrent edits. Lockfiles are covered, but
installed dependency trees, system binaries, service units, private inputs,
external providers and physical devices are not. Include their qualified evidence
separately when relevant. This helper cannot decide which tests a change needs,
whether an artifact set is complete, whether UX is appropriate or whether a
review/deployment is authorized. Never turn it into a permanent runtime ledger.


## Reference display resource attribution

Before setting a TV resource budget, distinguish the service scope from the
actual kiosk browser. On the reference host, `lumina.service` contained Node
and Chromium renderer, zygote, GPU/utility and other processes, while the owned
TV-mode Chromium main process was moved by the desktop into a sibling application
scope. A service-only number is therefore neither daemon-only nor necessarily
whole-display accounting. Recheck this on each run; it is not a fixed topology.

A passive 2026-11-30 observation of 1.1.35 ran for about 141 s while the backend
reported active/manual state and a configured 120 s interval. It sampled cgroup memory at roughly 15 s
intervals: the mixed service scope was about 617–770 MiB and the kiosk-main scope
about 129–140 MiB. Approximate CPU over the observation was 3.76% and 0.07% of
one core respectively. One backend primary-photo state change was observed;
this does not establish a painted frame change, its cause, or actual cadence.
Sampled maxima are not peaks. The scope counters include all members and cgroup
memory includes non-process memory; do not add the values as unique browser RSS.
PSS was readable for all processes at both endpoints, but endpoint PSS is not a
peak. Observer overhead, sequential reads, membership churn and unobserved
between-sample spikes limit precision. No image URL or metadata is retained.

A second, roughly 20 s passive observation discovered the current service and
owned TV-mode browser, checked that their cgroups were siblings and their PID
start identities remained stable, and timed each scope's CPU counter separately. Owner identity was checked before,
not after, the final counter reads; process churn inside that gap remains possible.
The observer's kernel `cpu.max` was `4000 10000` and the separate OpenClaw node
quota was 400 ms/s; those limits applied to the observer/node, not to the live
Lumina display. This is not evidence of an idle, peak, whole-host or GPU-memory
budget, physical-TV behavior, or provider health. The integrated GPU allocation
was not measured. Repeat across comparable idle, active and transition workloads
before choosing a ceiling; do not infer one from this preliminary sample.

For a future passive measurement, discover `MainPID` and `ControlGroup` with
`systemctl --user show lumina.service`; verify the browser is an owned TV-mode
child without logging its command-line URL, then inspect `/proc/<pid>/cgroup`
and process start times. Reject overlapping/nested scopes and discard a sample
if owner, start identity or cgroup changes. Record `cpu.stat` `usage_usec` and a
monotonic timestamp separately for each scope at both ends; divide the delta by
that scope's elapsed time for percentage of one core. Record `memory.current`
as cgroup accounting, and read `smaps_rollup` PSS only where allowed, reporting
how many members were measured. Measure samples and workload durations rather
than claiming unsampled peaks. Use a bounded low-priority, CPU-limited observer;
never force activation, change settings, issue provider writes or expose photo
URLs to make a measurement. Record absent permissions/counters explicitly. A third short observation checked owner identity again after the final reads and
recorded both the observer and node kernel quotas. Its isolated guard checks
rejected nested scopes, zero-length/reset counters and PID-start changes. It is
another TV-mode-owner snapshot, not a replacement for representative workload
measurements.

Useful starting points, without printing browser arguments or photo URLs:

```sh
systemctl --user show lumina.service -p MainPID -p ControlGroup -p ActiveState
ps -o pid=,ppid=,comm= --ppid "$(systemctl --user show lumina.service -p MainPID --value)"
systemctl --user show openclaw-node.service -p MainPID -p CPUQuotaPerSecUSec
```

Verify the TV-mode marker privately in the candidate child's `/proc/<pid>/cmdline`;
do not log that command line. Read each confirmed scope's `cpu.stat` and
`memory.current` under `/sys/fs/cgroup`, and its members' `/proc/<pid>/smaps_rollup`
only when readable. The private, one-off observations and independent review are
retained in the native `tv-resource-attribution-20261130` evidence directory; the
sampling scripts are historical probes, not a daemon or a supported automatic
collector.
