#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
apk=${1:-"$dir/../app/build/outputs/apk/debug/app-debug.apk"}
sdk=${ANDROID_HOME:-"$HOME/Library/Android/sdk"}
bt=${BUILD_TOOLS:-"$sdk/build-tools/36.0.0"}
"$bt/apksigner" verify "$apk"
package=$("$bt/aapt" dump badging "$apk" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")
[ "$package" = top.raymor.alter.node ] || { echo "Unexpected APK package" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp -R "$dir/module.prop" "$dir/system" "$stage/"
mkdir -p "$stage/system/priv-app/AlterNode" "$dir/../app/build/outputs"
cp "$apk" "$stage/system/priv-app/AlterNode/AlterNode.apk"
out="$dir/../app/build/outputs/alter-node-magisk.zip"
(cd "$stage" && zip -q -X module.zip module.prop system/etc/permissions/*.xml system/priv-app/AlterNode/AlterNode.apk)
mv "$stage/module.zip" "$out"
echo "$out"
