# Lumina

**Turn a quiet screen into a view worth looking at.**

Lumina is a local-first ambient display for a Linux desktop or living-room
HTPC. It brings together images you choose, an understated clock and weather
dashboard, optional indoor readings, and a phone-friendly remote—without
turning your room into another attention machine.

[Get started](#quick-start) · [Explore the features](#what-you-can-do) ·
[Architecture](#built-to-be-read) · [Roadmap](ROADMAP.md)

![Lumina TV view with a clock, weather, and an illustrated mountain scene](screenshots/readme-tv.png)

<details>
  <summary><strong>See the mobile remote</strong></summary>
  <p align="center">
    <img src="screenshots/readme-remote.png" alt="Lumina mobile remote with photo preview, crop control, and rating buttons" width="320" />
  </p>
</details>

*These previews use an illustrative scene and synthetic data; the interface is
rendered by Lumina. Your images, widgets, and layout will be your own.*

## What you can do

- **Make the screen yours.** Display curated imagery with smooth transitions,
  adjustable crops, themes, and optional atmospheric effects. Portrait images
  can be paired side by side.
- **Keep the useful things quiet.** Add a clock, weather forecast, photo
  attribution, and, with a compatible Ecowitt gateway, indoor temperature,
  humidity, pressure, and a small history chart.
- **Curate from the couch.** Use the responsive remote to browse the gallery,
  rate supported local and retained Google-cache images in the Gallery, exclude
  images, save favourites, adjust crops, manage feeds and schedules, and keep
  private notes. Eligible Google curation is stored in Lumina's cache, not
  Google Photos; other external or mixed owners and unresolved source reviews
  remain read-only. If a reliable local acquisition time changes, Gallery
  curation requires a fresh review; a matching time does not prove identity.
  Batch changes are separately guarded per image. A fully
  confirmed batch of eligible local and retained Google-cache photos with known
  previous values can offer one session-only Undo; it is non-atomic and stops
  on conflict or an unconfirmed response. Google edits change Lumina's cache,
  not Google Photos. Another cooperating save, even unrelated, can prevent Undo.
  Uncertain and unknown-previous-value batches do not offer it, and it does not
  fence independent writers. An optional recovery report can retain image URLs,
  titles and observed source details, including pool names and positions, in the
  browser tab across reloads; same-origin scripts can read it.
  It can be saved during a batch: an in-flight save is unconfirmed, and the
  snapshot does not update automatically. Saving again asks before replacing it.
  You can also download and reopen a report file after closing the tab. The file
  contains these private details and edit outcomes; keep it private and remove
  it from shared devices when finished. Opening a report never applies changes:
  remaining items need fresh review before an explicit save, and earlier reported
  successes are historical, not rechecked. If a recorded source observation has
  changed, reselect that image in Gallery. Older reports or oversized reports may
  lack an earlier observation and cannot be compared. Pool positions can change
  without the image changing, and matching observations do not prove identity.
  A report is not durable image identity or an automatically updated backup.
  For recognized Wallhaven image links, the inspector offers a provider-page
  link as a review clue; the page may be unavailable or show different content.
  An explicit local-pool metadata download includes saved pool entries, ratings
  and any custom row metadata; separate private photo notes are optional. It
  excludes unrelated settings, image files, the Google cache and manual-feed
  membership. Image links or custom fields may still contain private information
  or secrets. Keep the file secure. It is limited to an 8 MiB saved collection,
  is not a complete backup and has no in-app import yet.
  After checking a saved manual feed's references, an optional cache check
  reports nonempty, missing/empty and unavailable Google cached files. Local
  references are reported separately as not checked. It does not download photos,
  validate image contents or establish provider connectivity.
  Create a manual feed from up to 20 selected local-pool and retained Google
  photos together, in selection order. Preview before saving; playback starts
  disabled. Preparing local photos can save references even if you cancel.
  With backend 1.1.308 or later, a change to selected Google source fields
  between preview and a new save requires another preview. This does not prove
  photo or account identity and does not fence independent writers.
  After an unconfirmed create, you can explicitly save its exact retry in this
  browser tab and reopen it after reload. The record contains the feed name and
  source references and is readable by same-origin scripts; no image bytes are
  stored. Opening it never sends a create; retry only deliberately and clear
  the saved record when finished. Browser or tab behavior can remove or restore it.
  Existing feeds can also add up to 20 mixed local and retained Google photos
  in selection order, one at a time. Shared-URL local rows may need individual
  review and later addition. For one selected local image with a shared URL,
  manual-feed creation, addition or missing-reference replacement can choose a
  currently observed row; it does not merge scores or establish historical
  identity. Same-URL comments remain shared. After a fully confirmed local or
  mixed batch addition, Undo removes one added feed reference at a time. Earlier
  local additions can be undone only while their original source observations
  still match; later preparations can prevent it. Each removal is separate and
  may be unconfirmed, with no automatic replay. Original photos and prepared
  local references remain. Leaving review, changing selection, or a feed or
  source change stops Undo.
- **Mix your sources.** Configure image pools using sources such as Reddit,
  Tumblr, Unsplash, Wallhaven, Picsum, Bing, NASA APOD, and museum collections,
  or select images with Google Photos Picker. Availability, provider policies,
  credentials and retention rules vary. Some integrations use undocumented
  endpoints; check each provider’s terms and attribution requirements.
- **Let the display fit the room.** A GNOME/Mutter idle integration can start a
  Chromium kiosk when the desktop is idle; audio activity helps avoid interrupting
  media playback. Optional time-of-day, weather and news mood settings influence
  image selection.

Lumina is designed for a dedicated display, but the two browser views are also
useful for trying the interface locally. The slideshow limits mounted slide
elements to two; that is a design choice, not a guarantee about total Chromium,
GPU or system memory use.

## Quick start

### You will need

- Linux with a desktop session; kiosk and idle integration target **GNOME/Mutter**.
- The Node.js version in [`.nvmrc`](.nvmrc) and npm.
- Chromium, a user D-Bus session and `busctl`; `pactl` for the audio guard.
- Git and network access for installation and any image/weather providers you use.

### Install and run locally

```bash
git clone https://github.com/esaul314/lumina.git
cd lumina

# With nvm installed, use the version declared by the project:
nvm install
nvm use

npm ci
npm ci --prefix client
cp -n config.json.example config.json
cp -n .env.example .env
npm --prefix client run build
./launch.sh
```

Open [the TV view](http://localhost:5000/?mode=tv) or
[the remote view](http://localhost:5000/?mode=remote) **on the same machine**.
The default port is `5000`; if you change it in `config.json`, use that port
instead. For an installed `lumina.service` that owns this checkout, an ordinary direct
launch asks that service to start, preserving its configuration. Without that
service, the fallback launcher checks the Node version and refuses to start when
the default port 5000 is already occupied. A caller that explicitly supplies both
manual-feed ownership settings uses the fallback directly; for a managed
checkout, supplying only one is refused rather than silently ignoring it.

Edit `config.json` for non-secret local settings such as location and sensor
configuration. Put provider credentials in `.env`; both files are ignored by
Git. A fresh configuration can be explored without enabling every integration.
An absent `.env` is allowed; a present file that cannot be read stops startup.
Inherited values normally take precedence. If the project `.env` declares a
nonempty `LUMINA_WRITER_LOCK_FILE` or `LUMINA_MANUAL_FEEDS_DIR`, a conflicting
inherited value (including an empty one) instead stops startup before data loads.
To change ownership deliberately, stop the current owner and make the project
and launch environment agree; preserve the existing lock file and data.
New kiosk browser launches omit Lumina's known provider credential variables and
`DOTENV_KEY` from their inherited environment. Other environment values are
preserved; this is not complete secret filtering, encryption at rest, or isolation
from other processes running as the same user. Already-running browsers are unchanged.
Startup retains dotenv's existing linked-file behavior. An active encrypted
`.env.vault` from an older installation is no longer supported: securely migrate
its values to a private `.env` before upgrading, then remove `DOTENV_KEY` from
Lumina’s startup environment. Keep the encrypted vault as a backup. Lumina refuses
to start with both that vault and `DOTENV_KEY` rather than silently ignoring it.
Settings saves refuse symlinked, multiple-linked or nonregular targets. An
interrupted initial save may leave a
secret-bearing staging hard link; startup can load the published file, but this
does not confirm that the previous save completed safely. Inspect `.env` and
retained `.env.*.tmp` files securely before recovery; do not delete a stage or
retry blindly. Recovery of a grant held only in a stopped process is not guaranteed.

> **Already running Lumina?** Building to `client/dist` replaces the assets
> served by that installation. Build separately for testing and use a planned
> deployment rather than overwriting a live display.

## Remote access and security

The server listens on **loopback only** and does not have its own user login.
Other local processes are trusted. A phone or another computer cannot use the
default loopback address directly.

For access from another device, use an **authenticated HTTPS reverse proxy**
that protects the entire application: static files, APIs, media, Socket.IO
polling and WebSocket upgrades. Forward only to the loopback listener, preserve
the external Host and browser Origin, and set `LUMINA_REMOTE_ORIGIN` to that
exact HTTPS origin, including a non-default port. That setting permits an
origin; **it does not provide authentication or TLS**. Do not expose the
listener or rely on plain HTTP passwords. Service logs can contain cached-media
filenames or IDs and Google Picker-session identifiers; restrict access to logs
and review them before sharing.

After updating the server, copy any unsaved drafts, then reload all open Lumina
display and remote-control browser tabs so they use the matching UI. Some older
Socket.IO control and failure-reporting events were retired; direct integrations
must be updated to use current interfaces. Older versions could send an
all-images-failed email using `alertEmail`; that alert was
retired for safety and has no current replacement. Do not rely on the old
setting for display-failure notifications.

If Remote cannot establish live updates at startup but HTTP still works, choose
**Open without live updates** to load a snapshot. The view can become stale and
controls can still send changes you explicitly make. Lumina continues trying to
reconnect; it does not repeat those changes. TV View requires live synchronization.
If the server identity changes, save any drafts and reload Remote. The initial
snapshot may be large. Large HTTP state responses negotiate Brotli or gzip when
the client supports it; clients that decline compression receive the same JSON
uncompressed. This does not change the access requirements above.

If the saved local collection fails to load at startup, Remote warns that local
photos and settings may be defaults. Lumina blocks local collection saves for that
process: resolve the load problem and restart Lumina before editing. The separate
Google cache and manual-feed store may still change.

## Make it your own

- **Image Feeds:** choose pools and sources, manage keywords and schedules, and
  use Gallery to browse saved collections. The All saved sources view searches
  known local-pool rows and retained Google-cache rows together; exact-URL
  duplicates show the first row, not proof of photo identity. Missing sources
  and unresolved feed references are not included. Provider access and image
  availability can change independently of saved metadata.
- **Google Photos:** configure your Google OAuth client and registered callback.
  `GOOGLE_REDIRECT_URI` must be the exact trusted callback ending in
  `/api/auth/google/callback`; HTTPS is required except for loopback
  development. Open Lumina for sign-in at the callback's exact origin (scheme,
  hostname and port); a different address is rejected before Google consent.
  Local OAuth uses localhost or 127.0.0.1 and a non-default listener port
  (normally 5000); the current boundary does not support IPv6 loopback, other
  127/8 aliases or browser sign-in on HTTP port 80. After authorization, return
  to Image Feeds to choose photos with review; Quick import is a separate action.
  For previously saved photos whose local images are missing, select photos in
  the reviewed selection flow. **Find possible missing matches** narrows the
  selected photos using saved IDs and local-file checks; it is only a hint and
  may include ineligible photos or miss items that could not be checked. You can
  instead choose **Review selected photos for recovery** to review every selection.
  Neither check adds new photos. Acknowledge once per review that missing
  original images cannot be compared, then choose separately whether to associate
  each source. Where available, saved and selected Google creation dates are shown
  as clues, not proof of identity or account. Review each pending decision in
  Gallery and choose Keep new source to attempt a download.
  After Keep, **Check local JPEG** uses the existing cache-only thumbnail path;
  it does not contact Google or repeat the decision. A JPEG response is a local
  observation, not identity proof. An inconclusive check may reflect a missing,
  non-JPEG or still-downloading file, or a local error.
  The session lasts up to five minutes. Selection order or count can change,
  so items may be repeated or missed; not every change is detected before an
  association. Close and start a new review if you change the selection. This
  does not prove account or photo identity.
  The separate new-selection option does not apply retention or remove files.
  Picker sessions and cached image availability have their own limits. A normal
  sync can report success before its background downloads finish, so that result
  alone does not prove image bytes were cached. Protected new-file and
  preserve-existing downloads need the native no-replace operation provided by
  `@openclaw/fs-safe` and supported by the host and filesystem. The lockfile
  includes Linux x64 and arm64 native packages; other environments and
  filesystems are not universally verified. If the native operation is
  unavailable, the protected download fails rather than replacing an existing
  file. The service may log “Failed to pre-download media item”; other errors
  can produce the same warning.
  If Google does not return a usable new authorization, Lumina does not
  replace the previously saved refresh token; any earlier client-credential
  changes remain. Return to Image Feeds and try the saved authorization if it
  still works, or deliberately retry Google consent. Google may issue a refresh
  token only on first authorization, so retrying might not resolve the issue.
  Use the same Google account as before: this check does not verify account
  identity or establish who owns older cached photos. The authorization page
  asks you to confirm before starting; a new confirmed attempt supersedes an
  older pending sign-in. An already-open photo selection may finish until the
  authorization changes. If two browser responses arrive out of order, the
  newer attempt may need to be started again. The non-mutating login HEAD
  returns 409 for either a pending attempt (which a new POST can supersede) or
  a busy exchange/recovery (which it cannot); without an Origin header it
  checks the callback host but cannot prove the scheme.
- **Weather and indoor readings:** set a location manually or use the optional
  IP-based lookup. Manual location avoids the lookup; weather requests still go
  to Open-Meteo. Configure an Ecowitt-compatible LAN gateway if you want indoor
  readings and optional local SQLite history.
- **Private notes:** photo comments are kept in local application data and are
  not included in the shared TV snapshot. They are not a substitute for
  operating-system access controls. Saving uses a fresh in-process observation:
  another save can require review even if the note looks unchanged. Independent
  writers are not fenced. After an upgrade, copy an unsaved note from an older
  open page before refreshing it to use the current save control.

### Reviewed Google imports and optional manual feeds

After Google authorization, reviewed selection works with or without configured
manual feeds, provided the local review data can be checked. Without manual
feeds, Lumina cannot check references in an older feed store and asks for an
explicit acknowledgment before recording the selection. A reattached store
could contain a reference to a selected photo. A preview or matching ID does not
prove that an older photo belongs to the current Google account.

Quick import is a separate option requiring a configured manual-feed owner. It
applies the pool retention policy and may clean files for previously indexed
rows no longer retained; existing history may instead require review. Files
already outside the observed cache index are preserved and may occupy disk until
deliberately managed. This does not reconstruct missing metadata. A detected
unreadable or unsafe cache index, invalid UTF-8/JSON, or a non-array top level
stops the default sync. Individual legacy rows are not fully validated, and
independent concurrent writers are not fenced.

Manual feeds are opt-in and require a private feed directory and shared writer
lock. To enable them on a fresh installation, create private state and feed
directories owned by the user running Lumina (the second command intentionally
fails if the chosen directory already exists):

```bash
mkdir -p "$HOME/.local/state"
mkdir -m 700 "$HOME/.local/state/lumina"
mkdir -m 700 "$HOME/.local/state/lumina/feeds"
```

Add these settings to `.env` (or update their existing values), replacing
`/home/YOUR-USER` with the actual absolute home directory. Do not use `~` or
`$HOME` in these values; the `.env` loader does not expand them.

```dotenv
LUMINA_MANUAL_FEEDS_DIR="/home/YOUR-USER/.local/state/lumina/feeds"
LUMINA_WRITER_LOCK_FILE="/home/YOUR-USER/.local/state/lumina/writer.lock"
```

Restart Lumina after saving configuration. All Lumina launchers and cooperating
backup writers must use the same lock path; the lock cannot stop older or direct
writers that ignore it. Keep the lock file and its private parent directory stable.
For an existing installation, preserve its data and configuration and reuse its
existing owner paths rather than creating a second store. If a configured manual
feed owner is unavailable, review stops before opening Google; check its paths
and permissions. Other unavailable local review data can also prevent review.

An installation that must always use its existing manual-feed owner can opt in
to a startup requirement. After verifying the project declarations and existing
private lock, set `LUMINA_REQUIRE_MANUAL_OWNER=1` in the **service's own
environment**, independently of the project `.env`; ensure other service
environment sources do not override it. The value must be exactly `1` when set.
Startup then requires both absolute owner paths in the project `.env`, matching
effective values, and the existing lock file; it refuses instead of recreating
a missing lock. An inherited flag supplied only to `launch.sh` or `npm run
server` cannot be passed to a delegated service and is refused: configure the
service itself instead. A flag kept only in the project environment file is not
independent of that file, and the launcher does not read it before delegation.
A start request for an already-running service does not repeat startup admission.
Without this opt-in, the supported unconfigured mode and existing launcher
behavior remain unchanged.

This requirement is not a general writer fence: direct processes without it,
writers that ignore the lock, or a valid but replaced lock inode remain outside
its guarantee. Do not delete or recreate a missing lock blindly; inspect the
existing owner and configuration. A managed service configured to restart on
failure may keep retrying until the underlying problem is corrected.

The project is evolving. Manual feeds are still under development, and
server-initiated Vision analysis is currently restricted. See the
[roadmap](ROADMAP.md) for what is released, in progress, or deferred.

## Built to be read

Lumina is also an experiment in building a useful application with clear,
functional boundaries. The goal is not abstraction for its own sake: prefer
small, composable transformations where they make behavior easier to understand
and test, and keep I/O at explicit edges.

- [`server/domain/`](server/domain/) contains commands, reducers, selectors,
  and projections.
- [`server/runtime/`](server/runtime/) and
  [`server/services/`](server/services/) connect that logic to the desktop,
  providers, scheduling and storage.
- [`server/routes.js`](server/routes.js) and
  [`server/sockets.js`](server/sockets.js) expose REST and live synchronization.
- [`client/src/`](client/src/) contains the React TV/remote views and their
  state and API boundaries.

Start with the [code spotlight](CODE_SPOTLIGHT.md),
[architecture views](docs/architecture/README.md), and
[coding conventions](CONVENTIONS.md) for examples and trade-offs. The
[engineering roadmap](FUNCTIONAL_REFACTOR_ROADMAP.md) describes work still
in progress; it is not a claim that the refactor is finished.

## Develop and test

```bash
npm test
npm run lint
git diff --check
```

The suite includes pure-domain checks, storage and API tests, and focused
browser fixtures. Read the output as well as the exit status: some known
cross-process writer tests are marked TODO. `npm run typecheck:domain` is a
diagnostic baseline and currently reports existing errors.

For Google authorization changes, `npm run check:google-auth` runs the existing
synthetic auth route suite and lint on its main files. It does not contact Google
or replace additional service or browser checks warranted by a change.

For the optional headless manual-feed choice journey, run
`npm run test:manual-choice` with Chromium installed (or set `CHROMIUM_PATH`).
It serves a synthetic component fixture and intercepts its API calls; it does
not exercise the live service or provider. On a shared display host, apply its
documented CPU cap to the test process and its browser children.

The opt-in Google authorization browser fixture requires Linux user and network
namespaces, iproute2, Chromium, and the pinned Node version. The fixture checks
that its network namespace differs from the supplied parent, that routes are
loopback-only and that no network sockets are listening. The following command
creates a fresh namespace; run it from the repository root on a systemd user host:

```sh
LUMINA_TEST_PARENT_NETNS="$(readlink /proc/self/ns/net)" systemd-run --user --scope --quiet -p CPUQuota=35% unshare --user --map-root-user --net sh -c 'ip link set lo up && LUMINA_TEST_AUTH_BROWSER=1 node --test --test-name-pattern="isolated browser can confirm" server/routes.auth.test.js'
```

The fixture uses synthetic credentials in the fresh isolated namespace. These
checks do not protect against a privileged hostile host. If namespaces are
unavailable, do not replace isolation with ordinary browser interception;
redirect chains can escape interception.

The Vite development server is not a secure remote-access path; its current
cross-origin development setup is incompatible with the server's loopback
boundary. For a working local preview, use the built-client path above. See
[development evidence](docs/DEVELOPMENT_EVIDENCE.md) and
[agent/developer guidance](AGENTS.md) for test and release details.

## Run as a user service

After building the client, the supplied installer creates and starts a systemd
user service using the pinned Node runtime:

```bash
./scripts/install-systemd-user-service.sh
systemctl --user status lumina
journalctl --user -u lumina -n 100 --no-pager
```

The installer targets the current user and desktop environment. Review the
[service template](systemd/lumina.service.template) and your display/session
settings first. Do not run a second launcher on top of an existing instance.

## Status and licence

Lumina is an actively evolving project. The [product roadmap](ROADMAP.md)
records current direction, known limitations and release history; Git history
retains earlier README revisions. This repository currently has no checked-in
`LICENSE` file, so do not assume reuse or redistribution terms.
