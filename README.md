# Lumina

Lumina turns a Linux desktop into a calm, network-aware ambient display: curated images, quiet widgets, weather, local sensor readings, and a phone-friendly remote control for the room.

It is designed for a dedicated HTPC or living-room display running GNOME/Mutter. The project is deliberately local-first: one Node.js daemon owns durable state and system integration, while a React client provides the TV and remote experiences.

<table>
  <tr>
    <td align="center" valign="top">
      <strong>TV dashboard</strong><br />
      <img src="screenshots/tv_dashboard.png" alt="Lumina TV dashboard" height="420" />
    </td>
    <td align="center" valign="top">
      <strong>Mobile remote</strong><br />
      <img src="screenshots/remote_control.png" alt="Lumina mobile remote control" height="420" />
    </td>
  </tr>
</table>

## Released conditional private gallery comments — 1.1.20

Every gallery inspector and Direct Control share compact private editing with
bounded session drafts across navigation. Exact last-read preconditions protect
against stale overwrites; conflicts retain the draft for explicit reconciliation.
Lost-success retries are idempotent; cancel rereads latest instead of undoing an
uncertain write. Comments remain outside lists, shared/TV state and browser storage.
**Refresh old admin tabs to load this protocol; copy any unsaved text first.**
Old PATCH clients lacking `expected` receive428. New clients require the safe-save
marker. Guarded live GET capability/no-store and UI checks pass; writes/conflicts
are qualified in disposable fixtures, never by live PATCH. Physical/AT/provider/
RSS/GPU/live downgrade acceptance remains separate.

## Indoor sparkline refresh correction — released in1.1.22

The chart replaces the old visible24h delta, retaining current indoor readings,
valid pressure and the accessible observed-range/coverage summary. Enabled indoor
presentation keeps the same whole-weather-card footprint across refreshes, including
missing observations and explicit history error/stale/unavailable states. Turning
the indoor widget off removes its space. Released in1.1.22; live read-only guards
substitute effectful climate reads, so current provider observations and physical
TV/AT acceptance remain separate.

### Quieter indoor chart — released in 1.1.24

A presentation-only follow-up removes the inset plot tint and reduces the measured
reading-to-chart gap while retaining wrapped readings,12px scale/status labels,
pressure and accessible observations. Thin solid/dashed lines remain distinct on
bright/dark fixture imagery; stale status is not faded. Released in1.1.24 after
independent review; guarded live probes do not claim current provider observations
or physical-TV contrast.
History/provenance and polling are unchanged.

### Weather-panel compactness and plot continuity — released in 1.1.28

The accepted source caps the whole card's unused width, reduces
outer/inter-group space and uses a single concise indoor-reading row. Temperature,
relative humidity (RH, with its expanded label), valid pressure, three forecasts
and the12px chart labels remain readable in private narrow/short/wide fixtures.
Three bounded forecast slots keep partial/unavailable refreshes stationary; absent
days are not invented, and the unavailable message remains visible.

A failed, empty or partial history refresh can retain the last proven compatible
plot in the existing environment owner until a replacement is ready. The original
observation endpoint, age and refresh reason remain explicit; current readings are
separate. No old/new samples are merged. The original10-minute freshness bound,
source/device/location checks, gaps and independent units/scales still apply.
Adapter-stale replies retain only a previously proven, still-age-valid plot and
state their age/reason. Changed/incompatible context, disable, age expiry and
future/malformed data clear retention;
an older same-context reply cannot replace the newest accepted current observation,
even when the plot still ends earlier or the next reading is missing. Owner-local
receipt generations reject pending successes/failures across disable or observed
location changes; disabled receipts cannot seed retention. Recovery uses the
normal existing poll, not an extra request. A location return
or re-enabling the widget needs a new valid reply, not a resurrected cached plot.

Exact1.1.27 fixtures also reproduce a subsecond blank: a valid fresh reply arrives
after the last rendered clock tick, then appears only on the next tick. The
existing clock state now commits with the response; actual future timestamps
remain rejected, with no new timer or request.

Exact1.1.27 fixture assets reproduce erased lines after failed/empty/partial
replies, not during delay alone; this does not establish the user's exact trigger.
No server/history/poll/provider API, persistence, dependency or timer is added.
Independent review accepted the held-response, chronology and context-switch
regressions. Released in 1.1.28; guarded live checks substitute effectful climate
reads and do not assert current provider observations. Physical TV/AT/provider/
GPU/RSS and live downgrade remain unverified. Refresh existing admin tabs normally;
copy unsaved text first.

## Released indoor trailing24h sparkline — 1.1.19

A tiny indoor temperature/humidity graph uses proven persisted hourly observations,
independent numeric scales and solid/dashed lines on one elapsed-time axis. Gaps,
missing metrics and stale history remain explicit; current readings and existing
24h deltas retain their meaning. Outdoor timestamp provenance remains deferred.
Isolated SQLite/HTTP and built-display checks pass. Guarded live probes deliberately
skip sensor-poll/weather-repair GETs; they do not prove current provider readings.
PhysicalTV/AT/GPU/RSS and live downgrade remain unverified.

## Released temporary multi-image selection — 1.1.18

Select images separately from inspecting them, add only the current ready page and
review up to200 ordered observations without fetching their originals. Selection
survives query/scope/page changes and inspector return; close or reload clears it.
Original labels remain unvalidated observations, not durable identities or confirmed
membership/availability. There is no persistent selection, all-matches operation,
manual-feed creation or editing. Guarded live and isolated checks pass; physical/AT/
provider/RSS/GPU acceptance remains separate.

## Released read-only curation finder — 1.1.17

Find saved scores, unrated or unknown metadata, strict permanent membership and
known exclusion reasons across the supported galleries. Filters and saved-score
sorting precede paging; the inspector retains context. Advanced controls stay
collapsed by default, with an applied summary and scope-preserving reset.
Scores do not prove human provenance; exclusions are not complete eligibility.
No orientation/date/comment/provider filters, selection, editing or manual feeds.
Guarded live queries and UI checks pass; real-photo/provider/physical/AT and live
downgrade remain unverified.

## Released scoped galleries and findability — 1.1.16

The existing gallery now browses permanent membership, named local pools and the
retained Google cache. Saved title/author/pool search and deterministic sorting
precede bounded paging; the inspector preserves scope/query context on return.
Missing scopes are unavailable, empty local pools are empty, and zero Google rows
remain unknown—not provider connectivity. No provider inference, selection,
editing or manual-feed creation. Read-only live qualification uses guarded
same-origin fixtures; physical-TV/AT/provider-byte checks remain unverified.

## Released image-first permanent gallery — 1.1.15

Browse saved permanent images in aspect-safe cards and inspect them without losing
the grid's place. Close, Escape or browser Back returns to browsing; adjacent-image
controls work across pages. Optional saved attribution stays honest when unknown.
Browsing does not change playback, ratings or collection membership. This is not
all-feed search, selection, editing or manual-feed creation; later gallery stories
remain planned. Headless qualification does not establish physical-TV/AT support.

## Released responsive remote header — 1.1.14

The brand, connection status and mode switch now share a responsive header without
narrow-screen collisions. The44px switch retains keyboard focus across modes and
uses the selected theme; TV placement, preview and settings remain unchanged.
Resize/status changes preserve unsaved drafts; switching modes retains its existing
remote-unmount lifetime. Headless reflow/text qualification is not physical/AT or
native400%browser-zoom acceptance. Later gallery experience epics remain planned in
ROADMAP; the bounded1.1.15 browse/inspect slice above does not implement those later
capabilities.

## Released daily forecast resilience — 1.1.13

Malformed daily data no longer removes the TV or invents weather values. Valid
current conditions remain visible; coherent future days are shown, or an explicit
unavailable message. Original provider slots preserve the skip-today contract;
calendar labels do not shift through UTC-midnight conversion. Zero/negative values
and unknown finite WMO fallbacks remain supported. Only consumed daily columns are
validated; this does not add freshness, sorting, backfill or location guarantees.

## Released TV layout — 1.1.12

The short-screen overlay keeps clock, weather, indoor readings, all three forecast
rows and photo attribution within the qualified phone/TV matrix, including portrait
pairs and the optional badge. Long text has explicit readable clamping; full strings
remain in DOM/title attributes. Desktop/tall image presentation and saved preferences
are unchanged. Headless geometry is qualified, not physical-TV, touch/AT or QR scanning.
Before any downgrade, preserve latest data and protected comments/widget/playback
preferences; merge only into the latest document and refuse conflicts, never restore
an old whole snapshot over newer edits.

## What it does

- **Ambient TV view** — cross-faded wallpapers, clock and weather widgets, optional bokeh, atmospheric overlays, themes, crop controls, and portrait split-screen presentation.
- **Remote control** — a responsive mobile UI for categories, pools, ratings, private photo comments, loved photos, feed sources, system settings, screensaver control, and Google Photos.
- **Many image sources** — configurable combinations of Reddit, Tumblr, Unsplash, Wallhaven, Lorem Picsum, Bing, NASA APOD, the Metropolitan Museum of Art, the Art Institute of Chicago, and AI-oriented sources. Provider availability and credentials vary by feed.
- **Mood-aware selection** — Open-Meteo weather and the Canadian English Google News edition can influence the visual atmosphere. This edition can include stories outside Canada, not a representative global sample. Manual location settings are supported, with an optional IP-geolocation fallback.
- **Local environment telemetry** — an Ecowitt-compatible LAN HTTP adapter reads indoor temperature, humidity, and pressure; hourly readings can be retained in SQLite and exported for analysis.
- **Curation tools** — rate or ban images, keep loved images in the collection, edit crops, exclude keywords, configure pools and schedules, and optionally run background vision analysis.
- **Desktop integration** — a GNOME/Mutter idle monitor launches the Chromium kiosk after inactivity, while PulseAudio/PipeWire activity prevents interruption during playback.
- **Resilient slideshow behavior** — the TV preloads the next frame through one authoritative path, retries transient media failures at 1, 2, 4, and 8 seconds, and holds the current image when its host is unreachable.

Lumina keeps the browser’s slideshow bounded to at most two slide elements. That is a memory-conscious design constraint, not a promise of a fixed whole-process RAM footprint; Chromium, GPU drivers, image dimensions, and enabled effects still matter.

## Architecture at a glance

See the [C4 context, container and current/target component views](docs/architecture/README.md).
They are generated from one Structurizr model. The deployment stays one daemon
with the existing browser UI and local stores; proposed internal improvements
are not an additional runtime or a completed refactor.


The control surface is REST-first for durable mutations. Socket.IO remains the live-sync and progress channel, with compatibility handlers retained during the migration. The client keeps snapshot normalization at one boundary so TV and remote views consume the same state shape.

## Runtime requirements

Lumina targets a Linux desktop session with:

- The Node.js version declared in [`.nvmrc`](.nvmrc); supported launchers validate this pin
- Chromium or a Chromium-compatible kiosk binary
- GNOME/Mutter session utilities: `busctl` and a working user D-Bus session
- PulseAudio or PipeWire’s `pactl` command for the media-playback guard
- A display session available to the logged-in user when kiosk mode is enabled

The server listens on port `5000` by default and serves the production client from `client/dist`. The idle daemon uses a 10-minute inactivity threshold by default. The development client uses Vite on port `5173` and routes API/socket traffic to the server.

## Quick start

```bash
git clone https://github.com/esaul314/lumina.git
cd lumina
npm run install-all
cp config.json.example config.json
cp .env.example .env
```

Edit `config.json` for local, non-secret settings such as the port, location, Ecowitt gateway, units, and sensor-history retention. Put credentials and API tokens in `.env`; both files are ignored by Git.

Start the development server and Vite client:

```bash
npm run dev
```

Open one of these views:

| View | URL |
| --- | --- |
| TV dashboard | <http://localhost:5173/?mode=tv> |
| Remote control | <http://localhost:5173/?mode=remote> |

Without `mode`, Lumina chooses a view from the viewport and user agent. A desktop-sized browser defaults to the TV view; a small or mobile browser defaults to the remote.

## Production deployment

Build the client before starting the daemon:

```bash
npm --prefix client run build
./launch.sh
```

The launcher starts the Node server and refuses to create a duplicate instance when port `5000` is already owned. The production URLs are:

- TV: <http://localhost:5000/?mode=tv>
- Remote: <http://localhost:5000/?mode=remote>

For a persistent desktop installation, use the user service installer. It derives the current user, home directory, Node path, D-Bus address, and runtime directory instead of requiring a hand-edited unit:

```bash
./scripts/install-systemd-user-service.sh
loginctl enable-linger "$(id -un)"   # optional: start the user service without an active login
```

Useful diagnostics:

```bash
systemctl --user status lumina
systemctl --user restart lumina
journalctl --user -u lumina -n 100 --no-pager
```

## Configuration and integrations

### Image feeds

The remote’s **Image Feeds** workspace manages categories, keywords, source toggles, pool retention, and scheduled activation. The built-in categories are Scenic Nature, Cosmic Space, Abstract Art, Liminal Spaces, and AI Creations, but pools are extensible.

Pool lifecycle values are prospective guidance, not an immediate cleanup command.
Age expiry runs on later crawls. The crawl size target can be exceeded by loved
photos, retained curated entries and existing oversized pools; a capped ordinary
crawl is published only on growth. Missing/invalid acquisition dates skip age
expiry, not size capping. Google Photos also applies policy on cache-feed
reconstruction and sync/import, so its visible feed can change after saving
without deleting its cache. Daily local-time activation takes effect independently
of crawls. Fields autosave on blur; each pool shows pending, saved or error status.
Errors retain the draft and offer retry (memory may already have changed); newer
edits are never replaced by older acknowledgements. Drafts last for the mounted
Image Feeds editor, not a reload or tab switch. Pool-policy acknowledgements
await persistence and report disk failure; identical policy retries attempt disk
again. Other collection commands and background saves retain their existing
best-effort behavior; their acknowledgements do not guarantee durability. Socket
listener failures are contained and logged, not acknowledged as successful. No persistence schema or rollback-reader change is introduced.


Some integrations are keyless; others are optional:

| Environment variable | Used for |
| --- | --- |
| `NASA_API_KEY` | NASA Astronomy Picture of the Day; the example uses `DEMO_KEY` |
| `USEAPI_TOKEN` | Optional UseAPI/Midjourney source for AI Creations |
| `TUMBLR_API_KEY` | Optional Tumblr tagged-search source |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google Photos OAuth setup |
| `GOOGLE_REDIRECT_URI` | Trusted absolute HTTPS callback URL (loopback HTTP is allowed for development), ending in `/api/auth/google/callback` |

Feeds are network-dependent and can be rate-limited or unavailable. A failed provider should reduce that provider’s contribution, not invalidate the local collection.
Review each provider’s terms, rate limits, attribution requirements, and image licensing before enabling a feed for anything beyond personal use.

### Private photo comments

In **Remote → Direct Control**, select the image (left/right for a portrait pair)
and use **Private photo comment** beside its rating. Read, create, edit, save or
clear plain text independently of ratings, loved status, captions and AI text.
Comments are not included in normal REST photo/state responses or Socket/TV
snapshots. Available from **1.1.0**; refresh an already-open admin page to load
the new editor.

Historical contract through1.1.19; replaced by the conditional1.1.20 protocol below:

`GET /api/admin/photo-comment?url=<encoded-current-photo-url>` returns
`{key, comment}`. `PATCH /api/admin/photo-comment` takes `{url, comment}` and returns
`{success: true, key, comment}` only after persistence completes. Text must be a
string of at most 2,000 UTF-16 code units before trimming; empty text clears.
Missing/invalid input is 400, an unknown current URL 404, missing comment adapters 503
(the shared route retains 501 for a missing dispatcher), and storage failure 500.
Failed reads do not enable blind edits; failed saves/clears retain the draft for
retry. Selection changes keep separate drafts; reloading or leaving Direct Control
loses unsaved drafts. Saved entries are cached only for the open tab lifetime;
this is not live multi-client synchronization or conflict detection. Concurrent
accepted writes are last-writer-wins.

#### Conditional gallery comments — released in1.1.20

Any gallery inspector now reuses the compact private editor from Direct Control.
Only the selected image loads a comment; lists and shared/TV snapshots remain
private-text-free. Save, cancel and clear are explicit. Up to32 per-URL session
observations live under the mounted admin owner across inspector Back, pages,
scopes and panels; clean entries may be evicted, never dirty/conflicting/pending-save
ones. If all slots are protected, return to a drafted image and save or cancel it.
After an uncertain save, editing retains the unconfirmed cue; cancel discards the
local draft and rereads latest, never silently labels an old baseline as saved or
undoes a possibly committed write. Reload or closing the admin loses unsaved drafts;
no local/session storage is used.
Private GET/PATCH responses, including conflicts, carry `Cache-Control: no-store`.

GET/write replies advertise `precondition: 'exact-comment-v1'`.
PATCH requires `{url, comment, expected}` with the exact last-read saved
text, including the empty string. Missing expected returns428; malformed values
400. Different current text returns409 with private `latest: {key, comment,
precondition}`; the draft remains until an explicit use-latest or keep-draft-
against-latest choice, then a separate save. A current value already equal to the
request succeeds without rewriting, so a lost-success acknowledgement can retry
identically. This is current-value comparison, not revision/ABA detection or a
multi-process transaction. Old unconditioned clients must reload; new clients
refuse safe-save editing when the server lacks the marker. Unsupported mixed
versions/downgrade between read/write are not a distributed consistency promise.
Known-photo lookup remains unchanged in identity but opts into retained read-only
Google rows, avoiding unrelated cache repair. Independently accepted and released
in1.1.20; refresh an already-open admin to load the new conditional editor.

A private, versioned `privatePhotoComments` section in `curated_collections.json`
keeps one comment per identity across pools. Google proxy media IDs survive
render/signed-URL refresh; other images use exact stored URLs. Changed public URLs
are new identities. Normal saves, crawl updates and startup dedup retain comments;
removed photos' annotations are retained without destructive pruning, but the API
only exposes currently known curated/external photo URLs, not arbitrary previews
or guessed aliases. Corrupt/unsupported private documents refuse edits. All
collection-file replacements use the same temporary-write/rename boundary;
ordinary write/rename failure preserves the original, without promising power-loss
transactions or multi-process locking. Include this existing file in backups.

Before rolling back to an older collection writer, stop the writer and back up
LATEST data plus a validated, separately protected private comment section.
Pre-1.1.0 writers discard this section on save. Before returning forward, stop the
legacy writer and atomically merge protected comments into the LATEST document,
preserving newer ratings/settings and refusing conflicting newer comments.
Never restore an older whole collection file over newer curation. Release 1.1.0
qualifies this handoff with the actual previous codec in disposable files;
it is not a live downgrade or off-host recovery guarantee.

“Private” means local curation metadata excluded from shared snapshots, not
new authentication, encryption or network-access control. Existing trusted-local
admin access remains the boundary. Do not expose this API as a public service.

### Direct Control quick rating — retained in1.1.26

Direct Control exposes all ten shared rating buttons immediately for the selected
photo/side, plus reset-to-unrated and a simple adjacent permanent-membership switch.
There is no Edit/Save step, ownership/legacy menu or score migration. These are the
existing ordinary immediate actions, not a new durable/CAS guarantee. Comments,
crop, pairing and playback keep their existing owners. Conditional advanced editing
remains in Deck/gallery; its drafts survive Direct visits but are not edited there.
The independently accepted immediate controls first shipped in the isolated
Direct-only1.1.25 hotfix and remain unchanged in the combined1.1.26 main release.
The Rating Deck now receives its separately accepted conditional workflow below;
Direct rating still has no extra step. Existing admin tabs need a normal refresh
to load new frontend code. The normal main release retains the exact deployed
hotfix ancestry without changing the accepted application tree.

### Rating Deck conditional curation — released in1.1.26

The Independent Rating Deck uses the shared explicit score/permanent editor and
bounded session drafts with gallery inspection; drafts survive Direct visits. Supported
curated-local saves require the existing conditional capability; conflicts and
uncertain retries stay deliberate. External-only legacy controls remain separately
labelled best-effort/unconfirmed; missing/mixed/error observations never fall back.
The open gallery temporarily suspends deck editing, without losing its draft or
preview context. Acks cannot select another card, and unrelated list updates retain
the observed URL; removal clamps to a remaining card, without new media identity.

A failed deck preview no longer automatically bans or marks a photo broken.
Retry and Next/Skip only affect this preview/deck, not saved curation or TV selection.
An eligible score1 ban requires a separate explicit Save and may change playback.
Failed saves retain the card and draft. TV-side broken-photo recovery is unchanged.
Crop, pairing and Cast remain separate existing actions, not newly guaranteed
conditional writes. Independent review accepted this source; the combined1.1.26
release deploys it alongside the immediate Direct controls. The named1.1.25
rollback and fresh data-preservation evidence are retained in native release notes.

### Historical Direct Control conditional curation — shipped in1.1.23

The1.1.23 release used the same compact **Edit score / permanent membership**
editor as the gallery, labelled with the current image and split side. The quick
rating source correction above supersedes this Direct UI; the shared conditional
workflow remains in the purpose-built Deck/gallery surfaces. Curated-local
saves require the existing image-bound capability and last-read observation; saved,
draft, loading, conflict, failure and explicit retry states are separate. Incoming
rating/membership changes re-read the selected observation, preserving a dirty
draft for deliberate reconciliation. Invalidations observed during a save are
retained in that same image entry: settlement starts one fresh read, with fields
locked and no current saved confirmation until it settles. A newer value or
ownership becomes a conflict; a matching fresh observation confirms success.
Reload saved curation also checks ownership. Only an actual conditional
confirmation says saved; generic photo echoes do not.

After an uncertain result and deferred refresh, the fresh observation is shown
without replacing the original draft/precondition. Fields stay locked; **Save
curation** explicitly retries that exact original conditional request, including
committed-rename recovery. It does not save against a silently adopted latest
precondition, and changed owners may reject it. Use latest, keep draft against
latest, or cancel are deliberate reconciliation choices; cancel re-reads and
cannot undo a possibly committed write. A failed refresh remains disabled until
read retry. Use latest and Keep draft are unavailable during any active read or
save; Keep additionally requires an editable latest observation. Cancel and
manual reload cannot escape an active request. The same pure legal-transition
guards protect the reducer even if a UI control is forced enabled. Read/save
completion must match both its active phase and current token; failed reads
consume their token, and settled reconciliation cannot revive older completions.
This remains URL/request-scoped through side/panel/gallery remounts, without a
status-driven refresh loop or a legacy fallback.

One bounded16-entry admin-session curation owner spans Direct Control, both split
sides, gallery inspection and gallery close/reopen. Reload clears it. Comments have
their separate bounded private owner; temporary selection still clears on gallery
close. Neither uses browser storage. Late replies update only their original
URL/request entry and never select or navigate another image. Provider facts,
crop/pairing/preview and score1 playback advancement keep their existing owners.

The read projection adds optional boolean `legacyEditable` for known external-only
rows with NO saved or runtime local occurrences. Older servers default false.
Only that observation exposes a separate keyboard-native **Legacy external
controls · best effort** disclosure in Direct Control. These preserved generic
controls remain optimistic/last-writer-wins, with no durable, cross-client or
provider-refresh guarantee; their status says request sent, persistence unconfirmed.
They are not a strict-save fallback. Errors, absent capability, mixed ownership,
local divergence or unknown rows never enable them. The1.1.23 release did not migrate legacy Image Feeds or external callers; the
source-only Rating Deck follow-up above is separate. Do not treat generic replies
as strict saves.
A later ownership change still requires a fresh observation; this is not an
exclusive multi-process lock or a new identity model. Independent source review accepted R3; physical-device and provider checks remain separate.

### Conditional gallery curation — released in1.1.21

In a gallery inspector, **Edit score / permanent membership** exposes explicit
saved-score (integer1–10 or null) and strict boolean membership changes. Drafts
remain separate from private comments, provider facts and temporary selection.
In1.1.21, up to16 per-URL drafts survive navigation inside the mounted gallery;
closing it or reloading clears them. The accepted source above extends this to
one admin-session lifetime across both curation surfaces. Save is explicit; cancel reloads latest and cannot undo
an uncertain successful write. Query removal returns to the refreshed gallery.

`GET /api/admin/photo-curation?url=<encoded-exact-url>` returns the image-bound
`curated-fields-v1` capability, editable/reason, occurrence total, up to20 saved
occurrences and opaque `expected: {owners, revision}` fingerprints. Both GET and
PATCH are no-store. `PATCH /api/admin/photo-curation` requires
`{url, capability: "curated-fields-v1", expected, patch: {rating?, loved?}}`, with
at least one allowlisted field. Missing expected is428; malformed input400;
changed observation/ownership or unsupported source409 with allowlisted `latest`;
unavailable adapter/dispatcher503; file or announcement failure500. A successful
response follows synchronous atomic collection-file persistence, then runtime
application; no generic-photo or Socket fallback is used. An identical lost-ack
retry checks actual disk; an uncertain rename before memory applies can reconcile
without rewriting only when the original runtime precondition/occurrence positions
still match and disk equals exactly that patch, including untouched saved fields.
Keep the original draft/precondition to retry: a new GET alone cannot authorize
repairing divergence. Other metadata/private sections are not restored or
rewritten. A different stale draft must reconcile explicitly and save again.
Failed reads never enable a blind save.

Only curated-local exact URLs with matching saved/runtime ownership are editable.
Every matching local occurrence is updated. External/Google, mixed or divergent
rows are read-only with reasons; comments remain independently available. Unknown
legacy saved fields are left unchanged unless explicitly selected. Existing
legacy generic REST/socket writers are not upgraded to this conditional protocol;
their best-effort persistence/last-writer behavior and startup dedupe remain.
The new editor detects completed changes, not future old-client overwrites, ABA
or multiprocess races. No identity/schema migration or cross-file transaction is
implied. NODE_ENV=test rejects this strict save rather than pretending persistence.

### Photo curation (released in 1.1.1)

The selected [curation milestone](./ROADMAP.md#selected-milestone-honest-low-friction-photo-curation--2026-11-26)
adds one shared rating control to Direct Control and the Independent Rating Deck.
Missing/new scores are `null` and display **Unrated**, with no numeric button
selected; **Reset to unrated** explicitly clears a score. Both `PATCH /api/photos`
and compatibility `POST /api/photos/rate` accept `{url, rating: null}`. Missing or
invalid scores retain existing rejection behavior. Existing numeric scores,
including legacy10, are not reclassified: their human/default provenance is unknown.
**Released in1.1.11, independently reviewed:**
unrated smart playback uses **System → General → Unrated playback weight**:
an integer2–10, default10 for previous behavior. It is an effective selection
weight within the chosen pool, not a human score; lower values favor rated
photos without rewriting stored `null` or explicit scores. `PATCH /api/state`
accepts `{unratedPlaybackWeight: 4}` (JSON numbers only); compatibility socket
`change-unrated-playback-weight` accepts the same numeric value. The preference
persists in the existing collection snapshot. Explicit saves and retries are
strict: failure can leave memory applied, but is not acknowledged saved; retry
the same value. A newer local draft remains unsaved when an older save completes.
Sequential playback and pool rotation/fairness are unchanged. Older writers omit
this field; before an authorized downgrade export the latest preference and
reconcile into the latest data on forward return, refusing conflicts rather than
restoring an old complete snapshot. Rating1 remains a ban;
resetting a broken photo does not make it eligible again. Manual/daily crawl,
Google refresh and normal file reconstruction preserve the distinction.

Comments default to a compact **Add comment** or **View/edit comment** disclosure.
Saved, unsaved, loading and error cues remain outside the folded editor; keyboard
or pointer folding never saves, clears or discards text. Per-photo drafts and
expansion survive left/right selection while Direct Control stays open, but not
reloads/tab exit. Portrait rating/reset controls affect only the selected side.
The curation card is qualified at320px and desktop widths with44px-high rating
and disclosure targets. The existing trusted-local privacy/access boundary,
last-writer-wins behavior and private-comment API/identity limits above remain.
Released in1.1.1; refresh an already-open admin page to load the new controls.

### Ecowitt-compatible sensors

In **Remote → System → Environment**, add an Ecowitt-compatible LAN gateway and select the active source. Lumina polls one active profile at a time through `GET /get_livedata_info`, normalizes canonical metric values, and keeps the configured display units separate from storage.

The adapter boundary currently covers temperature, humidity, pressure, and the raw gateway payload. Compatibility includes GW1100, GW1200, GW2000, GW3000, and compatible consoles that expose the generic LAN API. Check the [official Ecowitt HTTP API protocol](https://oss.ecowitt.net/uploads/20260109/HTTP%20API%20interface%20Protocol%20%28Generic%29-%28V1.0.5-2025-10-08%29.pdf) for device-specific payload support.

### Weather and location

Lumina uses Open-Meteo for outdoor conditions and daily forecasts. Explicit manual
location selection takes priority and bypasses IP lookup. Otherwise automatic
location makes one server-side HTTPS request to `https://ipwho.is/`, with a
three-second deadline covering both the request and JSON body. Failed, denied,
rate-limited, timed-out or incomplete responses use the configured `location`
from `config.json`, without borrowing labels from a different location.

Automatic lookup exposes the server's public egress IP to the provider and gives
an approximate location, which can reflect a VPN or ISP rather than the display.
Use manual selection to avoid that IP-lookup request. The provider's
[documented free endpoint](https://ipwhois.io/documentation) needs no API key,
permits commercial use and allows 1,000 requests/day per client IP, with no uptime
SLA (terms checked November 2026). Availability and quota remain external limits;
there is no retry loop. Manual selection bypasses IP lookup, not the subsequent
Open-Meteo forecast request. Forecasts use one five-second deadline covering
headers and JSON body, with owned cancellation/cleanup and no retries. HTTP,
transport, JSON, timeout and invalid current-observation failures do not replace
valid cached weather or physical state and do not broadcast a successful refresh.
A cold `GET /api/weather` returns HTTP 500 on failure without caching it; the next
existing request/refresh can recover. Current temperature and weather code must
be finite numbers; other forecast fields and unknown numeric WMO codes preserve
their existing behavior.

Location edits invalidate the weather cache before refreshing; results for an
obsolete location selection cannot repopulate it. Last-known physical alignment
remains until a successful refresh (it is not a new-location measurement). There
is no TTL/stale indicator or general latest-request policy; requests for the same
selection may still overlap. Weather and time-of-day alignment are independently
configurable from the remote.

### Google Photos

From1.1.2, local cached media accepts only nonempty opaque IDs made of ASCII letters,
digits, `_` and `-`; it never coerces, trims or decodes a service input. Valid
IDs keep their existing `<id>.jpg` names. The HTTP router's normal single URL
decoding is followed by the same validation; encoded/double-encoded path
vocabulary is rejected, not treated as an alternate identity.

Cache I/O rejects observed media-root symlinks and symlink/non-regular/multiply
linked files. Reads and writes own no-follow, nonblocking descriptors and validate
the opened file before reading or writing; writes recheck after network awaits.
The byte writer uses exclusive0600 same-directory staging, complete write/close,
then validated atomic rename instead of truncating the visible entry. A failed
write/rename preserves the previous destination bytes or absence/emptiness.
Owned temporary files are removed on failure; exclusive-open collisions are not
deleted. A failed cleanup/crash may leave an unreachable temporary orphan for the
existing orphan cleanup. Overlapping requests publish complete files in completion
order; already-open readers retain their prior inode. Metadata JSON writes remain
a separate non-atomic contract. This adds no fsync/power-loss guarantee or detection
of legacy nonempty corrupt/partial files.
Rejected initial IDs/targets make no provider request; a bad background-download
item is logged without stopping later valid items. Local filesystem failures
remain failures, not a new retry or transactional cache subsystem.

The configured directory ancestry is trusted and must not be concurrently
renamed/replaced by another local writer. These checks are not an openat sandbox
against hostile same-user code, nor new admin authentication. Cache identities,
provider metadata and existing data are not migrated.

The remote can register Google OAuth credentials, complete the local OAuth flow, and use the Google Photos picker. Set `GOOGLE_REDIRECT_URI` in the server environment to the exact trusted absolute HTTPS callback URL registered with the Google OAuth client; HTTP is accepted only for loopback development (`localhost`, `127.0.0.0/8`, or `::1`). It must end in `/api/auth/google/callback`. Lumina never derives that URL from request or forwarded host headers. Each real authorization is bound to the initiating browser with a short-lived, one-time state challenge. The development sandbox callback remains local. Selected media is cached as an external collection and proxied by the server so the TV can display it without exposing provider tokens to the browser.

## REST API surface

The API is intentionally small and inspectable. Examples:

```bash
curl http://localhost:5000/api/state
curl http://localhost:5000/api/photos?category=Scenic%20Nature
curl http://localhost:5000/api/environment
curl http://localhost:5000/api/environment/history/export?format=csv
```

The main routes are:

| Area | Routes |
| --- | --- |
| State and display | `GET /api/state`, `PATCH /api/state`, `POST /api/state/categories`, `POST /api/state/screensaver` |
| Photos | `GET /api/photos`, `PATCH /api/photos`, `POST /api/photos/rate`, `POST /api/photos/next`, `POST /api/photos/prev`, `POST /api/photos/preview` |
| Pools and feeds | `GET /api/pools`, `POST /api/pools`, `PATCH /api/pools/:name`, `DELETE /api/pools/:name`, `GET /api/pools/:name/photos`, `PATCH /api/pools/:name/feed-sources/:source`, `POST /api/pools/:name/crawl`, `POST /api/config/keywords` |
| Background work | `POST /api/jobs/recrawl`, `POST /api/jobs/vision-analysis` |
| Environment | `GET/POST /api/environment/settings`, `GET /api/environment`, `GET /api/environment/adapters`, `GET /api/environment/history`, `GET /api/environment/history/stats`, `GET /api/environment/history/export` |
| Integrations | `GET /api/weather`, `GET /api/config`, admin-secret routes, Google Photos auth and media proxy routes |

Socket.IO broadcasts `state-sync`, photo updates, job status, connection information, and live progress. Durable changes should use REST; sockets are still useful for low-latency UI synchronization and legacy clients.

## Development workflow

Run the baseline checks from the repository root:

```bash
npm test
npm run lint
git diff --check
npm run test:integration
```

For a production-client check:

```bash
npm --prefix client run build
```

The repository’s tests cover domain reducers and selectors, request/response boundaries, feed and sensor behavior, job services, and focused integration smoke paths. See [CONVENTIONS.md](CONVENTIONS.md) for the functional-core/effect-shell style and [AGENTS.md](AGENTS.md) for the operational guide.

## Repository map

```text
client/src/              React TV and remote UI, API adapters, pure state helpers
server/domain/           Functional core: commands, reducers, selectors, contracts
server/runtime/          Idle, kiosk, feed, schedule, and environment runtimes
server/services/         Crawlers and integrations: weather, sensors, vision, Google Photos
server/routes.js         REST route registration and transport decoding
server/sockets.js        Socket.IO live synchronization and compatibility boundary
config.json.example      Non-secret configuration template
.env.example             Secret/integration variable template
ROADMAP.md               Product and platform delivery source of truth
```

## Project status and boundaries

Lumina is an active, evolving personal project. [ROADMAP.md](ROADMAP.md) is the source of truth for product direction; [FUNCTIONAL_REFACTOR_ROADMAP.md](FUNCTIONAL_REFACTOR_ROADMAP.md) tracks the supporting architecture work. Runtime-generated collections, credentials, caches, and sensor history are intentionally local and ignored by Git.

The server is designed for a trusted home LAN and currently enables broad CORS for local control. Do not expose it directly to the public Internet without adding authentication, access controls, and an appropriate reverse-proxy boundary.

This repository does not currently include a checked-in `LICENSE` file. Treat reuse and redistribution accordingly until explicit licensing terms are added.

### QR & IP Badge preference

The badge is off when no saved preference exists. Explicit boolean on/off values
are saved in `curated_collections.json` alongside supported widget settings and
restored on startup; unrelated collection/settings saves retain the preference.
Both remote-control and legacy socket toggles keep their existing set-visible
semantics. An explicit badge patch retries persistence even when memory already
has that value. A failed disk write returns the existing HTTP500 contract and
suppresses that command's sync event; applied memory is not rolled back. Retry
the same value to persist it. Other widget persistence/defaults are unchanged.

Versions before this preference support can drop it when rewriting collections.
An upgrade retains the latest settings file; a downgrade requires separately
protecting this preference before an old writer runs and merging it into the
latest document on forward return, never restoring an older whole data snapshot.
This does not migrate other widgets or change QR generation/network policy.

### Indoor elapsed history

The environment API retains its nearest comparable hourly24h delta contract
(23–25elapsed hours, not calendar yesterday or an aggregate). The accepted refresh correction
replaces that visible TV delta row with the two-line chart rather than showing both.
Other API consumers and history persistence are unchanged.

Only newly recorded, identified indoor observations qualify. Old history rows use
a constant model label and cannot prove device continuity, so they remain stored
but excluded. Indoor timestamps describe adapter receipt/poll time, not hardware
sampling time. Identity represents configured profile/connection, not hardware
attestation: an unconfigured physical relocation/replacement is not detectable.
Outdoor history is deferred because outdoor cache values were stamped with the
indoor poll time, not their own weather-observation time. No backfill is performed.


#### Indoor sparkline — released in1.1.19

The indoor widget adds a fixed58px trailing24-elapsed-hour graph ending at its
fresh current observation. Only persisted hourly rows with the same proven
configured profile/source and exact finite location qualify; legacy, future,
out-of-window or incompatible rows cannot draw comparable points. Outdoor history
remains deferred because its observation timestamps are not proven.

Temperature and humidity share a labelled time axis but have independent numeric
ranges in°C/°F and%. Temperature is solid, humidity dashed; isolated observations
use markers. Missing metrics, incompatible rows and gaps over90minutes break lines
without resampling or adding a current point. Accessible text gives observed
ranges, point counts and time coverage. Sparse, missing, stale and failed history
are explicit; current readings retain their existing meaning. The accepted refresh correction
removes the duplicate visible delta and keeps the enabled indoor reading/chart
tracks mounted through missing observations, without fabricating values. Weather
card widths are responsive tracks, not the intrinsic width of changing labels.
The existing environment poll/UI clock own freshness and recovery. No additional
endpoint, timer, schema, store or dependency is introduced.
Short-screen weather typography retains all three forecasts and attribution.


### Image-first Gallery — released in1.1.27

Released1.1.27 puts **Gallery** first in Image Feeds, with a Library selector,
submitted image search and photos before secondary controls. **Sort & filters**
and **More options** retain sorting, curation constraints, refresh, page selection
and technical help; applied constraints and reset remain visible when closed.
Thumbnail buttons open images; separate checkboxes only select. Review/Clear
remain explicit, selection stays text-only and local across queries/pages, and
closing Gallery or reloading clears it. Back/Escape preserves the browsing context;
private comment and conditional curation drafts keep their existing session owner.

Independent browser review and fresh release gates pass. Guarded live Gallery
browsing, selection and inspector checks deliver no application writes. Refresh
existing admin tabs normally; copy unsaved text first. Named1.1.26 rollback is
retained; physical touch/AT/provider/GPU/RSS acceptance remains separate.
No provider, persistence, weather or architecture-model implementation is included.

### Photo-first inspector — released in 1.1.29

Back, image position and Previous/Next stay above the photo and optional editors.
The native dialog survives cross-page reads, with explicit loading/retry states
and no stale image or editor target. Unknown/unavailable libraries are distinct;
a missing URL means only not observed on that page, not deletion or absence from
the whole query. One history entry owns Back/Escape: the opened page restores its
original opener/scroll; after crossing or curation refresh, return targets the
current image on the accepted page. Pending close returns to results without
reopening. Selection and existing bounded private editor drafts remain intact.

Fresh release gates and guarded served-UI checks pass, including a client-held
page failure/retry, both page directions and Back/focus restoration. The live
probe substitutes private/editor/provider/climate reads and delivers no application
writes; explicit saves and races are qualified in disposable fixtures. Named
1.1.28 rollback is retained. Refresh existing admin tabs normally; copy unsaved
text first. Physical touch/AT/native zoom/provider/GPU/RSS acceptance remains
separate. No API, persistence, provider or architecture-model change is included.

### Environment admin recovery — released in1.1.33

System → Environment loads current readings, recent history, sensor settings and
connection types independently. A history failure no longer hides working sensor
state or device settings. Scoped Retry actions retain mounted device/unit/JSON
drafts, support keyboard focus, and distinguish unavailable data from a genuinely
empty result. Failed refreshes keep prior values with an unconfirmed cue and their
original timestamps. Recent snapshot counts describe loaded rows, not total storage.

The existing60-second current/history cadence and24-row query stay unchanged.
Old replies from a disposed editor or before an accepted settings save cannot
replace the newer view. Existing whole-settings save/reconciliation, best-effort
persistence and follow-up-read wait remain unchanged: this is not durable draft
storage, write CAS, a new deadline or physical sensor-health verification. Copy
unsent work before leaving/reloading the editor; read-retry retention does not
make drafts durable across remounts.

Fresh qualification, named1.1.32 offline rollback and guarded actual served-UI
checks pass. Sensor/settings/history/adapter replies and private/provider/image
reads are locally substituted; zero application mutations are attempted or
delivered. These checks do not prove an actual settings disk save, provider health,
physical touch/AT/native zoom or live downgrade. No backend/schema, C4/model or
schedule change is included. Refresh existing admin tabs to load the new assets.

### Scenic-pool creation — released in1.1.32

Use **Create New Scenic Pool** in Image Feeds for a keyword-driven pool, not a
manual image selection. Creation starts its existing crawl; provider availability
is not verified. Name, keyword chips and unsent text survive pending responses,
errors and panel/tab changes. Newer input is never cleared by a late reply.
Drafts remain after success too: **Start another pool** clears only the local
form, not server work. Copy unsent text before refreshing an existing admin tab.

After an uncertain receipt, **Check pool status** reads the current catalogue
before a deliberate retry. Unknown or duplicate row identities leave the read
unconfirmed; a matching observation does not prove who created it or that disk
persistence succeeded. Known local names remain conservatively duplicate-blocked
until canonical updates. No automatic retry or whole-state replacement is added.
Existing keyword grammar, server duplicate guards, best-effort persistence and
crawl behavior remain unchanged; no durable draft, global CAS or manual-feed
prerequisites are introduced.

Fresh qualification, named1.1.31 offline rollback and guarded actual served-UI
checks pass. The live checks intercept synthetic creation/recovery and telemetry,
substitute private/provider/effectful climate reads, and deliver zero application
mutations. They do not establish provider health, physical touch/AT/native zoom,
live downgrade or durable disk commitment. No architecture-model or schedule
change is included.

### News and Weather mood — released in1.1.31

The immediate native On/Off switch is keyboard-accessible. Its status distinguishes
no usable observation yet, a genuine headline result, unavailable input and an
older retained result. A neutral score from valid headlines is meaningful; cold
zero-headline fallback or empty/error content is not a fresh neutral observation.
The displayed last-usable-check time is not an article publication timestamp.

Only supported unprefixed, unnamespaced RSS2 item/direct-title text or title CDATA
is scored. Comment/description CDATA, nested titles and extension namespaces do
not become headlines. Existing lexicon, thresholds, provider/edition and polling
cadence stay unchanged. One five-second deadline bounds each fetch-plus-body
attempt; failures retain the last usable score/mood/time, and older/stopped work
cannot publish. This is not a general XML validator or response-byte ceiling.

Mood is a preference among available photos, not a guarantee. Snow/rain still take
priority; otherwise news mood or Cloudy fallback applies. Existing alignWeather
runtime behavior remains: this release does not add disk persistence or claim
storage verification. Guarded served UI checks block application writes and
substitute effectful climate/private/provider reads. Physical TV/touch/AT,
provider health and GPU/RSS remain separate. Adjacent legacy Vision overflow on
narrow screens is deferred; only the mood region's narrow/200% text is qualified.
Refresh existing admin tabs normally; copy unsent text first.

### Recoverable Image Feeds sources — released in1.1.30

Choose a scenic pool in Source Manager, then use the source's direct On/Off switch
or labelled parameter fields. Configured counts, empty states and format help keep
setup clear on narrow screens. On enables future crawls; it does not verify provider
availability, and this panel does not start a crawl. Pending/error state belongs to
that pool/source, and newer unsent input survives responses, panel and tab changes.
After an uncertain request, use **Reload current settings** before a new deliberate
edit: no obsolete parameter list is blindly retried. Fresh idle server observations
remain directly editable. **Server accepted** describes runtime settings only;
the existing best-effort writer does not establish durable disk commitment.

Fresh qualification and guarded served-UI checks pass; live source mutations are
intercepted, while real writes/failures/races use disposable fixtures. Named1.1.29
rollback is retained. Refresh existing admin tabs normally, copying unsent text
first: session drafts do not survive reload. No provider/persistence/API/schema or
architecture-model change; physical touch/AT/native zoom/provider/GPU/RSS remain
separate.

### Released collection gallery

In Image Feeds, open **Gallery** to browse saved permanent
images across pools, independently of the active slideshow. Grid pages contain24
images; open an image for next/previous buttons or arrow-key navigation across
pages. Escape returns to its grid. Excluded and unavailable images are labelled;
browsing never rates, crops, marks broken, changes membership or advances playback.
The gallery is ephemeral, not a live snapshot. Permanent browse/inspect shipped in1.1.15; the scoped search/sort extension below shipped in1.1.16.

`GET /api/admin/permanent-gallery?page=1&pageSize=24` is a read-only admin projection
with no-store responses. Positive integer pages and page sizes1–60 are accepted;
past-end pages clamp to the final page. The response contains `page`, `pageSize`,
`pages`, `total` and bounded `photos` (`url`, `title`, `pool`, `exclusions`). Permanent
means boolean `loved: true`; exact-URL duplicates use first permanent occurrence
in curated-pool order, then Google. Existing source-local Google normalization is
read-only here, with unavailable rows retained; no new identity migration or
signed-provider metadata is returned. Existing Google image delivery can still
contact its provider/cache; byte availability is not guaranteed by membership.

The scoped extension retains this endpoint and adds optional `scope`, `q` and
`sort` parameters. Scope defaults to `permanent` (strict loved membership);
`local:<exact pool key>` browses all valid stored rows in that named pool, while
`google-cache` browses retained normalized cache rows. Tagged keys avoid display-
name collisions. Unknown/deleted/renamed or malformed local scopes return
`status: unavailable`; an empty local array is available and empty. Zero Google
rows is `unknown`, since its owner does not distinguish empty, absent and failed
reads. Neither presence nor absence establishes connectivity. No provider-specific
subset is inferred from URLs.

Responses additionally contain `scope`, `status`, `scopes` (id/label/status),
`q`, `sort`, `matching`, and optional saved `author` text per photo. `total`
counts exact distinct URLs before search; `matching` controls page counts.
Query is normalized NFKC/lowercase/whitespace, up to200 code units and12 literal
AND words over saved title, author, pool name and the selected observation's recorded source. Source may be missing or unverified and is never inferred from URLs. Comments, dates, ratings,
descriptions and inferred metadata are excluded. Sort accepts `stored`, `title`,
`author`, `pool` or the latter three with `-desc`; missing values are last in
either direction and exact URLs deterministically break normalized ties.
Filter/sort precede pagination. Invalid query/paging/sort returns400; unavailable
scope is a200 envelope with no rows. Read-only metadata discovery never contacts
providers or repairs caches.

The Image Feeds catalogue's Browse action opens the existing Gallery for a
named scenic pool; Google Photos opens the distinct retained Google cache.
Browsing does not select a playback feed. Focused panel mode exits to reveal
the Gallery; temporary Gallery selections and feed drafts are retained.

Use the scope/search/sort controls inside the existing gallery and Refresh
collection to rediscover current keys. Search applies explicitly; changing applied
query/sort/scope resets page. Inspector return preserves that context; labelled
previous results are inert while loading. Name-based scope keys are not durable
identities. Provider subsets, dates/ratings/comments querying, selection and
editing remain outside this extension.


#### Curation finder extension — released in1.1.17

The read-only gallery adds optional `score`, `membership`, `exclusion`
parameters, AND-composed with existing `q` before paging. Score accepts `any`
(default), `scored`, `unrated`, `unknown`, or exact `1`–`10`. Only saved numeric
integers1–10 are scored, with no human-provenance claim; missing/null is unrated,
all other values unknown. Membership accepts `any`, `true`, `false`, `unknown`
using strict saved booleans. A read-only Google option preserves saved membership;
normal playback and cache-repair defaults are unchanged.

Exclusion accepts `all` (default), `any`, `none`, `banned`, `broken`, `keyword`:
these mean the existing three known exclusion labels only, not complete playback
eligibility. Unsupported parameter values (including arrays/repeated values) reject
with400. `sort=score` or `score-desc` orders valid saved scores numerically, with
unrated/unknown last in either direction and exact-URL ties. First exact URL owns
metadata before filtering. Each photo additionally returns `savedScore` (valid
integer or null), `scoreState` and `membership`; raw malformed values/comments
are never returned. Response echoes applied filters; total/matching retain their
existing pre/post-query meanings.

Advanced filters are collapsed by default. The applied summary remains visible;
Reset search and filters clears both draft/applied search, sort, filters and page,
preserving scope. Inspector return retains the applied context. No orientation,
date/comment/provider predicates, selection, editing or writes are introduced.
Source accepted after independent review; 958 shared assertions, 422 native tests
and 59 browser journeys pass, with lint/private build passing. Inherited strict
diagnostics and four lint warnings remain; physical/AT/provider/performance
acceptance is unverified. Source acceptance was followed by the separately
authorized1.1.17 release above.


#### Temporary multi-image selection — released in1.1.18

The gallery adds a checkbox separate from each inspector button and an
explicit Add current page action. It selects only the current ready page, never all
matches. The200-observation cap is all-or-nothing for a page add; duplicate URLs do
not consume another slot or replace the first observation's metadata. Changed URLs
and query strings remain distinct; no canonical URL or Google-ID merging occurs.

Selection survives query/filter/sort/scope/page changes, refresh and inspector
Back/Escape, but closing/unmounting the gallery or reloading clears it. Counts show
total/on-ready-page/off-page; pending/error pages have unknown page counts and
disabled additions. Review temporary selection opens a bounded text-only list
(max200), with explicit remove/clear and original labels. No review images are
mounted. All selections are previously observed/unvalidated, not confirmation of
current membership or media availability; missing/renamed sources are not rechecked.

No browser storage, URL/history selection payload, extra validation API, server
write or manual feed is introduced. Independent review ACCEPT: 1,000 model-based
transitions and focused built-headless probes passed. Bound958shared/424native/
60browser journeys, lint/private build pass. Strict203/17/43 and four lint warnings
remain inherited; physical/AT/provider/performance acceptance unverified. Initial
source-only acceptance was followed by the separately authorized1.1.18 release above.


## Dashboard fallback consent protocol

The Dashboard explains the potential photo transfer before enabling Vision
fallback. Its guarded consent request sends the last observed server revision.
The single server process generates a fresh epoch at startup and advances a
monotonic revision for every consent intent, including an explicit no-op revoke
through a legacy path. The Dashboard can order same-epoch socket and HTTP state. An obsolete guarded request receives a 409 with the current state; it is
not retried automatically.

A network failure can leave the outcome unknown. The Dashboard retains that
uncertainty for the tab, including reloads, and offers an explicit **Turn off
fallback and unlock** action. A confirmed revoke invalidates earlier guarded
Dashboard requests; if the revoke itself cannot be confirmed, the switch remains
locked. Browser storage failure also fails closed.

This is not a global ordering guarantee: older unconditional REST or socket
clients remain supported and a delayed legacy enable can still follow a newer
revoke. Refresh older Dashboard tabs to use the guarded path. A current client
connected to an older server without the revision disables the guarded switch
rather than falling back to an unprotected write.
