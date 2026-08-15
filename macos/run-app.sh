#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPOSITORY_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
APP_PATH="$REPOSITORY_ROOT/dist/Nostos.app"

if [ ! -d "$APP_PATH" ]; then
    sh "$SCRIPT_DIR/build-app.sh"
fi

open "$APP_PATH"
