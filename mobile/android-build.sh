#!/bin/sh
set -eu
cd "$(dirname "$0")/android"
if [ "$(uname -s)" = Darwin ]; then
  JAVA_HOME=$(/usr/libexec/java_home -v 17 2>/dev/null || printf '%s' "${JAVA_HOME:-}")
  ANDROID_HOME=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}
  export JAVA_HOME ANDROID_HOME
fi
./gradlew :app:assembleDebug
echo "APK: $PWD/app/build/outputs/apk/debug/app-debug.apk"
if [ "${1:-}" = install ]; then
  adb=adb
  if [ -x "${ANDROID_HOME:-}/platform-tools/adb" ]; then adb="$ANDROID_HOME/platform-tools/adb"; fi
  "$adb" install -r app/build/outputs/apk/debug/app-debug.apk
  "$adb" shell am start -n dev.kepos.mobile/.MainActivity
fi
