# Agentic tab management plan

Status: agreed. Phases 0-2 and 4 are implemented; see `protocol.md` for the
negotiated wire contract. Phase 3 (`nostos serve` and the MCP server) is
deferred: the one-shot CLI is fast enough for current use. All decisions are
settled; this file is the reference for the work.

## Goal

Agents can list, close, group, ungroup, move, pin, and mute tabs through
`nostos` with stable, machine-readable output and low latency.

## Non-goals (v1)

- Window management (creating, moving, or merging windows)
- Reading page content or screenshots for agents
- Tab history or undo
- An MCP server (phase 3 and later)

## Architecture

The menu-bar app owns the socket and brokers. Native messaging hosts are
producers; the CLI is a consumer.

```
   nostos (Rust CLI) ──────────────┐
                                   ├── Unix socket owned by the menu-bar
   native messaging hosts ─────────┘   app: state cache, sourceId and
   (one per Chrome profile,            requestId routing
    Chrome-launched)
        │
   Chrome extension service worker
        │
   chrome.tabs / chrome.tabGroups
```

- Producers send snapshots and images and receive commands. Consumers receive
  state and send commands. The app keeps the latest snapshot and image caches,
  replays them to new clients, and routes commands and results.
- The CLI depends on the app process, not on the switcher UI. The host
  auto-launches the app when Chrome needs it. If the user explicitly quits
  Nostos, auto-launch stays disabled until they reopen it, and CLI commands
  fail with a clear "Nostos is not running" error.
- **Multiple Chrome profiles** each have their own producer. Snapshots carry
  identity (`profileId`, `sourceId`, `revision`); commands route to the source
  they were resolved against, never to whichever source is freshest. If that
  source is gone the command fails with `source-disconnected`.
- **Why not host-as-hub**: Chrome terminates the native messaging process when
  the extension port closes (documented, and Chromium's
  `NativeMessageProcessHost` calls `EnsureProcessTerminated`). A
  Chrome-launched process cannot promise continuity to other clients, and
  multi-profile failover turns every in-flight command into outcome-unknown.
- **Future**: a launchd-managed broker could own the socket for
  app-independent access. Out of scope until there is a concrete need.
- **The extension is required**: tab groups exist only behind
  `chrome.tabGroups`. DevTools Protocol remote debugging cannot be enabled for
  the user's real profile on current Chrome and has no group-management
  surface; AppleScript drives tabs but not groups.

## Wire format: JSON lines

Newline-delimited JSON stays. Measured on a 200-tab snapshot (50KB):
`JSON.parse` is 53us, parse plus re-serialize 75us. A full preview replay (20
images, 3MB of base64) parses in 0.3ms. Round trips are 3-9ms and mutations are
dominated by Chrome and macOS, so serialization is not a cost worth a schema
pipeline. Protobuf would add codegen and toolchain in all three languages for
an opaque, local, trusted protocol.

Framing and backpressure are the part that matters:

- UTF-8 JSON objects terminated by LF; accept CRLF.
- Decode incrementally: accumulate bytes and parse only complete lines. The
  current `JsonLineDecoder` decodes each chunk separately, so a multibyte
  character split across reads is corrupted; fix it (Rust and Swift already
  decode complete lines).
- Cap the incomplete buffer and line size, 8MiB suggested, with smaller
  post-parse caps for control messages; disconnect on overflow.
- Serialize writes per connection so concurrent encoders cannot interleave
  lines, and use nonblocking bounded output queues (16MiB suggested).
  Coalesce replaceable state (snapshots, images) instead of queuing every
  generation; never drop command results; disconnect persistently slow
  consumers.
- Commands and results take priority over preview and favicon replays.
- Send previews and favicons only to clients that subscribed in `hello`.
- Cap in-flight commands per client and producer (64 suggested); request IDs
  must be unique among in-flight requests.
- Execute mutations FIFO per source, so command order on the wire is the
  order Chrome sees. Results correlate by `requestId`, never by arrival order.
- A timeout or source disconnect after dispatch means **outcome unknown**.
  Never automatically retry a mutation; the client decides.

## Protocol

`hello` (consumer):

```json
{
  "type": "hello",
  "role": "cli",
  "protocol": { "min": 1, "max": 2 },
  "client": { "name": "nostos-cli", "version": "0.8.0", "instanceId": "ulid" },
  "receive": ["tabs-snapshot"]
}
```

`hello` (producer) additionally carries
`source: { profileId, sourceId, extensionVersion }`,
`publish: [...]`, and the `commands` it supports. The app's `receive` includes
`tab-preview` and `tab-favicon`.

`hello-result` replies with the negotiated version, hub version, and limits
(`maxLineBytes`, `maxInFlightCommands`). No compatible version means a
`protocol-version-mismatch` error, flushed before close.

`command-result` is the single result shape:

```json
{
  "type": "command-result",
  "requestId": "ulid",
  "command": "move-tabs",
  "sourceId": "ulid",
  "ok": true,
  "result": {}
}
```

- `ok: true` means every requested postcondition was achieved; `result` may
  still be present when `ok` is false.
- Errors are structured: `{ "code", "message", "retryable" }` with codes such
  as `tab-not-found`, `group-not-found`, `source-disconnected`,
  `partial-failure`, `stale-window`.
- Results go only to the originating connection. The current broadcast of
  activation results to every tool breaks with concurrent callers.
- Request IDs are client-generated ULIDs, unique among in-flight requests.

Versioning: negotiate the highest common version; additions within a version
are optional and unknown fields are ignored. This is a single-user deployment:
components update together, so there is no N-1 translation and every component
speaks version 1. The version range exists for future evolution. The
extension-to-host stdio link has its own versioned handshake as well.

## Source identity

- `profileId`: stable random UUID stored by the extension in that profile.
- `sourceId`: new UUID per Chrome/native-port session.
- `revision`: monotonically increasing within a source.
- Every command carries the `sourceId` of the snapshot used to resolve its
  IDs. Tab, window, and group IDs are session-scoped and can collide across
  profiles, so a command must never be re-routed to another producer.
- Titles and numeric IDs are interpreted within one source only.

## Listing and ordering

Sidebar order, not recency, is the primary view for cleanup work. The snapshot
already carries `windowId` and `index`, so no protocol change is needed for
ordering:

- `nostos list` prints tabs grouped by window in sidebar order, annotating
  group membership and `pinned`/`muted`/`audible`/`discarded` state.
- `nostos list --mru` keeps recency order for switching.
- `nostos list --json` is a flat tab array with every field; tab ids from
  `--json` are the unambiguous selectors.

Chrome's strip has hard structure: pinned tabs come first, and groups are
contiguous runs. Agents need that structure, not just recency.

## Latency

Measured on an M-series Mac with the app-brokered setup:

| Operation | Typical | Notes |
| --- | --- | --- |
| `nostos list` | 3.0-4.4ms | Served from the app's memory; Chrome is not involved |
| `nostos switch` | 7-17ms | No OS window activation needed |
| First switch after focus moved elsewhere | 130-670ms | macOS window activation and UI work dominate |

`chrome.*` promises resolve in single-digit milliseconds. The tail is OS and
browser UI work, not the API. One-shot reads need no optimization; mutations
are dominated by Chrome. `nostos serve` (phase 3) removes process and
handshake overhead for many-command sessions. Include per-phase timings in
`--json` results so regressions stay visible.

## Phase 0 - protocol foundation

- Fix `JsonLineDecoder` for incremental UTF-8, add line-size and buffer caps.
- Serialize and bound writes on all four implementations (Swift app, Swift
  host, Node dev host, Rust CLI); priority queue for commands over images.
- `hello`/`hello-result` with roles, version negotiation, receive/publish
  capabilities, and limits.
- `profileId`/`sourceId`/`revision` in snapshots; commands carry `sourceId`;
  routing and `source-disconnected` semantics.
- Unified `command-result` with structured errors and origin-only routing.
- FIFO mutation execution and in-flight caps in the extension.
- Tests for framing, negotiation, routing, and unknown outcomes.

## Phase 1 - state and listing

- Snapshot: `groupId` per tab (`null` when ungrouped, not Chrome's `-1`) and a
  top-level `groups` array (`id`, `windowId`, `title`, `color`, `collapsed`).
- Optional `muted`, `audible`, `discarded` per tab.
- `nostos list` sidebar default, `--mru`, flags, and the documented `--json`
  schema.
- Manifest: add `tabGroups`. Chrome flags the extension after the update and
  requires a reload; note it in the README and release notes.

## Phase 2 - commands

All commands carry `requestId` and `sourceId`.

| Command | Payload | Result |
| --- | --- | --- |
| `activate-tab` | `tabId`, `windowId?` | `{ windowId, discarded?, timings }` |
| `close-tabs` | `tabIds` | per-item outcomes |
| `move-tabs` | `tabIds`, `destination: {windowId?, index?}` | observed `windowId`, `index`, `groupId`, `pinned` per tab |
| `create-group` | `tabIds`, `title`, `color?`, `windowPolicy: "per-window"` | `groups: [{groupId, windowId, tabIds}]` |
| `add-to-group` | `groupId`, `expectedWindowId`, `tabIds` | group id |
| `ungroup-tabs` | `tabIds` | per-item outcomes |
| `update-group` | `groupId`, `expectedWindowId`, `changes: {title?, color?, collapsed?}` | - |
| `update-tabs` | `tabIds`, `changes: {pinned?, muted?}` | per-item outcomes with `changed` |

CLI surface (all support `--json`; selectors resolve to tab ids client-side):

- `nostos list [--mru] [--json]`
- `nostos close <selector>...`
- `nostos move <selector>... [--window <id>] [--index <n>]`
- `nostos group "<name>" <selector>... [--color <color>]`
- `nostos group --add <name|id> <selector>...`
- `nostos update-group <name|id> [--title <t>] [--color <c>] [--collapsed]`
- `nostos ungroup <selector>...`
- `nostos pin <selector>...` / `nostos unpin <selector>...`
- `nostos mute <selector>...` / `nostos unmute <selector>...`
- `nostos groups`

Selectors stay as today: list number, tab id, or text match; ambiguity is an
error.

Semantics:

- Group identity on the wire is the numeric id. The CLI resolves titles within
  `(sourceId, windowId)` and reports ambiguity with candidate ids.
- `create-group` with tabs from several windows creates one same-titled group
  per window and returns each `groupId`, so Chrome never implicitly moves tabs
  between windows.
- `add-to-group` rejects tabs from another window in v1 and rejects pinned
  tabs. `expectedWindowId` is a stale-state precondition, not identity.
- `update-tabs` mutates only the requested property. Pinning a grouped tab is
  rejected; ungroup first. Muting an already-muted tab succeeds with
  `changed: false`.
- Closing a missing tab is `tab-not-found`, not an idempotent success.
- `move-tabs`: the earlier claim that moves never change group membership is
  wrong; Chromium's own tests cover an ungrouped tab joining the destination
  group. Instead of assuming, prevalidate: reject a grouped tab crossing
  windows, a subset leaving its group, an ungrouped tab targeting a group's
  interior, and batches mixing pinned and unpinned tabs. Preserve pinned
  state and report observed final state per tab. A `move-group` command can
  come later.
- Bulk operations are not atomic: Chrome applies them sequentially and can
  stop partway. Prevalidate, execute serially, re-query every target, and
  report per-item outcomes. Never claim atomicity and never roll back.

## Phase 3 - agent speed

Deferred on 2026-09-11: measured one-shot latency is already low enough and
nothing yet needs a long-lived session, so `nostos serve` and the MCP server
wait until there is a concrete consumer.

- `nostos serve`: one long-lived process speaking JSONL on stdin/stdout, the
  same commands multiplexed by `requestId`, optional snapshot streaming.
- An MCP server wrapping the same engine. (Decided: later, not this pass.)

## Phase 4 - quality

- Tests per layer: extension handlers against a mocked `chrome.tabGroups`,
  broker routing tests, CLI tests against the fake app.
- Documentation: README command reference plus an agent-facing section
  covering the `--json` schema, exit codes, and error codes.
- Failure semantics: stale tab and group ids, closed windows, missing groups,
  ambiguous matches, and unknown outcomes each have an error code and a
  documented client action.

## Decisions

- Architecture: the app stays the socket owner and broker; extension stays.
- Wire format: JSON lines with strict framing and backpressure rules.
- Results: one `command-result` with `requestId`, `command`, `sourceId`,
  structured errors, and per-item outcomes.
- Identity: `profileId`/`sourceId`/`revision`; commands pin their source.
- v1 commands: close, move, group/ungroup/update, pin, mute, with
  pin/unpin/mute/unmute collapsed into `update-tabs` behind CLI verbs.
- Cross-window groups: create one same-titled group per window.
- Listing: sidebar order by default, `--mru` for recency.
- Compatibility: no version 0 translation; all components speak protocol
  version 1 and update together.
- MCP after `nostos serve`.

## Future

- launchd-managed broker for app-independent access.
- MCP server over the same engine.
