# Nostos

Nostos brings Command+Tab style switching to Google Chrome on macOS. Hold
Control, press Tab, and pick from your most recently used tabs with previews,
titles, and favicons.

It works on every tab, including `chrome://` pages and the Chrome Web Store,
because it never injects code into web pages.

## How it works

```
             quick Control+Tab
Current tab ───────────────────→ previous tab
     │
     │ hold Control after Tab
     ▼
┌─────────────────────────────────────┐
│          Tab switcher mode          │
│                                     │
│   Gmail   GitHub   Docs   ChatGPT   │
│             ▲                       │
│          selected                   │
│                                     │
│ Keyboard                            │
│   Tab / →       next tab            │
│   ⇧Tab / ←      previous tab        │
│                                     │
│ Pointer                             │
│   move cursor    highlight tab      │
│   click a card   activate that tab  │
└─────────────────────────────────────┘
     │                    │
     │ release Control    │ click a card
     ▼                    ▼
Selected tab           Clicked tab
```

Nostos is two parts that ship in one download: a menu-bar app that owns the
keyboard and draws the switcher, and a Chrome extension that tracks tab order
and activates the tab you choose.

## Install

1. Download the latest `Nostos.app` from [Releases](../../releases), unzip it,
   and move it to your Applications folder.
2. Open Nostos. The app is ad-hoc signed rather than notarized, so macOS blocks
   the first launch. Open **System Settings > Privacy & Security**, find the
   notice about Nostos, and click **Open Anyway**. If macOS calls the app
   damaged instead, clear the download flag and reopen it:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Nostos.app
   ```

3. Grant **Accessibility** access when macOS asks. Nostos needs it to observe
   and suppress Chrome's own Control+Tab handling. The **Grant Accessibility
   Access...** menu item reopens the right System Settings page.
4. Choose **Install Chrome Extension...** from the Nostos menu-bar menu. Nostos
   installs its bundled extension and native messaging host, opens
   `chrome://extensions`, reveals the extension folder in Finder, and copies its
   path to the clipboard.
5. In Chrome, turn on **Developer mode**, click **Load unpacked**, and choose
   the revealed folder. The extension asks for host access, which is what lets
   it capture previews of the visible tab.

The menu-bar menu shows **Chrome connected** once the extension is running, and
from then on Chrome starts Nostos whenever it needs the switcher.

## Updating

1. Quit Nostos, replace `Nostos.app` with the new download, and open it. Because
   each build is ad-hoc signed, macOS may ask for Accessibility access again.
2. Choose **Install Chrome Extension...** again to refresh the extension files,
   then press the reload button on the Nostos card on `chrome://extensions`.

The extension folder never moves, so you only have to load it unpacked once.
Updates that request new Chrome permissions make Chrome flag the extension for
review; the tab-group release adds `tabGroups`, so the reload in step 2 is
required before Nostos sees groups.

## Using the switcher

Nostos only captures keys while Chrome is frontmost.

| Keys | Action |
| --- | --- |
| Control+Tab, released quickly | Jump straight back to the previous tab |
| Control held after Tab | Show the switcher |
| Tab or Right, Control held | Select the next tab |
| Shift+Tab or Left, Control held | Select the previous tab |
| Release Control | Activate the selected tab |

The switcher appears about 0.2 seconds after you press Tab, or immediately if
you press Tab again before then, so quick flips never flash a popup. Moving the
pointer over a card selects it, and clicking a card activates it right away.
If Chrome is slow to answer a switch, the presses you make while it is busy
collapse into the newest selection: when Chrome catches up, the burst replays
once instead of once per press, so a slow tab cannot stack up a queue of stale
switches.

The popup is a non-activating panel, so Chrome stays frontmost throughout.
Cards sit centered in one row when they fit and are balanced across extra rows
when they overflow. Tab order, titles, screenshots, and favicons are frozen
while the popup is open, so only your selection moves during an interaction;
incoming updates are applied the next time you open it.

## Menu-bar menu

- The first line reports **Chrome connected** or **Waiting for Chrome**.
- **Install Chrome Extension...** reinstalls the bundled extension and host.
- **Install Command Line Tool...** links the bundled `nostos` CLI into
  `/usr/local/bin` or `~/.local/bin`.
- **Grant Accessibility Access...** opens the matching System Settings page.
- **Maximum Tabs** picks how many recent tabs appear: 5, 10, 15, or 20. New
  installs start at 5 and your choice is remembered.
- **Quit Nostos** also stops Chrome from relaunching it until you open Nostos
  yourself again.

## Previews and privacy

Each card shows the most recent screenshot taken while that tab was visible.
Chrome does not expose screenshots of inactive tabs without intrusive debugger
access, so tabs you have not visited since installing show a blank surface
until their first activation.

Previews are kept in memory only, limited to the 20 most recent tabs, and are
never written to disk. Capture happens in two phases: an early frame once a tab
has stayed active for 200 ms, so briefly visited tabs still get a card, and a
settle frame at 750 ms that replaces the first if the page was still loading.
Rapid Control+Tab runs stay on the lightweight switching path because each
switch replaces the pending capture. A tab whose settled preview is less than
30 seconds old is not captured again, so revisiting a recent tab never pays the
capture cost.

## Troubleshooting

- **Waiting for Chrome**: Chrome has not started the extension. Open Chrome and
  confirm the extension is enabled on `chrome://extensions`.
- **Chrome paused the extension after an update**: Chrome holds extensions that
  ask for new permissions. Approve it on `chrome://extensions`.
- **Control+Tab still uses Chrome's own tab order**: Accessibility access is
  missing or stale. Remove **Nostos** under **System Settings > Privacy &
  Security > Accessibility**, add it again, then reopen Nostos.
- **Nothing happens after moving or updating the app**: open Nostos once from
  its new location so it re-registers its native messaging host.
- **A Karabiner rule swallows the shortcut**: remove any Chrome-specific
  tab-switching complex modification left over from older extensions.
  Device-specific Command and Option swaps can stay.

## Development

Requirements beyond macOS and Chrome: Bun 1.4 or newer, Swift 5.10 or newer
from the Xcode Command Line Tools, and Go 1.27.1 or newer for the CLI.

```sh
bun install           # tooling for the native host and tests
bun run build:cli     # writes cli-go/bin/nostos
bun run build:swift   # writes dist/Nostos.app
bun run install:app   # builds and copies Nostos.app to /Applications
bun run swift         # launches dist/Nostos.app, building it first if missing
bun run test          # JavaScript, Go, and Swift test suites
```

The earlier Rust CLI remains under `cli/` for comparison; build and test it
with `bun run build:cli:rust` and `bun run test:cli:rust`. `bench/` compares
the two end to end.

`bun run swift` launches the existing bundle instead of rebuilding, so macOS
keeps its Accessibility grant. Local builds are ad-hoc signed, so after each
`bun run build:swift` you have to remove and re-add **Nostos** under
**System Settings > Privacy & Security > Accessibility**. Set
`NOSTOS_CODESIGN_IDENTITY` while building if you have a signing identity and
want a stable one.

To run the extension straight from this repository, load the repository folder
with **Load unpacked**, then register the development host:

```sh
bun run install-host
```

The installer finds the extension ID for this repository in Chrome's profiles.
If Chrome has not recorded it yet, pass the ID shown on `chrome://extensions`:

```sh
bun run install-host -- <extension-id>
```

Reload the extension once after registering a development host.

### Extension versions

`manifest.json` carries the extension version. Bump it for every extension
change (`4.6` to `4.6.1`, and so on) so `nostos status` and the `hello`
handshake report which build Chrome actually loaded; a reload that did not take
otherwise looks identical to one that did.

### Switch timing log

Every Control+Tab activation that reaches Chrome appends one JSON line to
`~/Library/Logs/Nostos/switcher.log`. A burst of presses collapses behind a
slow switch into one replay, so only the switches that ran are logged. Each
entry has the app round trip
(`totalMs`), the extension's Chrome API phases
(`extensionPhases.get`/`focus`/`activate`), and whether the target tab
needed restoring (`discarded`). The file rotates to `switcher.log.1` at
1MiB. CLI commands are not logged.

```sh
# The slow switches, worst first.
jq -s 'sort_by(-.totalMs) | .[:10]' ~/Library/Logs/Nostos/switcher.log
# Only the spikes.
jq -c 'select(.totalMs > 250)' ~/Library/Logs/Nostos/switcher.log
```

### CLI

Nostos ships a `nostos` command line client, the Go module under `cli-go/`. It
talks to the running Nostos app, which serves snapshots from memory and relays
tab actions through its native host. In development, run the app
(`bun run swift`) with the development host installed, then:

```sh
bun run cli -- list
bun run cli -- switch 2
```

`list` prints open tabs grouped by window in sidebar order (pinned first,
groups contiguous, as in Chrome's tab strip), one per line, with `*` on the
active tab and a number that the tab commands accept. Columns show the
number, title, host, and tab state with group membership, for example
`2  Docs  docs.google.com   pinned [Work, blue, collapsed=false]`. `list --mru` switches to most-recently-used order; `switch --mru`
interprets its list numbers the same way. `switch` activates the tab without
raising Chrome, so scripts can change the active tab without interrupting
what you are doing; pass `--focus` to bring Chrome forward. `list --json`
prints the full
snapshot for scripts: a flat `tabs` array with every field, plus the `groups`
those tabs reference, using the shape documented under [Message
interface](#message-interface). Tab ids in that output are the unambiguous
selectors.

Tab commands take one or more selectors — a list number, a tab id, or a
case-insensitive substring of the title or URL. An ambiguous match prints the
candidates and exits nonzero; repeated selectors for one tab collapse into
one.

```sh
nostos close 3 5              # close tabs 3 and 5 in list order
nostos move 2 --window 1 --index 0
nostos move-group Work --index 0
nostos group "Work" 1 2 3 --color blue
nostos group --add Work 7     # add tab 7 to the group named Work
nostos update-group Work --title "Deep Work" --collapsed
nostos ungroup 2
nostos pin 4 ; nostos unpin 4
nostos mute 6 ; nostos unmute 6
nostos groups                 # list groups, colors, sizes, and windows
```

Groups are identified by a numeric id or, for `group --add`,
`update-group`, and `move-group`, by a case-insensitive title match. A title
that matches more than one group prints the candidate ids. `group` creates
one group per window when the selected tabs span windows and never moves
tabs between windows; `move-group` repositions a whole group in the strip;
`move` refuses to pull tabs out of a group, move a group across windows, or
mix pinned and unpinned tabs. `pin` refuses a grouped tab until it is
ungrouped. Every tab command and `groups` supports `--json`: commands print
the full `command-result` so scripts can read per-tab outcomes, and `groups`
prints the group array with member tab ids.

Bulk commands are not atomic: Chrome applies them one tab at a time, and each
item reports its own success, failure, and re-queried state. A partial failure
prints the successful summary on stdout, per-tab failures on stderr, and exits
nonzero.

Commands are one-shot: each connects to the app, reads its latest snapshot, and
exits. Commands wait three seconds before reporting that Nostos or Chrome is
not running; set `NOSTOS_TIMEOUT_MS` to change that. The app's menu has
**Install Command Line Tool...**, which links the bundled binary into
`/usr/local/bin` (or `~/.local/bin` when `/usr/local/bin` is not writable).

### For agents

`nostos` is built for scripted tab management: one-shot commands, stable
output, and a code for every failure. The full wire reference is in
[docs/protocol.md](docs/protocol.md).

Selectors — a list number, a tab id, or a case-insensitive title/URL
substring — are resolved client-side against the latest snapshot. A bare
number is a list number whenever it is a valid position, so pass ids read
from `nostos list --json` with `--id`; that flag is on every tab command.
The JSON also carries each tab's `position` if you want to work in list
numbers. An ambiguous text match is an error, not a guess.

Machine-readable output:

- `nostos list --json` prints the snapshot described under [Message
  interface](#message-interface): a flat `tabs` array with every field, plus
  the `groups` those tabs reference. `groupId` is `null` for ungrouped tabs.
  Each tab carries a `position` field, its 1-based number in the default
  `list` output and the number selectors accept; array order stays as
  received (most recently used).
- `nostos groups --json` prints
  `[{ "id", "windowId", "title", "color", "collapsed", "tabIds" }]`, ordered
  by window then id.
- `nostos close --json` and every other tab command print the full
  `command-result`: `requestId`, `command`, `sourceId`, `ok`, and `result`
  and/or `error`. `result.tabs` carries per-tab outcomes in request order.
- `nostos status [--json]` reports the CLI and protocol versions and the app
  and Chrome connection state: hub version, and when connected the
  `sourceId`, `profileId`, extension version, revision, and supported
  commands. `nostos --version` prints just the CLI and protocol versions.
  Run `status` first when a command fails with `invalid-message`,
  `source-disconnected`, or `app-not-running`.

Exit codes: `0` when everything requested succeeded, `1` for any failure,
including a partial one. In text mode a partial failure prints the successful
summary on stdout and per-tab failures on stderr. With `--json`, stdout is
always one JSON document: the full `command-result` for a command that ran,
or `{ "ok": false, "error": { "code", "message" } }` for a failure that never
reached Chrome (bad arguments, an ambiguous selector, or an unreachable app
or source). The process exit code is the reliable success signal.

What to do after an error:

| Error | Action |
| --- | --- |
| `source-disconnected`, `too-many-commands` | Retryable. Re-read the snapshot and retry. |
| `outcome-unknown` | The mutation may or may not have run. Never retry blindly; re-read `nostos list` and decide. |
| `tab-not-found`, `group-not-found`, `stale-window` | Ids are session-scoped and stale. Re-read `nostos list` / `nostos groups` and re-resolve. |
| `ambiguous-match` | The selector matched several tabs or groups. Use an id or narrow the text. |
| `precondition-failed` | Fix the request: ungroup before pinning, move whole groups, keep one window per group command. |
| `partial-failure` | Read `result.tabs`: finished items are done; retry failed items individually. |
| `invalid-message` | Bad arguments or payload; fix the request. |
| `app-not-running` | Open the Nostos app. |
| `command-failed` | Not retryable as-is; inspect the message. |

Failures that never reach Chrome use the same `nostos: <message>` stderr
prefix and exit `1`: an ambiguous selector (narrow it or pass an id), an
unknown list number (refresh `list`), "Nostos is not running" (open the app),
and "Chrome is not connected" (open Chrome or reload the extension).

#### Bulk reorganization recipe

Groups appear in the strip where their leftmost tab is, and `move` refuses
to insert an ungrouped tab into a group's interior, so the deterministic way
to build an ordered strip is right to left: append each group's tabs, group
them there, and leave loose tabs for last. Movement is not atomic; each item
reports its own outcome.

```sh
# Collect ids once, then pass them with --id; positions shift as you move.
ids=$(nostos list --json \
  | jq -r '.tabs[] | select(.url | test("youtube\\.com")) | .id')

nostos move --id --index -1 $ids          # append the batch at the right edge
nostos group "YouTube" --id $ids --color red
```

- `move ... --index -1` appends to the end of the window; `move` also rejects
  batches that mix pinned and unpinned tabs.
- `move-group <name|id> --index N` reorders an existing group directly; the
  index is a tab-strip position and `-1` appends.
- `create-group` and `add-to-group` reject pinned tabs; unpin first.
- `groups --json` returns each group's member `tabIds`, so one call verifies
  membership; `list --json` gives each tab's `position` and `groupId`.
- After a successful mutation the CLI waits for a refreshed snapshot before
  exiting, so the next command sees the change. Never auto-retry an
  `outcome-unknown`; re-read `list` and decide.

### Architecture

Three processes run independently:

1. The Chrome extension publishes complete most-recently-used snapshots and
   activates tabs.
2. A native messaging host bridges Chrome to the menu-bar app over
   `~/.nostos-switcher-swift.sock`. The shipped app uses a bundled Swift host;
   the repository also has a TypeScript one for development.
3. The menu-bar app serves snapshots from memory. The CLI connects to the app,
   receives the latest snapshot, and sends tab actions back through it.

The app forwards CLI tab actions to its native host and relays results back, so
the CLI never talks to a native host directly.

### Message interface

The full contract lives in [docs/protocol.md](docs/protocol.md). Connections
negotiate protocol version 1 with a `hello`/`hello-result` exchange; a
connection that does not start with a hello is rejected.

Chrome sends complete snapshots, ordered most recently used first, tagged with
the identity of the Chrome profile session that produced them:

```json
{
  "type": "tabs-snapshot",
  "sourceId": "9f21...",
  "profileId": "5c3d...",
  "revision": 7,
  "generatedAt": 0,
  "activeTabId": 123,
  "groups": [
    {
      "id": 4,
      "windowId": 1,
      "title": "Work",
      "color": "blue",
      "collapsed": false
    }
  ],
  "tabs": [
    {
      "id": 123,
      "windowId": 1,
      "index": 0,
      "active": true,
      "pinned": false,
      "groupId": 4,
      "muted": false,
      "audible": false,
      "discarded": false,
      "title": "Example",
      "url": "https://example.com",
      "favIconUrl": "https://example.com/favicon.ico",
      "lastAccessed": 0,
      "previewCapturedAt": 0
    }
  ]
}
```

`profileId` is stable for a Chrome profile, `sourceId` is new for every
native-port session, and `revision` increases with every snapshot.
`previewCapturedAt` is present only for tabs that already have a screenshot.
`groupId` is `null` for ungrouped tabs; Chrome's `-1` is never sent. `groups`
carries every open group, and `muted`, `audible`, and `discarded` are optional
per-tab state. Snapshots arrive in most-recently-used order; sidebar order is
derived from `windowId` and `index`.

Screenshot data is sent separately, and only when a preview changes:

```json
{
  "type": "tab-preview",
  "tabId": 123,
  "capturedAt": 0,
  "dataUrl": "data:image/jpeg;base64,..."
}
```

Favicons are loaded through Chrome's favicon resource and sent once as decoded
local image data:

```json
{
  "type": "tab-favicon",
  "tabId": 123,
  "pageUrl": "https://example.com",
  "dataUrl": "data:image/png;base64,..."
}
```

A CLI connection starts with:

```json
{
  "type": "hello",
  "role": "cli",
  "protocol": { "min": 1, "max": 1 },
  "client": { "name": "nostos-cli", "version": "4.6.0", "instanceId": "01J..." },
  "receive": ["tabs-snapshot"]
}
```

The app answers with `hello-result`, replays its latest snapshot, and sends
commands to the profile source that produced it. Every command names that
`sourceId`, and its result goes only to the connection that asked:

```json
{
  "type": "command-result",
  "requestId": "01J...",
  "command": "activate-tab",
  "sourceId": "9f21...",
  "ok": true,
  "result": {}
}
```

Bulk commands answer with per-tab items; `ok` is true only when every item
succeeded, and a partial failure still carries the result:

```json
{
  "type": "command-result",
  "requestId": "01J...",
  "command": "close-tabs",
  "sourceId": "9f21...",
  "ok": false,
  "result": {
    "tabs": [
      { "tabId": 12, "ok": true },
      {
        "tabId": 13,
        "ok": false,
        "error": {
          "code": "tab-not-found",
          "message": "No tab with id 13.",
          "retryable": false
        }
      }
    ]
  },
  "error": {
    "code": "partial-failure",
    "message": "1 of 2 tabs failed.",
    "retryable": false
  }
}
```

The full command and result reference lives in
[docs/protocol.md](docs/protocol.md).

`nostos list --json` prints the snapshot with its identity fields as received.

## License

[MIT](LICENSE). Nostos began as a fork of
[CLUT](https://github.com/harshayburadkar/clut-chrome-extension) ❤️.
