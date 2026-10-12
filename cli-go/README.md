# Nostos CLI in Go

An independent, standard-library-only implementation of the `nostos` CLI for
Go 1.27.1, written the way a Go developer would write it rather than as a port
of the Rust CLI in `../cli`. Four source files in one `main` package implement
the whole CLI. It speaks the same protocol, commands, selectors, exit codes, and
JSON data as Rust; formatting and wording are its own.

```sh
cd cli-go
go build -trimpath -ldflags '-s -w' -o bin/nostos .
go test -count=1 ./...
go test -race -count=1 ./...
go vet ./...
```

Run `bin/nostos --help` for the full command set. With no arguments, the command
is `list`. Flags can come before or after positionals; `--` ends flag processing.
For example:

```sh
bin/nostos list --json
bin/nostos switch --id --focus 42
bin/nostos move --window 2 --index -1 1 3
bin/nostos group --color blue Work 2 4
bin/nostos group --add Work 2
bin/nostos update-group --title Reading --collapsed Work
```

Selectors use sidebar order (window id, then tab index), except `switch --mru`,
which uses the incoming array order. Numeric selectors first mean list positions,
then tab ids when outside the list range. `--id` always selects a tab id. Text
matches titles and full URLs case-insensitively. Duplicate tab selectors collapse
into one id, preserving selection order. Group ids take precedence over title
substrings; adding tabs scopes group title matching to their first window.

## Design and shortcuts

- **`encoding/json/v2`:** typed structs with JSON tags for every message, in
  both directions. Embedded structs need `json:",inline"` (v2 does not inline
  them implicitly), and output uses `json.Deterministic(true)` because v2 writes
  maps unordered. v2 does not HTML-escape `&`, `<`, `>`, which matches Rust.
- **One streaming pass for `list --json`:** `jsontext` copies the snapshot token
  by token and adds `position` before each tab object closes, so unknown fields
  and key order survive. Its output is byte-identical to Rust's. Command JSON
  results pass through as raw JSON.
- **`flag.NewFlagSet` per command:** supported flags are registered only where
  they apply. A small arity-aware reorder pass supports the real benchmark's
  flags-after-selectors invocation without maintaining a custom argument parser.
  Standard Go boolean values and `--flag=value` also work. These extensions and
  help/argument-error wording differ from Rust.
- **Synchronous socket I/O:** `net.Dialer.DialContext`, an encoder, and
  `bufio.Scanner` replace channels, worker threads, and a custom line reader.
  The scanner's cap is `8<<20`; blank lines and CRLF work. Read/write deadlines
  bound each phase. Missing/refused sockets retry every 25 ms up to the command
  timeout. Signal cancellation closes the connection, including during hello.
  Scanner's terminal error behavior is acceptable because a CLI connection sends
  one command and then exits. A successful mutation's refresh remains best effort.
- **`crypto/rand.Text()`:** unique nonempty request and instance ids need no ULID
  package, timestamps, or ordering. The app's correlation contract is preserved;
  the ids' format is deliberately different.
- **`slices`, `cmp`, and maps:** `slices.SortStableFunc` with
  `cmp.Or(cmp.Compare(...), ...)` orders tabs and groups; ordinary maps
  deduplicate selectors. No bespoke allocation or formatting fast paths.
- **Buffered stdout:** `main` wraps `os.Stdout` in a `bufio.Writer` and flushes
  once. `os.Stdout` is unbuffered, and `tabwriter` writes each cell separately:
  unbuffered, `list` made ~16,000 write syscalls at 2,000 tabs.
- **`text/tabwriter`, `fmt`, and `net/url`:** readable output retains tab title,
  host, active/pinned/audio/discarded/group state, window, and group information.
  Alignment, pluralization, whitespace cleanup, full titles, host formatting,
  status wording, and mutation summaries deliberately differ from Rust. Per-item
  failures still identify the tab or window and the app's error.
- **No tracing subsystem:** `NOSTOS_TRACE` is ignored. This saves diagnostic code
  but loses Rust's phase timings and extension telemetry logging.

The CLI negotiates hello before using state, uses the resolved snapshot's
`sourceId` in every command, matches command results by `requestId`, and never
retries a submitted mutation. Successful mutations wait for a newer revision
from that same source, including snapshots received before the command result.
Activation skips this wait. Refresh timeout or disconnect does not invalidate an
already successful result. Environment overrides:

| Variable | Default |
| --- | --- |
| `NOSTOS_SOCKET_PATH` | `~/.nostos-switcher-swift.sock` |
| `NOSTOS_TIMEOUT_MS` | 3000 |
| `NOSTOS_REFRESH_TIMEOUT_MS` | 1500 |

All ordinary failures exit 1, success and broken stdout pipes exit 0, matching
Rust's categories. With `--json`, client errors carry `ok`, `error.code`,
`error.message`, and `error.retryable`; wording is intentionally independent.
App-reported JSON failures retain the complete command-result document and also
report the error on stderr. Outcome-unknown guidance says not to retry.

## Tests and semantic comparison

The table-driven tests use an in-process app on a temporary Unix socket. They
check every command, actual outgoing payloads, numeric/id/text/MRU selectors,
group ambiguity/window scoping, selector deduplication, result correlation,
refresh waiting and bounds, activation's skip, command/handshake/snapshot
timeouts, missing app, rejected commands, signal-context cancellation, JSON
positions, preserved snapshot fields, group membership, and status shape.

`TestRustSemantics` is opt-in so the standalone module's ordinary tests do not
require Rust or neighboring binaries. It replays dumped benchmark snapshots to
both binaries using the same in-process fake app and representative extensible
command results. It parses stdout and removes only the random top-level
`requestId`, then uses `reflect.DeepEqual`. It covers all 14 JSON benchmark
scenarios; independently, the command tests validate the outgoing mutation
fields, and the unmodified benchmark drives its own mutation scenarios.

From the repository root:

```sh
bench/bin/bench -dump cli-go/snapshot.json
NOSTOS_SEMANTIC_RUST="$PWD/cli/target/release/nostos" \
NOSTOS_SEMANTIC_GO="$PWD/cli-go/bin/nostos" \
NOSTOS_SEMANTIC_SNAPSHOT="$PWD/cli-go/snapshot.json" \
  go test -C cli-go -run TestRustSemantics -count=1 -v
```

Repeat with `-tabs 2000 -dump cli-go/snapshot-2000.json` and that snapshot
path. Both sizes passed with no normalized data differences. Error message text
is outside this successful-output comparison and deliberately differs.

## Principles

Decisions made while choosing this implementation over a byte-for-byte port of
the Rust CLI, a TypeScript port (Bun `--compile --bytecode`, scriptc), and
faster third-party libraries:

- **Standard library only.** No third-party modules. goccy/go-json and
  bytedance/sonic were measured and rejected: goccy is ~3x faster at decoding
  but is a single-maintainer project; sonic gained only 5-10% at 2,000 tabs, was
  slower at 250, adds 18 modules, and its build tags silently fall back to
  `encoding/json` on Go versions it does not list yet (1.28+).
- **No custom fast paths.** A hand-written `list` renderer (same layout as
  `tabwriter`, no `url.Parse`) saved ~2 ms at 2,000 tabs and nothing measurable
  at 250, which did not justify 110 lines. Go's SIMD packages are experimental
  (`GOEXPERIMENT=simd`) and would only help code we write ourselves; the one
  byte scan we have, newline search in `bufio.Scanner`, already uses vectorized
  `bytes.IndexByte`.
- **Use the newest standard API when it is better.** `encoding/json/v2` over v1,
  `cmp` over hand-written comparators, `crypto/rand.Text()` over a ULID encoder
  (the app only needs a unique, nonempty `requestId`).
- **Avoid known Go gotchas rather than optimizing.** Buffer stdout, decode each
  line once, sort once per command.
- **Output may differ from Rust where the standard library differs.** Data,
  field names, exit codes, and protocol behavior must match; whitespace,
  wording, and key order may not.
- **No PGO.** A `default.pgo` from `BenchmarkHotPath` inlined ~545 more calls
  and made in-process work 2.5% faster, but end-to-end times did not change
  beyond noise; startup and I/O dominate a 5-10 ms process. `GOGC=off` was
  noise too.

## Measurements

Measured 2026-10-11 on an M1 Pro, macOS arm64, Go 1.27.1, rustc 1.98.1, with
`../bench` (fake app, 30 runs, 3 warmups, medians).

| Scenario | Rust 250 | Go 250 | Rust 2,000 | Go 2,000 |
| --- | ---: | ---: | ---: | ---: |
| `--version` | 3.5 ms | 4.6 ms | 3.2 ms | 4.1 ms |
| `status` | 3.9 ms | 5.1 ms | 3.6 ms | 4.6 ms |
| `list` | 4.7 ms | 6.1 ms | 7.4 ms | 10.5 ms |
| `list --json` | 5.2 ms | 6.4 ms | 10.7 ms | 13.0 ms |
| `switch 2` | 4.3 ms | 5.6 ms | 6.0 ms | 9.0 ms |
| `groups --json` | 4.5 ms | 5.8 ms | 5.6 ms | 8.8 ms |
| `pin 3 --json` | 4.4 ms | 6.1 ms | 9.5 ms | 13.8 ms |
| `close 2 4 --json` | 4.9 ms | 6.3 ms | 9.8 ms | 14.2 ms |

| | Rust | Go |
| --- | ---: | ---: |
| Source lines (nonblank, noncomment) | 2,286 | 930 |
| Test lines | 1,585 | 433 |
| Binary | 0.8 MB | 3.4 MB |
| Peak RSS, `list --json`, 250 tabs | 3.6 MB | 6.8 MB |
| Clean release build | 10.5 s | 2.9 s |
| Rebuild after a one-line edit | 1.9 s | 0.26 s |
| Tests | 1.6 s | 1.1 s |

Go trails Rust by ~1 ms everywhere (runtime startup) and by ~1.3-1.5x at 2,000
tabs, where decoding the 600 KB snapshot costs ~2.4 ms with `encoding/json/v2`
against ~1 ms for serde's compile-time generated deserializers. Faithful-port
and library variants measured along the way:

| `list` at 2,000 tabs | Median |
| --- | ---: |
| Rust | 7.6-8.1 ms |
| This CLI | 10.5-11.2 ms |
| This CLI, `encoding/json` v1, unbuffered stdout (first draft) | 23.9 ms |
| This CLI + goccy/go-json + hand-written renderer | 8.3 ms |
| This CLI + sonic | 11.0 ms |
| Byte-for-byte port of Rust (hand-written JSON, removed) | 12.5-12.7 ms |
| TypeScript, Bun `--compile --bytecode` (250 tabs) | 15.0 ms |
| TypeScript, scriptc 0.2.8 (250 tabs, unfinished port) | 219 ms |

`BenchmarkHotPath` in `hotpath_bench_test.go` profiles the per-command work
in-process; dump its fixture with `bench/bin/bench -tabs 2000 -dump
cli-go/snapshot-2000.json`.
