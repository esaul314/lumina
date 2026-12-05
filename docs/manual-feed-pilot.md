# Manual-feed pilot

This is an **experimental, opt-in** feature. It is not a sharing service or a
replacement for a verified backup. The current pilot supports references to
Google Photos items known to Lumina; a reference does not guarantee that image
bytes or the provider will remain available. Preview reflects current metadata
and visibility filters, not future availability.

The Gallery can create and maintain saved feeds, preview eligibility, and
control their use for playback. A feed can contain at most 200 references;
there can be at most 200 saved feeds. Removing a feed removes its references,
not the underlying photos, ratings or comments. Current source restrictions
and unresolved or ambiguous references can prevent use for playback.

## Opt-in and ownership

The pilot is disabled when `LUMINA_MANUAL_FEEDS_DIR` is unset. Enabling it
requires **both** of these settings for every cooperating Lumina launch path:

- `LUMINA_MANUAL_FEEDS_DIR`: absolute path to an existing directory owned by
  the service user with mode `0700`; the store uses
  `manual-feeds.sqlite3` and its SQLite sidecars there.
- `LUMINA_WRITER_LOCK_FILE`: the same absolute lock-file path for each
  cooperating writer and backup. Its existing parent must be owned by the
  service user and not writable by other users. The lock file must be a private,
  singly linked regular file owned by that user.

The writer lock requires Linux and `/usr/bin/flock`. The application obtains
it before loading its state and holds it until the process exits, even if the
application is stopped within that process. Do not remove or replace the lock
file while it may be held.

**The lock is advisory.** Older versions, direct launches without the settings,
and unrelated programs can ignore it. A configured pilot refuses to start
without a lock, but an unconfigured older or direct writer is not fenced.
Configure each supported launcher explicitly and ensure other writers cannot
run; do not rely on a missing or unreadable environment file to enforce
ownership.

Before using real data, establish and test a stopped-writer backup and
separate restore that covers the feed database and SQLite sidecars, the source
metadata, cached media and the rest of the installation data. A database copy
alone is not a coherent photo backup. Preserve current data when recovering;
do not overwrite newer edits with an old snapshot. Full production
backup/restore and physical-client qualification of this pilot remain open.
