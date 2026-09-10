#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPOSITORY_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
APP_PATH="$REPOSITORY_ROOT/dist/Nostos.app"
INSTALL_DIR=${NOSTOS_APP_DIR:-/Applications}
DESTINATION="$INSTALL_DIR/Nostos.app"

sh "$SCRIPT_DIR/build-app.sh"

mkdir -p "$INSTALL_DIR" 2>/dev/null || true
if [ ! -w "$INSTALL_DIR" ]; then
    printf 'Cannot write to %s. Set NOSTOS_APP_DIR to another folder.\n' \
        "$INSTALL_DIR" >&2
    exit 1
fi

WAS_RUNNING=0
if pgrep -x NostosSwitcher >/dev/null 2>&1; then
    WAS_RUNNING=1
    pkill -x NostosSwitcher || true
    WAITED=0
    while pgrep -x NostosSwitcher >/dev/null 2>&1 && [ "$WAITED" -lt 20 ]; do
        sleep 0.1
        WAITED=$((WAITED + 1))
    done
fi

rm -rf "$DESTINATION"
ditto "$APP_PATH" "$DESTINATION"
printf 'Installed %s\n' "$DESTINATION"

if [ "$WAS_RUNNING" -eq 1 ]; then
    open "$DESTINATION"
    printf '%s\n' 'Relaunched the running app.'
fi
