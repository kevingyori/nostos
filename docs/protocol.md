# Nostos wire protocol

Status: implementation contract for phase 0 of `agent-plan.md`. All four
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

- **Version 1** is the hello protocol in this document.
- **Version 0** is the legacy unversioned message set (`cli-hello`,
  `tabs-snapshot` without identity, `activate-tab` without `requestId`,
  broadcast `activation-result`). It exists only for the transition where an
  installed CLI, host, or extension lags the app. New components implement
  version 1 and fall back to version 0 semantics when the peer negotiates 0 or
  never sends a hello.

Hello exchanges negotiate the highest common version. A component announces
the range it supports (`protocol: { min, max }`); the app answers with
`hello-result.version`. Unknown fields are ignored and additions within a
version are optional. If the ranges do not overlap, the app replies with
`hello-result.ok = false`, `error.code = "protocol-version-mismatch"`, flushes,
and closes the connection.

## Handshake

Every versioned connection starts with exactly one `hello` from the
connecting side; the app answers with exactly one `hello-result`. The first
message also identifies the peer when no hello is sent:

| First message | Interpretation |
| --- | --- |
| `hello` | version 1+ peer; negotiate |
| `cli-hello` | version 0 consumer |
| `tabs-snapshot`, `tab-preview`, `tab-favicon` | version 0 producer |
| `activate-tab`, `activation-result` | version 0 consumer |

A version 0 producer gets a source identity assigned by the app (random
`sourceId`, no `profileId`, app-managed `revision`). Messages it sends may
omit identity fields; the app stamps them.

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
that sent the command, whether or not `command-result` is listed. Version 0
consumers implicitly receive `tabs-snapshot` only.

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
  "commands": ["activate-tab"]
}
```

`client` describes the process holding the socket (the native host), and
`source` describes the extension session. The extension speaks the same hello
to its host over native messaging, with `client.name = "nostos-extension"` and
`client.instanceId = sourceId`; the host relays `source` to the app and
answers the extension with its own `hello-result`, because the
extension-to-host link is negotiated independently of the app. Hosts
otherwise forward messages unchanged; the app translates legacy shapes. A
version 0 extension never sends a hello; the host synthesizes
`protocol: { min: 0, max: 0 }` and a random `sourceId`.

### hello-result

Success:

```json
{
  "type": "hello-result",
  "ok": true,
  "version": 1,
  "hubVersion": "4.6.0",
  "limits": { "maxLineBytes": 8388608, "maxInFlightCommands": 64 }
}
```

Failure (flushed before close):

```json
{
  "type": "hello-result",
  "ok": false,
  "error": {
    "code": "protocol-version-mismatch",
    "message": "Nostos supports protocol 0-1; the client offered 2-2.",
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
  "tabs": [ ... ]
}
```

The app keeps the latest snapshot per source. A snapshot with a revision that
is not greater than the last one for that `sourceId` is dropped.

Every command carries the `sourceId` of the snapshot used to resolve its IDs:

```json
{ "type": "activate-tab", "requestId": "01J...", "sourceId": "9f21...", "tabId": 123 }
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

Error codes used in phase 0:

| Code | Meaning | Retryable |
| --- | --- | --- |
| `source-disconnected` | No producer owns `sourceId`; nothing was dispatched | yes |
| `outcome-unknown` | Dispatched, then the producer disconnected or timed out | no |
| `tab-not-found` | The tab id is unknown to the producer | no |
| `command-failed` | The producer reported a failure with no more specific code | no |
| `too-many-commands` | In-flight cap reached | yes |
| `invalid-message` | Malformed command payload | no |
| `protocol-version-mismatch` | No common protocol version | no |

The CLI converts errors to `nostos: <message>` on stderr and a nonzero exit.

## Version 0 translation

Translation lives in the app so hosts stay simple:

- Version 0 consumer `activate-tab {tabId}`: the app resolves it against the
  current source, generates a `requestId`, dispatches version 1 to a versioned
  producer or legacy `activate-tab` to a version 0 producer, then replies
  `activation-result {tabId, ok, error?}` to that connection only.
- Version 0 producer `activation-result {tabId, ok, error?}`: the app matches
  it to pending dispatch(es) by tab id and answers each origin in its own
  protocol shape.
- Version 1 consumer talking to a version 0 producer: the app dispatches
  legacy `activate-tab` (no `requestId`) and maps the `activation-result`
  back to `command-result`.
- Version 0 consumer talking to a version 1 producer: the app dispatches
  version 1 and maps the `command-result` back to `activation-result`.

## Commands

Phase 0 defines one command; phase 2 adds the rest with the same envelope.

| Command | Payload | Result |
| --- | --- | --- |
| `activate-tab` | `tabId` | `{}` |

## Mutation ordering

The extension executes mutations FIFO in arrival order and answers each with
its own `command-result` after the Chrome promise settles; results correlate
by `requestId` and never by arrival order. The host and app forward commands
in order and preserve `requestId`s. Phase 2 bulk commands re-query every
target and report per-item outcomes.
