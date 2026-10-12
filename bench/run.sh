#!/bin/sh
# Build available implementations and benchmark two snapshot sizes.
set -eu
cd "$(dirname "$0")/.."

cargo build --manifest-path cli/Cargo.toml --release --quiet
if [ -d cli-go ]; then
  if ! (cd cli-go && mkdir -p bin && go build -trimpath -ldflags "-s -w" -o bin/nostos .); then
    echo 'warning: Go build failed; benchmark will use an existing binary if present' >&2
  fi
fi
if [ -f cli-ts/build.sh ]; then
  if ! sh cli-ts/build.sh; then
    echo 'warning: TS build failed; benchmark will use existing binaries if present' >&2
  fi
fi
(cd bench && mkdir -p bin && go build -trimpath -o bin/bench .)

# Keep raw samples for both invocations when -json is supplied.
json_output=
expect_json=no
for arg do
  if [ "$expect_json" = yes ]; then json_output=$arg; expect_json=no; fi
  case "$arg" in
    -json|--json) expect_json=yes ;;
    -json=*|--json=*) json_output=${arg#*=} ;;
  esac
done
status=0
for tabs in 250 2000; do
  if [ -n "$json_output" ]; then
    set -- "$@" -json "${json_output%.json}-$tabs.json"
  fi
  if bench/bin/bench \
    -bin rust=cli/target/release/nostos \
    -bin go=cli-go/bin/nostos \
    -bin bun-bytecode=cli-ts/bin/nostos-bun \
    -bin scriptc=cli-ts/bin/nostos-scriptc \
    "$@" -tabs "$tabs"; then :; else
    code=$?
    if [ "$code" -gt "$status" ]; then status=$code; fi
  fi
done
exit "$status"
