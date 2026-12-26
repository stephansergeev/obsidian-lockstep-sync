# Syncing the configuration folder (.obsidian): state of the feature

This note records how config sync works today and which choices are temporary, so
that they can be revisited. Parts of it will stop being true; prune it when they do.

## What it is

The configuration folder (`app.vault.configDir`, `.obsidian` by default) holds
settings, themes, snippets, hotkeys and plugins. Obsidian keeps it out of the vault's
file list and raises no events for it, so the ordinary sync never saw it.

Config sync sends it to a **separate server vault**, with its own device token, as a
second instance of the ordinary sync engine (`src/config-sync.ts`). Each device opts
in on its own, after a preview.

## Why a second vault and a second token

No server changes. The PR this comes from may not be merged upstream, and a feature
that needs nothing from the server works against any server already deployed. Keeping
the folder in its own vault also means devices that have not opted in, and older
plugin versions, never see a single config file.

A later version could replace the second vault with a server-side "space" inside one
vault, chosen by a header. That needs server changes.

## Setting it up

1. On the server: `sync-server token add --vault <name>-config --name <device>`, one
   token per device, for the same vault name on every device.
2. In Lockstep's settings, under *Configuration sync* (the last section): pick the token in *Config
   vault token*, then *Preview*.
3. The preview lists what the first run would do: download, upload, already the same,
   different on both sides, too large. If anything differs, there is one choice for
   all of it: *Use the server's versions* or *Use this device's versions*. Turning it
   on happens only from the preview.

The setup refuses a token that opens the notes vault (compared by the vault name
`/v1/stats` reports), and a vault holding anything outside the configuration folder.

## What is stored where

- The config token: Obsidian's secret storage. Its ID, `configTokenSecretId`, is in
  `data.json` next to `tokenSecretId`.
- Whether this device syncs the folder: local storage, `lockstep-sync-config-enabled`.
  Never in `data.json`, because `data.json` itself syncs once this is on.
- The config index, the scan state and the cursor: `plugins/<id>/config-index/`.
- Versions replaced on the first run: `plugins/<id>/config-backups/<time>/<path>`.

## How a run works

Before each run, every file in the folder is compared with the size and modification
time recorded by the previous scan. Changed files and indexed files that are gone are
marked for the engine; new files are picked up by the engine as unknown files. A run
follows a notes pass at most once a minute (every pass when the sync is manual). A
change made in Obsidian's settings reaches the server within a minute or so, not
instantly.

## Deletions wait for approval

Nothing tells config sync that a file was deleted; a file missing at scan time is
only inferred to be. An iCloud eviction, another sync tool or a folder moved aside
would look the same as a real deletion, and would otherwise delete the files on
every device. So files gone from this device are held back: the server and the
other devices are not told, and a notice that stays on screen lists them with two
answers, *Delete everywhere* or *Bring back here* (from the server's copy). Dismissed,
it comes back with the next run while the files are still missing.

Edits still beat deletions: if another device changes a held file, it comes back
here with the change. Deletions arriving from other devices are applied without
asking, because the device they came from already approved them.

## When config sync stops and waits for a person

Some states have no safe way forward, so nothing in the folder syncs, and a notice
stays on screen until it is dismissed (it comes back with the next run while the
problem remains):

- **A file over the size cap that is not excluded.** Every such file has to be on the
  exclusion list; otherwise one file would silently be out of step. The preview
  checks this too (files on this device and on the server) and offers no way to turn
  sync on until it is fixed.
- **The config index is gone while the device is opted in** (the plugin reinstalled,
  the folder reset). The device is opted out, and turning it back on goes through
  the preview again.

The first run is set up from the preview: identical files are recorded as in step,
files only on the server and files the server wins are written locally, and files this
device wins are marked to go up over the server's revision. Whichever version loses is
backed up first. Nothing is deleted on the first run. If the folder or the server
changed since the preview, nothing happens and the preview has to be looked at again.

Encryption uses the same passphrase as the notes, under the config vault's own key
record. For a new, empty config vault, the first device to preview makes that record
and sends it to the server (only after confirming the token opens a separate vault);
it holds no secret, and every later preview reads it. If two devices preview at once,
the server keeps the first record and the other device reads it.

## Never synced

`workspace.json`, `workspace-mobile.json`, this plugin's `index.json`,
`index.prev.json`, `sync-log.txt`, `config-index/` and `config-backups/`, anything
under a `.git` or `node_modules` folder, `.DS_Store`, and everything on the user's
exclusion list, which is shared with the notes.

## Known shortcomings and temporary choices

- **Size cap, hard-coded:** 10 MB (`CONFIG_MAX_FILE_BYTES` in `src/config-sync.ts`).
  Plugin caches can be hundreds of megabytes and are rewritten constantly, and an
  upload reads a whole file into memory. Files over it must be excluded by hand (see
  above). Should become a setting.
- **Plugins sync, code included:** installed plugins, their `main.js`, and which ones
  are enabled. That is the point, but a broken plugin update reaches every opted-in
  device, and a desktop-only plugin enabled on the desktop is enabled on phones too.
- **The configuration folder must have the same name on every device.** Obsidian
  lets a device use another folder (for example `.obsidian-mobile`). The server
  stores full paths, so such a device's preview finds files outside its folder and
  refuses to set up. Mapping names would need the paths translated on the wire.
- **The notes and config vaults must agree on encryption.** Both use the one
  passphrase field. Adding a passphrase after the config vault filled up unencrypted
  (or removing it, or changing it) stops config sync; the notes side re-encrypts its
  vault, the config side does not. The way out today is a new, empty config vault.
- **Retention is copied:** setting retention in Lockstep sets it on both vaults. A
  change made elsewhere (the server CLI) is not mirrored, and the config vault cannot
  have its own value.
- **A second token per device**, issued by the server operator.
- **Applying changes needs a reload:** Obsidian and plugins read their settings at
  startup. 3 seconds after the last run that downloaded anything, a notice appears and
  stays until it is dismissed or its *Reload now* button is pressed. The button runs
  Obsidian's "Reload app without saving", which skips writing Obsidian's in-memory
  settings on the way out (they would undo what arrived).
  Until then, Obsidian or a plugin saving its settings from memory can write over what
  arrived, and that version then syncs back. There are no per-plugin reload buttons and
  nothing reloads automatically.
- **Lockstep's own `data.json` syncs and is not reloaded in place,** so the same applies
  to it until Obsidian is reloaded.
- **Token IDs in a synced `data.json`** (accepted for now, to be fixed later): both
  `tokenSecretId` and `configTokenSecretId` are in `data.json`, so once it syncs, each
  device takes the others' IDs after its next reload. Usually they are the same
  default on every device. But secret storage is shared by every vault on a device,
  and when the default already holds another vault's token the plugin picks a new
  random ID. Then the ID that arrives may not exist (that sync stops) or may hold
  another vault's token, and notes or config would sync with the wrong server vault.
  Nothing checks for this yet. Using the same ID on every device avoids it.
- **Changing the config token turns config sync off** on that device, and it goes
  through the preview again. Changing the token stored behind the same ID is not
  noticed.
- **A failed run that needs a person leaves a notice on screen** until it is
  dismissed, and it comes back with the next such failure. Failures that look
  temporary (no network, the server down or busy: 408, 425, 429, 5xx) are only
  traced. Each run starts with a health request to tell the two apart. A server URL
  that is simply wrong also looks temporary, so it is never reported by config sync.
- **Conflicts after the first run** are never merged, not even text: a merge that
  applies cleanly can still leave broken JSON, or two versions of a plugin's code
  spliced together (the engine's `mergeText: false`). Both versions are kept, the
  other device's under the real name and this device's beside it, and the same notice
  as for notes asks which one stays. Config conflicts are not in the conflicts list (its
  links cannot open hidden files); instead, any still open are asked about again each
  time Obsidian starts.
- **Changes are found by size and modification time.** An edit that keeps both the
  size and the modification time identical is missed until the file changes again.
- **Not handled yet:** the undocumented `raw` vault event (it would make changes travel
  sooner), files that churn constantly, symlinked plugin folders, and re-encrypting
  the config vault when the passphrase changes.
