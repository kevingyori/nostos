#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUTPUT_PATH="$SCRIPT_DIR/.build/model-tests"

mkdir -p "$(dirname -- "$OUTPUT_PATH")"
swiftc \
    "$SCRIPT_DIR/Sources/Protocol.swift" \
    "$SCRIPT_DIR/Sources/Models.swift" \
    "$SCRIPT_DIR/Sources/PointerHoverGate.swift" \
    "$SCRIPT_DIR/Sources/PreviewImageStore.swift" \
    "$SCRIPT_DIR/Sources/SwitchLog.swift" \
    "$SCRIPT_DIR/Sources/SwitcherLayout.swift" \
    "$SCRIPT_DIR/Sources/TabBridge.swift" \
    "$SCRIPT_DIR/Sources/KeyboardRouting.swift" \
    "$SCRIPT_DIR/Tests/main.swift" \
    -o "$OUTPUT_PATH"
"$OUTPUT_PATH"

swift build \
    --package-path "$SCRIPT_DIR" \
    --product NostosNativeHost
BIN_PATH=$(swift build \
    --package-path "$SCRIPT_DIR" \
    --show-bin-path)
bun \
    "$SCRIPT_DIR/Tests/native-host.test.mjs" \
    "$BIN_PATH/NostosNativeHost"
