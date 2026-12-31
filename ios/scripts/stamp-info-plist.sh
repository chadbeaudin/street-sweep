#!/bin/sh
# Xcode build phase: fills in the parts of Info.plist that come from outside the project.
set -eu
plist="${1:-$TARGET_BUILD_DIR/$INFOPLIST_PATH}"
set_value() { plutil -replace "$1" "-$2" "$3" "$plist"; }

# The app carries the web app's version, like the Android build.
version=$(plutil -extract version raw -o - "$SRCROOT/../package.json")
set_value CFBundleShortVersionString string "$version"
set_value CFBundleVersion string "$version"

# Sites the WebView may open with service workers on (ShellViewController).
host=$(echo "$STREETSWEEP_BASE_URL" | sed -E 's|^[a-z]+://([^/:]+).*|\1|')
set_value WKAppBoundDomains json "[\"$host\", \"ridewithgps.com\"]"

# Local dev servers have no certificate.
case "$STREETSWEEP_BASE_URL" in
    http://*) set_value NSAppTransportSecurity json '{"NSAllowsLocalNetworking": true}' ;;
esac
