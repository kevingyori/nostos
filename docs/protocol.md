# Nostos wire protocol

Status: implementation contract for phases 0 and 1 of `agent-plan.md`. All four
implementations (Swift app, Swift host, Node dev host, Rust CLI), the extension,
and the tests follow this document.

## Transports

Two transports carry the same JSON objects:

- **Unix socket** (`~/.nostos-switcher-swift.sock`): newline-delimited JSON.
  UTF-8, one object per LF-terminated line, CRLF accepted, blank lines
  skipped. Decode incrementally and parse only complete lines; a newline byte
  can never split a UTF-8 sequence. Cap both the incomplete buffer and a
  complete line at `maxLineBytes` (8MiB) and disconnect on overflow.
- **Native messaging** (Chrome extension to host): 4-byte little-endian length
  prefix plus a JSON payload. The same object schemas and caps apply after
  decoding.

Writes are serialized per connection and bounded:

- Queue at most 16MiB per connection. Disconnect a consumer that stays over
  it.
- Commands, `command-result`s, `hello-result`s, and errors have priority over
  snapshots, previews, and favicons.
- Replayable state coalesces: keep only the newest snapshot per source and the
  newest preview/favicon per `(sourceId, tabId)`. Never drop a command result.
- Write with nonblocking descriptors and wait for writability; a blocked write
  must never stall reads or other connections.

## Versions

All components speak version 1, the hello protocol in this document. The
version range in `hello` exists only so protocol evolution can negotiate later;
today every component sends `{ "min": 1, "max": 1 }`. There is no version 0
translation: components update together.

Hello exchanges negotiate the highest common version. A component announces
the range it supports (`protocol: { min, max }`); the app answers with
`hello-result.version`. Unknown fields are ignored and additions within a
version are optional. If the ranges do not overlap, the app replies with
`hello-result.ok = false`, `error.code = "protocol-version-mismatch"`, flushes,
and closes the connection.

## Handshake

Every connection starts with exactly one `hello` from the connecting side; the
app answers with exactly one `hello-result`. A connection that sends anything
else first is misconfigured: the app and the native hosts drop the message and
close the connection, and hosts exit with a clear message. There is no other
way to identify a peer.

### Consumer hello (CLI)

```json
{
  "type": "hello",
  "role": "cli",
  "protocol": { "min": 1, "max": 1 },
  "client": {
    "name": "nostos-cli",
    "version": "4.6.0",
    "instanceId": "01J..."
  },
  "receive": ["tabs-snapshot"]
}
```

`receive` lists the push streams the client wants: `tabs-snapshot`,
`tab-preview`, `tab-favicon`. Command results always go to the connection
that sent the command, whether or not `command-result` is listed.

### Producer hello (extension via host)

```json
{
  "type": "hello",
  "role": "producer",
  "protocol": { "min": 1, "max": 1 },
  "client": {
    "name": "nostos-native-host",
    "version": "4.6.0",
    "instanceId": "01J..."
  },
  "source": {
    "profileId": "5c3d...",
    "sourceId": "9f21...",
    "extensionVersion": "4.6.0"
  },
  "publish": ["tabs-snapshot", "tab-preview", "tab-favicon"],
  "commands": [
    "activate-tab",
    "close-tabs",
    "create-group",
    "add-to-group",
    "move-tabs",
    "ungroup-tabs",
    "update-group",
    "update-tabs"
  ]
}
```

`client` describes the process holding the socket (the native host), and
`source` describes the extension session. The extension speaks the same hello
to its host over native messaging, with `client.name = "nostos-extension"` and
`client.instanceId = sourceId`; the host relays `source` to the app and
answers the extension with its own `hello-result`, because the
extension-to-host link is negotiated independently of the app. Hosts
otherwise forward messages unchanged.

### hello-result

Success:

```json
{
  "type": "hello-result",
  "ok": true,
  "version": 1,
  "hubVersion": "4.6.0",
  "limits": { "maxLineBytes": 8388608, "maxInFlightCommands": 64 },
  "source": {
    "sourceId": "9f21...",
    "profileId": "5c3d...",
    "extensionVersion": "4.6.0",
    "revision": 42,
    "commands": ["activate-tab", "close-tabs", "move-tabs", "..."]
  }
}
```

The app includes `source` in a consumer's `hello-result` when a producer is
connected, so `nostos status` can report the connection's identity, versions,
and supported commands without a round trip to Chrome. The field is optional;
an older app omits it.

Failure (flushed before close):

```json
{
  "type": "hello-result",
  "ok": false,
  "error": {
    "code": "protocol-version-mismatch",
    "message": "Nostos supports protocol 1; the client offered 2-2.",
    "retryable": false
  }
}
```

After a successful hello the app sends `hello-result` first, then replays the
latest snapshot and subscribed images for every known source.

## Source identity

- `profileId`: stable random UUID stored by the extension in
  `chrome.storage.local` for that Chrome profile.
- `sourceId`: new UUID per Chrome native-port session (per
  `connectNativeHost`).
- `revision`: monotonically increasing integer per source; increments with
  every snapshot the extension sends.

Snapshots carry `sourceId`, `profileId`, and `revision`:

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

- Phase 1 additions are optional within version 1: a consumer must tolerate
  absent `groups`, `groupId`, `muted`, `audible`, and `discarded`.
- `groupId` is `null` for ungrouped tabs; Chrome's `-1` sentinel is never sent
  on the wire.
- `groups` lists every open group: `id`, `windowId`, `title`, `color`,
  `collapsed`.
- `tabs` arrives in most-recently-used order. Sidebar order (windows ascending
  by id, tabs by `index` within a window) is derived by consumers.

The app keeps the latest snapshot per source. A snapshot with a revision that
is not greater than the last one for that `sourceId` is dropped.

Every command carries the `sourceId` of the snapshot used to resolve its IDs:

```json
{ "type": "activate-tab", "requestId": "01J...", "sourceId": "9f21...", "tabId": 123, "windowId": 1 }
```

- Commands route to the source they name, never to the freshest source.
- If that source is gone before dispatch, the command fails with
  `source-disconnected`. If its connection drops after dispatch and before a
  result, the command fails with `outcome-unknown`. Never retry automatically.
- Tab, window, and group ids are session-scoped and are only interpreted
  within one source.

`requestId` is a client-generated ULID, unique among that connection's
in-flight requests. Each side allows at most `maxInFlightCommands` (64)
in-flight commands per producer and per consumer; a request that would exceed
the cap is rejected with `too-many-commands`.

## command-result

The single result shape for every command, sent only to the connection that
originated the command:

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

Failure:

```json
{
  "type": "command-result",
  "requestId": "01J...",
  "command": "activate-tab",
  "sourceId": "9f21...",
  "ok": false,
  "error": {
    "code": "tab-not-found",
    "message": "No tab with id 123.",
    "retryable": false
  }
}
```

`ok: true` means every requested postcondition was achieved. `result` may
still be present when `ok` is false (phase 2 per-item outcomes).

Error codes:

| Code | Meaning | Retryable |
| --- | --- | --- |
| `source-disconnected` | No producer owns `sourceId`; nothing was dispatched | yes |
| `outcome-unknown` | Dispatched, then the producer disconnected or timed out | no |
| `tab-not-found` | The tab id is unknown to the producer | no |
| `group-not-found` | The group id is unknown to the producer | no |
| `stale-window` | A window precondition no longer holds (moved or closed) | no |
| `precondition-failed` | The request is valid but unsafe or unsupported in v1 | no |
| `partial-failure` | Some per-item operations succeeded and some failed | no |
| `command-failed` | The producer reported a failure with no more specific code | no |
| `too-many-commands` | In-flight cap reached | yes |
| `invalid-message` | Malformed payload or unsupported command | no |
| `protocol-version-mismatch` | No common protocol version | no |

The CLI converts errors to `nostos: <message>` on stderr and a nonzero exit.

### Client actions

Each failure class has one documented action:

- `source-disconnected`, `too-many-commands`: retryable. Re-read the snapshot
  (it may now come from a new source) and retry.
- `outcome-unknown`: the mutation may or may not have run. Never retry
  automatically; re-read state (`nostos list`) and decide.
- `tab-not-found`, `group-not-found`, `stale-window`: the id is stale. Tab,
  window, and group ids are session-scoped. Re-read state and re-resolve
  before retrying.
- `precondition-failed`: the request is valid but unsafe in v1. Fix it:
  ungroup before pinning, move whole groups, keep one window per group
  command.
- `partial-failure`: read `result.tabs` (or `result.groups`) per item.
  Successful items are done; failed items may be retried individually.
- `invalid-message`, `command-failed`: not retryable as-is. Fix the payload or
  report the message.

Client-side failures that never reach Chrome print a JSON error document
(`{ "ok": false, "error": { "code", "message" } }`) on stdout with `--json`,
and a `nostos: <message>` line on stderr otherwise: `ambiguous-match` (narrow
the selector or pass an id), `tab-not-found` / `group-not-found` (refresh
state), `invalid-message` (fix the arguments), `app-not-running` (open the
app), and `source-disconnected` (open Chrome or reload the extension).

`commands` lists what the producer supports. The app routes a command only
when the source advertised it; otherwise the command fails with
`invalid-message` before dispatch.

## Commands

Every command is a top-level message with the shared envelope:

- `type`: the command name.
- `requestId`: a client-generated ULID, unique among the connection's in-flight
  requests.
- `sourceId`: the source of the snapshot the client resolved its tab ids
  against.

Command-specific fields follow. The CLI builds these commands; agents that
speak the socket directly send the same JSON.

| Command | Fields | Result |
| --- | --- | --- |
| `activate-tab` | `tabId`, `windowId?`, `focusWindow?` | `{ windowId, discarded?, timings }` |
| `close-tabs` | `tabIds` | `{ tabs: [per-tab] }` |
| `move-tabs` | `tabIds`, `destination: { windowId?, index? }` | `{ tabs: [per-tab with observed state] }` |
| `move-group` | `groupId`, `expectedWindowId`, `index` | `{ groupId, windowId, index, changed }` |
| `create-group` | `tabIds`, `title`, `color?`, `windowPolicy: "per-window"` | `{ groups: [per-window] }` |
| `add-to-group` | `groupId`, `expectedWindowId`, `tabIds` | `{ groupId, tabs: [per-tab] }` |
| `ungroup-tabs` | `tabIds` | `{ tabs: [per-tab with changed] }` |
| `update-group` | `groupId`, `expectedWindowId`, `changes: { title?, color?, collapsed? }` | `{}` |
| `update-tabs` | `tabIds`, `changes: { pinned?, muted? }` | `{ tabs: [per-tab with changed] }` |

`tabIds` is a non-empty array of unique tab ids. `groupId`s are numeric and
session-scoped; titles are never sent as identity.

`activate-tab` accepts an optional `windowId`, the window the client resolved
for `tabId` from its snapshot. When it is present, the producer focuses that
window and activates the tab without reading the tab first; the result then
omits `discarded` and `timings.get`. Without `windowId`, the producer resolves
the window through a tab lookup and reports `discarded`. A stale `windowId`
can focus an empty or wrong window before the activation fails, so clients
must send the id from a recent snapshot.

`focusWindow` defaults to true. A caller that must not disturb the user's
frontmost app sends `focusWindow: false`; the producer then activates the tab
in place without raising its window, and `timings.focus` is omitted. The
CLI's `switch` sends false unless `--focus` is passed, so scripts can change
which tab is active without Chrome stealing focus; the menu-bar switcher
keeps the default because selecting a tab there means going to it.

### Per-tab items

`close-tabs`, `move-tabs`, `add-to-group`, `ungroup-tabs`, and `update-tabs`
report one item per requested tab, in request order:

```json
{ "tabId": 12, "ok": true, "changed": true,
  "observed": { "windowId": 1, "index": 3, "groupId": null, "pinned": false } }
```

- `ok` is per item. `changed` is present where a no-op success is possible;
  muting an already-muted tab succeeds with `changed: false`.
- `observed` carries the re-queried final state for `move-tabs`: `windowId`,
  `index`, `groupId` (null when ungrouped), and `pinned`.
- Failed items carry an `error` with the same structured shape as top-level
  errors. `{ "tabId": 12, "ok": false, "error": { ... } }`.

The top-level `ok` is true only when every item succeeded. When only some did,
the result is still present and the top-level error is
`partial-failure`; when every item failed, the first item's error is used.

### create-group items

`create-group` creates one same-titled group per window that has selected tabs
and never moves tabs between windows. Items are keyed by window:

```json
{ "groups": [
  { "windowId": 1, "groupId": 4, "tabIds": [12, 13], "ok": true },
  { "windowId": 2, "tabIds": [21], "ok": false, "error": { ... } }
] }
```

### Semantics

- Bulk operations are not atomic. The extension prevalidates, executes
  serially, re-checks every target, and reports per-item outcomes. It never
  rolls back and never claims atomicity.
- `close-tabs` treats a missing tab as `tab-not-found`; closing is not
  idempotent.
- `move-tabs` rejects: a grouped tab crossing windows, moving a subset of a
  group, an ungrouped tab targeting another group's interior, and batches
  mixing pinned and unpinned tabs. Pinned state is preserved and reported.
- `move-group` moves a whole group within its window. `index` is a tab-strip
  position (`-1` appends), `expectedWindowId` is a stale-state precondition,
  and `changed` reports whether the position actually moved.
- `create-group` and `add-to-group` reject pinned tabs; `update-tabs` rejects
  pinning a grouped tab.
- `add-to-group` requires every tab in `expectedWindowId`, which is a
  stale-state precondition, not identity. `update-group` checks
  `expectedWindowId` the same way.
- `update-tabs` applies only the requested properties and reports `changed`.
- `create-group` accepts `color` from Chrome's palette: `grey`, `blue`, `red`,
  `yellow`, `green`, `pink`, `purple`, `cyan`, `orange`.
- A prevalidation rejection is `precondition-failed`, not `invalid-message`;
  malformed payloads are `invalid-message`.

## Mutation ordering

The extension executes mutations FIFO in arrival order and answers each with
its own `command-result` after the Chrome promise settles; results correlate
by `requestId` and never by arrival order. The host and app forward commands
in order and preserve `requestId`s. Phase 2 bulk commands re-query every
target and report per-item outcomes.
