#!/bin/sh
# Builds dist/TokleakBar.app and dist/tokleak-macos-<version>.zip.
# The version is also the tokleak version the app runs through npx when tokleak is not installed.
set -eu
version="${1:?usage: build.sh <version>}"
case "$version" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "version must look like 1.2.3" >&2; exit 1 ;;
esac
cd "$(dirname "$0")"
swift build -c release
bin="$(swift build -c release --show-bin-path)/TokleakBar"
app="dist/TokleakBar.app"
rm -rf "$app" "dist/tokleak-macos-$version.zip"
mkdir -p "$app/Contents/MacOS"
cp "$bin" "$app/Contents/MacOS/TokleakBar"
cp Info.plist "$app/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$version" "$app/Contents/Info.plist"
# Ad-hoc signature so Gatekeeper shows "unidentified developer" instead of "damaged".
codesign --force --sign - "$app"
ditto -c -k --keepParent "$app" "dist/tokleak-macos-$version.zip"
echo "built $app and dist/tokleak-macos-$version.zip"
