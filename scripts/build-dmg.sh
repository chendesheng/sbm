#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
bun run build:app

work=$(mktemp -d)
mounted=false
cleanup() {
  if [[ $mounted == true ]]; then
    hdiutil detach "$work/mount" || return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT

mkdir "$work/contents" "$work/mount"
ditto dist/sbm.app "$work/contents/sbm.app"
ln -s /Applications "$work/contents/Applications"
image="$work/sbm-macos-arm64.dmg"
hdiutil create -volname sbm -fs HFS+ -format UDZO -srcfolder "$work/contents" "$image"
hdiutil verify "$image"
hdiutil attach -readonly -nobrowse -mountpoint "$work/mount" "$image"
mounted=true
app="$work/mount/sbm.app"
codesign --verify --deep --strict "$app"
test "$(readlink "$work/mount/Applications")" = /Applications
test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$(bun -p 'require("./package.json").version')"
"$app/Contents/MacOS/sbm" --worker-check
hdiutil detach "$work/mount"
mounted=false
mv "$image" dist/sbm-macos-arm64.dmg
