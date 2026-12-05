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
  rate supported local images right in the Gallery, exclude images, save
  favourites, adjust crops, manage feeds and schedules, and keep private notes.
  Gallery rating uses the existing local curation controls; provider-owned or
  mixed-source images remain read-only. Batch changes are separately guarded per
  image. An optional recovery report can retain a snapshot of image URLs and
  titles in the browser tab across reloads; same-origin scripts can read it.
  Clear it on shared devices. Restoring a report never applies changes: remaining
  items must be re-reviewed against current state before an explicit save. The
  report is not a durable image identity or a guarantee across tab closure.
  After checking a saved manual feed's references, an optional local-cache check
  reports nonempty, missing/empty and unavailable cached files. It does not
  download photos, validate image contents or establish provider connectivity.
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
instead. The launcher checks the Node version and refuses to start when the
default port 5000 is already occupied.

Edit `config.json` for non-secret local settings such as location and sensor
configuration. Put provider credentials in `.env`; both files are ignored by
Git. A fresh configuration can be explored without enabling every integration.

> **Already running Lumina?** Building to `client/dist` replaces the assets
> served by that installation. Build separately for testing and use a planned
> deployment rather than overwriting a live display.

An experimental manual-feed pilot is available only with explicit configuration; see the
[manual-feed pilot notes](docs/manual-feed-pilot.md) before using real data.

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
listener or rely on plain HTTP passwords.

After updating the server, reload an open browser tab to get the matching UI;
copy any unsaved drafts first.

## Make it your own

- **Image Feeds:** choose pools and sources, manage keywords and schedules, and
  use Gallery to browse saved collections. Provider access and image availability
  can change independently of saved metadata.
- **Google Photos:** configure your Google OAuth client and registered callback.
  `GOOGLE_REDIRECT_URI` must be the exact trusted callback ending in
  `/api/auth/google/callback`; HTTPS is required except for loopback
  development. Picker sessions and cached image availability have their own
  limits.
- **Weather and indoor readings:** set a location manually or use the optional
  IP-based lookup. Manual location avoids the lookup; weather requests still go
  to Open-Meteo. Configure an Ecowitt-compatible LAN gateway if you want indoor
  readings and optional local SQLite history.
- **Private notes:** photo comments are kept in local application data and are
  not included in the shared TV snapshot. They are not a substitute for
  operating-system access controls.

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
