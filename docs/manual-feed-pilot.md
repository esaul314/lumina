# Manual-feed pilot

This is an **experimental, opt-in** feature. It is not a sharing service or a
replacement for a verified backup. The pilot supports references to local and
Google Photos items known to Lumina, including mixed-source feeds. A reference
does not guarantee that image bytes or the provider will remain available.
Preview reflects current metadata and visibility filters, not future availability.


Preparing a local photo can save a reference before a feed is created. If that
save or its publication to the running app remains unconfirmed, it may already
have succeeded. Lumina pauses local
collection and private-note saves for the current process; preserve any drafts,
check storage, restart Lumina and review the selection again. Other manual-feed
and Google-cache operations are separate and may still change. The existing
same-request reconciliation can retry the exact assignment; the pause does not
replay it. A reference is not proof of photo identity or protection from an
independent writer.

For direct users of the experimental admin API, the old `POST` route
`/api/admin/manual-feeds/:id/members/replace-missing-local` is no longer
registered. Use `/api/admin/manual-feeds/:id/members/replace-missing` and update
request and response handling: the response capability is
`manual-feed-replace-v1` rather than `manual-feed-replace-local-v1`. Local
replacement still requires a valid `sourceExpected`; same-source Google
replacement uses a `google-cache` observation. If a replacement was not
confirmed, refresh the feed and review its references before trying again.

The Gallery can create and maintain saved feeds, preview eligibility, and
control their use for playback. A feed can contain at most 200 references;
there can be at most 200 saved feeds. Removing a feed removes its references,
not the underlying photos, ratings or comments. Current source restrictions
and unresolved or ambiguous references can prevent use for playback. A pending
Google source decision is shown only for a retained Google-cache observation,
not a local row in a similarly named pool. This does not establish that two
same-URL observations are the same photo or account.

## Local rating and favourite source checks

For ordinary local rating and favourite edits, Lumina refuses a recognized
matching Google source address observed in its bounded cache. If that cache is
absent, unreadable, ambiguous or over 8 MiB, local editing may still be allowed;
leave uncertain sources unchanged.

New reference preparation and broken-image recovery separately check retained
raw aliases and a projected Google base address when its query identity was
preserved. These checks retain query distinctions: a legacy projection that
drops or truncates a query is not itself a match, but another retained alias
can still match. An older adapter without that provenance can conservatively
block a distinct address. A recognized match blocks the local action, and an
unreadable or invalid-UTF-8 cache makes those checks unavailable, even if the
damaged field concerns another photo. Manual-feed creation and membership changes
that compare local and Google aliases also require valid UTF-8. If an earlier save
was unconfirmed, an unavailable cache does not establish whether it landed;
review before any explicit retry.
Existing-only lookup remains available without the cache and never assigns a
reference. These non-deduplicating admission observations have no 8 MiB limit.
They refuse repeated row identity keys (id, url, googleBaseUrl, baseUrl,
mediaFile) and repeated mediaFile.baseUrl; unrelated duplicate metadata remains
allowed. Unlike ordinary edits, they do not apply a whole-document duplicate-key
gate. None of these checks contacts Google, proves identity or coordinates
independent writers.

## Private notes

Private notes used alongside the pilot live in the existing collections file,
not in the manual-feed database. If that file has invalid UTF-8 or duplicate
private-note keys, note reads and saves refuse rather than choosing a value.
Preserve the file and resolve or restore the ambiguity before editing.
Admin note reads and saves for Google-keyed photos also require the existing
non-deduplicated cache observation to be available, the selected ID to be unique
and canonical, and the browser's proxy route to identify the same ID as the note
key. A root-relative local-looking exact URL that normalizes to a Google proxy
is refused rather than assumed to be a local note. The note-only raw-cache
check rejects files over 8 MiB, invalid UTF-8, duplicate object properties and
numeric spellings not preserved by JSON serialization. A problem anywhere in
that raw cache can therefore make Google-keyed notes unavailable, while
unrelated exact-URL local notes remain available. Preserve the original cache
and notes while reviewing the issue. These checks do not prove photo or account
identity, coordinate independent writers, or determine whether a previous
uncertain save completed. Comment saves refuse HTTP redirects to avoid forwarding
private text. The original endpoint may already have accepted a save before a
redirect, so review an unconfirmed result before retrying.

## Explicit photo links

With the manual-feed owner and cooperating writer lock configured, Gallery can
link one local observation to one retained Google-cache observation. Choose
both in their inspectors, check the local reference, review the current source
labels and explicitly confirm the pair. Preparing a missing local reference is
a separate explicit action and may persist an ID even if no link is saved.
During pair review, **Show selected previews** optionally loads images from the
selected addresses or local cache. The images can differ from what you saw before
and do not prove identity. Your browser contacts the local image source or a
derived thumbnail host, which can see your IP address, requested URL and
browser origin. Wallhaven or Unsplash addresses may use thumbnail variants. The
request omits cookies, HTTP authentication and referrers, refuses redirects and
requires a supported
cross-origin image no larger than 2 MiB; some sources will therefore be unavailable.
The Google preview is made only from a locally cached JPEG; it does not fetch a
replacement from Google if the cached image is unavailable. Closing Photo links
or leaving the review hides the previews; a request already sent may still reach
its source. Showing them does not save or change the link.

For an existing link, **Show saved links** and **Review saved pair** explicitly
read its current source records and send supported preview addresses to your
browser. **Show linked previews** is a separate action, subject to the same
local-source disclosure and cache-only Google limits above. A detected source
change, ambiguity or unavailability, or a changed link list, prevents that
review; refresh the list and check the source status. Refreshing the list or
checking any saved-link source status closes saved-pair previews and score
comparisons. Closing the review also hides its previews. These are point-in-time observations and can change
afterward; they do not prove that
image bytes or accounts match. Previewing does not change the link or metadata.

For an existing link, **Compare saved scores** separately reads the saved score
for each exact referenced record. It does not request preview addresses or images,
contact Google, or change either score. The Google value is from Lumina’s cache
and may be stale. “Unrated” means no score is saved; “Unknown” means the saved
value is not a valid score. These point-in-time values do not prove identity or
who set them. If the link or source changed or is unavailable, show the saved
links and check the source status again.

A link is your assertion, not proof that the photos or accounts are identical.
It does not copy, merge, delete or split notes or ratings, change existing shared
comment keys, protect media from cleanup, or guarantee provider access.

Links retain source references and a deterministic source-pair fingerprint in
the existing private collections file, not source URLs, notes or ratings. A
fingerprint is not proof of identity or anonymity. The Google observation uses
a strict, bounded cache read: an unavailable, ambiguous or over-8 MiB cache can
prevent review or require a saved link to be reviewed. Saved links show reference
IDs; check source status on demand to see current labels when available. Those
labels are not proof of photo identity. Unless the link shows “Sources observed
at the last check,” verify the exact source reference IDs before confirming
unlink, even if labels are available. If both sources are available and you
deliberately want a fresh assertion, inspect both photos again rather than
assuming they still match; review and unlink the old pair, then select the
sources again and review and save a new link. Unlink and save are separate
actions: once unlink is confirmed, the old link is gone. A refused
new save does not restore it. Neither action copies or removes notes or ratings.
Unavailable photo sources alone do not prevent unlinking, but the collection
writer must still be healthy.
If a save or unlink is unconfirmed, it may already have completed: check the
saved links and use an identical retry only deliberately. Lumina does not
automatically replay it.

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

For an installation that must always use this pilot, set
`LUMINA_REQUIRE_MANUAL_OWNER=1` in the service configuration, independently of
the project `.env`. For systemd, it can go in an existing user-unit drop-in:

```ini
[Service]
Environment=LUMINA_REQUIRE_MANUAL_OWNER=1
```

Establish the configured owner and its stable lock first. This expectation
requires both nonempty absolute owner paths in the project `.env`, rejects
conflicting inherited settings, and refuses a missing lock rather than creating
one, before loading the snapshot. An `EnvironmentFile=` assignment can override
`Environment=`, and `UnsetEnvironment=` can remove it. After the next managed
start, verify that the server process inherited `LUMINA_REQUIRE_MANUAL_OWNER=1`;
a manager configuration readback alone does not prove this. Reloading unit
configuration affects future starts, not a running process. If startup is
refused, inspect the owner and preserve the data and lock; do not recreate a
missing lock just to make startup succeed. This is not a fence for unconfigured
or uncooperative writers and cannot identify a valid but wrong lock.

Under the supported cooperating-writer lock, if the main database is observed
missing while a SQLite WAL, SHM or rollback journal remains, Lumina refuses to
create a replacement store. Preserve the whole directory and investigate or
restore from a coherent recovery point; do not remove sidecars merely to make
the feed list appear empty. This check is not atomic against programs ignoring
the lock. It does not prove a sidecar is valid or recoverable, or repair data.

For an already-initialized installation, `LUMINA_EXPECT_MANUAL_STORE=1` can
also be set in the service configuration after confirming the existing store.
With this expectation, an absent main database makes feed operations and
reference-dependent retention unavailable instead of treating the inventory as
empty or creating a replacement. Local playback remains available. Without the
option, ordinary first use still initializes a store when needed. The option
requires a configured manual directory and writer lock; unset is the default and
any explicit value other than `1` is invalid. Verify that the actual server
process inherited the option after its next managed start; unit configuration
alone does not prove this, and the application cannot infer an omitted option.

If the store is missing, preserve the directory and any sidecars and investigate
or restore a coherent recovery point; do not create a blank database to clear the
error. Before this process has cached an owner, a later explicit feed read can
observe a coherently restored store without restarting. A cached owner that
rejects a moved or replaced file does not silently rebind to a replacement;
inspect the files and use a managed restart if a replacement is needed. The option cannot distinguish a valid but wrong database on a
fresh open, prove its membership, or fence writers that ignore the advisory lock.

If a currently selected manual feed cannot be found in the configured store,
Lumina refuses reference-dependent retention and does not initialize a missing
store. An open owner also refuses operations if its main file or directory is
moved, replaced or loses required privacy. The check covers main-file identity
and privacy, not changes to owner read/write bits or later sidecar changes.
Review the store before changing selection: deselection removes only the
selected-ID signal, not missing membership or a cached identity mismatch. With
no cached owner, orphaned sidecars, selected manual feed or explicit store
expectation, an absent store remains indistinguishable from first use. These observations do not fence
programs that ignore the lock.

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
