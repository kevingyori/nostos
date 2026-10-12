# CLI benchmark

A standalone Go 1.27.1 module with no dependencies outside the standard library.
Run from the repository root:

```sh
./bench/run.sh -runs 30 -warmup 3 -json bench/bin/samples.json
```

The script builds Rust, builds Go if its directory exists, and tries the TS build
if its script exists. It benchmarks 250 and 2000 tabs even when one invocation
finds a mismatch. Missing binaries produce warnings and are skipped. Failed
optional builds produce warnings; an existing binary may be used, so check its
freshness. Rust and harness build failures stop the script. Raw samples go to
`samples-250.json` and `samples-2000.json`. Extra arguments are passed to both
runs; the script fixes `-tabs` to its two snapshot sizes.

To run the harness directly:

```sh
(cd bench && go build -o bin/bench .)
bench/bin/bench \
  -bin rust=cli/target/release/nostos \
  -bin go=cli-go/bin/nostos \
  -bin bun-bytecode=cli-ts/bin/nostos-bun \
  -bin scriptc=cli-ts/bin/nostos-scriptc \
  -tabs 2000 -runs 50 -warmup 5 -json bench/bin/samples.json
```

Add any implementation with another `-bin name=path`, including
`-bin bun-aot=path/to/future/binary`. Paths are relative to the invocation's
working directory. Names must be unique. The first available binary is the
reference, or choose it with `-ref rust`. An explicitly named reference must
exist. Exit status is 0 for parity, 1 for a parity failure, and 2 for invalid
configuration or a harness error. All results and JSON are emitted before a
parity failure exits.

`-scenarios` accepts comma-separated exact scenario names or command names:

```sh
bench/bin/bench -bin rust=cli/target/release/nostos \
  -scenarios 'list,switch,close 2 4 --json' -runs 5
bench/bin/bench -dump bench/bin/snapshot.json -tabs 2000
```

The exact names appear in the output. `--version` and `--help` are their filter
names. Unknown filters fail clearly. `-tabs` must be at least 8 so every default
selector resolves in the two-window fixture. `-runs` must be positive;
`-warmup 0` is supported. `-dump` writes the initial fixture and exits without
requiring binaries or starting the server.

## Methodology

Each connection starts with the same deterministic snapshot and protocol-v1
hello result. The fixture includes Unicode and escaped titles, credentialed
URLs, two windows, pinned/muted/audible/discarded tabs, two groups, and source
metadata. The protocol follows the current Rust integration fake app in
`cli/tests/cli.rs`. Mutations return correlated command results and a snapshot
with a higher revision and updated state. Read-your-writes waiting is enabled
with a 200 ms refresh budget; switches do not wait for refresh in the current
CLI. Fresh state on every connection prevents one binary's mutations affecting
another's run. Requests with missing correlation/routing fields disconnect;
unsupported commands return a structured error.

Scenarios retain version, help, list, JSON list, switch, JSON close, JSON groups,
and status. They also cover MRU lists and switches, focus and explicit-ID
switches, a URL selector, JSON status, pin/unpin, mute/unmute, move, group
creation/addition/update/removal, and move-group.

For each scenario, one untimed reference run supplies the expected exit code,
stdout, and stderr. Every warmup and measured run must match. Only ULID values
in JSON `requestId` fields are normalized; output is otherwise compared as
bytes, including whitespace and stderr. A mismatch prints a bounded diff around
the first differing line of each stream. The correctness matrix includes the
reference's own consistency checks. A matching nonzero exit is parity, although
all built-in scenarios are intended to succeed. Launch errors and timeouts
always fail. Each process has a 10-second cap and a 2-second command timeout.
Inherited `NOSTOS_*` environment variables are removed for reproducibility.

Runs are sequential and interleaved across binaries per iteration. Starting
position rotates each iteration, including warmups. Every measured duration,
even a failed run, contributes to the timing statistics. Timings include
process startup, transport, fake-app work, and buffered stdout/stderr capture.
They exclude fixture construction, warmups, the initial reference run, and the
separate RSS sample. These are local process/protocol benchmarks: they do not
measure Chrome's real activation or extension work. Host load and caches still
matter; use enough runs and rerun unexpected results.

The main Markdown table gives medians and `reference median / binary median`
speedups (greater than 1 is faster). Failed cells are marked. Detailed tables
include min, median (middle pair averaged for even counts), mean, and nearest-rank
p95. File sizes are executable bytes. RSS is the child process's own
`ProcessState.SysUsage()` / `syscall.Rusage.Maxrss` from one additional
`list --json` run, normalized to bytes (macOS reports bytes; Linux reports KiB).
It excludes the harness and is not a cumulative maximum across previous runs.
A launcher may have child processes not included in this measurement.

JSON includes snapshot size, reference, run/warmup counts, executable paths,
sizes, RSS, and all measured samples with scenario, binary, zero-based iteration,
within-iteration order, nanosecond duration, exit code, parity, and launch error.
Warmups and captured output are omitted. The Markdown matrix additionally
records failures during warmup.

## Coverage limits

The fake app implements deterministic success paths, not a complete browser
model. It does not simulate app-side coalescing of simultaneous activations,
real Chrome focus/latency, extension timing diagnostics, partial failures,
protocol/version rejection, reconnects, foreign request IDs, line-size errors,
or missing-refresh fallbacks. Tab moves and group moves update selected indices
without modelling Chrome's full tab-strip reindexing and pin constraints. State
is connection-local; this harness does not validate persistence across CLI
invocations. The Rust integration suite remains the protocol/error conformance
reference. In particular, a fast successful fake switch cannot validate the
coalescing behavior implemented by the real app in commit `462a673`.
