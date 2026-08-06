#!/usr/bin/env bash
# Manual APK build (no gradle — friendly to low-RAM servers).
# Same flow as rasoi/android/build.sh and nightbox/android/build.sh.
set -euo pipefail

SDK=/opt/android-sdk
BT=$SDK/build-tools/34.0.0
PLATFORM=$SDK/platforms/android-34/android.jar
ROOT="$(cd "$(dirname "$0")" && pwd)"
BUILD=$ROOT/build
KEYSTORE=$ROOT/unbind.keystore
# Keystore password: from $KS_PASS, else from the .ks_pass file next to this script.
KS_PASS="${KS_PASS:-$(cat "$ROOT/.ks_pass" 2>/dev/null || true)}"
[ -n "$KS_PASS" ] || { echo "Set KS_PASS or create $ROOT/.ks_pass"; exit 1; }
DEPLOY="$ROOT/../public/unbind.apk"

rm -rf "$BUILD"
mkdir -p "$BUILD/obj" "$BUILD/dex" "$BUILD/compiled" "$BUILD/gen"

echo "==> 1/8 draw icons"
python3 "$ROOT/make_icons.py" >/dev/null

echo "==> 2/8 aapt2 compile resources"
"$BT/aapt2" compile --dir "$ROOT/res" -o "$BUILD/compiled/res.zip"

echo "==> 3/8 aapt2 link"
"$BT/aapt2" link -I "$PLATFORM" --manifest "$ROOT/AndroidManifest.xml" \
  -o "$BUILD/base.apk" "$BUILD/compiled/res.zip" --auto-add-overlay \
  --java "$BUILD/gen"

echo "==> 4/8 javac"
javac -source 8 -target 8 -Xlint:-options \
  -bootclasspath "$PLATFORM" -classpath "$PLATFORM" \
  -d "$BUILD/obj" "$ROOT"/java/com/unbind/app/*.java "$BUILD"/gen/com/unbind/app/R.java

echo "==> 5/8 d8 (dex)"
"$BT/d8" --release --lib "$PLATFORM" --min-api 24 \
  --output "$BUILD/dex" $(find "$BUILD/obj" -name '*.class')
(cd "$BUILD/dex" && zip -qu ../base.apk classes.dex)

echo "==> 6/8 zipalign"
"$BT/zipalign" -f 4 "$BUILD/base.apk" "$BUILD/aligned.apk"

echo "==> 7/8 sign"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -alias unbind \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -dname "CN=Unbind, OU=Dev, O=Unbind, L=Internet, C=US" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" --out "$BUILD/Unbind.apk" "$BUILD/aligned.apk"
"$BT/apksigner" verify "$BUILD/Unbind.apk"

echo "==> 8/8 deploy"
cp "$BUILD/Unbind.apk" "$DEPLOY"
ls -lh "$DEPLOY"
echo "APK ready: $DEPLOY"
