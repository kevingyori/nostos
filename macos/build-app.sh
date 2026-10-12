#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPOSITORY_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
APP_PATH="$REPOSITORY_ROOT/dist/Nostos.app"
CONTENTS_PATH="$APP_PATH/Contents"
MACOS_PATH="$CONTENTS_PATH/MacOS"
HELPERS_PATH="$CONTENTS_PATH/Helpers"
RESOURCES_PATH="$CONTENTS_PATH/Resources"
EXTENSION_PATH="$RESOURCES_PATH/ChromeExtension"
CODESIGN_IDENTITY=${NOSTOS_CODESIGN_IDENTITY:--}

swift build --package-path "$SCRIPT_DIR" --configuration release
BIN_PATH=$(swift build \
    --package-path "$SCRIPT_DIR" \
    --configuration release \
    --show-bin-path)
go build \
    -C "$REPOSITORY_ROOT/cli-go" \
    -trimpath \
    -ldflags '-s -w' \
    -o bin/nostos \
    .

rm -rf "$APP_PATH"
mkdir -p "$MACOS_PATH" "$HELPERS_PATH" "$EXTENSION_PATH"
cp "$SCRIPT_DIR/Info.plist" "$CONTENTS_PATH/Info.plist"
cp "$SCRIPT_DIR/AppIcon.icns" "$RESOURCES_PATH/AppIcon.icns"
for extension_file in manifest.json mainsw.js icon16.png icon48.png icon128.png; do
    cp "$REPOSITORY_ROOT/$extension_file" "$EXTENSION_PATH/$extension_file"
done
cp "$BIN_PATH/NostosSwitcher" "$MACOS_PATH/NostosSwitcher"
cp "$BIN_PATH/NostosNativeHost" "$HELPERS_PATH/NostosNativeHost"
cp "$REPOSITORY_ROOT/cli-go/bin/nostos" "$HELPERS_PATH/nostos"
chmod 755 "$MACOS_PATH/NostosSwitcher"
chmod 755 "$HELPERS_PATH/NostosNativeHost"
chmod 755 "$HELPERS_PATH/nostos"
codesign \
    --force \
    --sign "$CODESIGN_IDENTITY" \
    --identifier com.nostos.switcher.native-host \
    "$HELPERS_PATH/NostosNativeHost"
codesign \
    --force \
    --sign "$CODESIGN_IDENTITY" \
    --identifier com.nostos.switcher.cli \
    "$HELPERS_PATH/nostos"
codesign \
    --force \
    --sign "$CODESIGN_IDENTITY" \
    --identifier com.nostos.switcher \
    "$APP_PATH"

printf 'Built %s\n' "$APP_PATH"
if [ "$CODESIGN_IDENTITY" = "-" ]; then
    printf '%s\n' \
        'Note: this build is ad-hoc signed. Re-grant Accessibility after rebuilding.'
fi
