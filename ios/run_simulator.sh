#!/usr/bin/env bash
# Builds the SwiftUI app for the iOS simulator, installs it on an iPhone simulator, starts it against a running
# GraphQL demo server and saves a screenshot. Run from the ios folder on a Mac with Xcode.
set -euo pipefail

API="${AUTOFLOW_GRAPHQL_URL:-http://127.0.0.1:4000/graphql}"
OUT="build/AutoFlow.app"
rm -rf "$OUT"
mkdir -p "$OUT"
cp App/Info.plist "$OUT/Info.plist"
xcrun -sdk iphonesimulator swiftc -parse-as-library -target "$(uname -m)-apple-ios17.0-simulator" \
  Sources/AutoFlowKit/*.swift App/*.swift -o "$OUT/AutoFlow"

# Start one run first, so the screenshot shows a progress bar.
FIRST=$(curl -sS -H 'content-type: application/json' -d '{"query":"{ workflows(first: 1) { edges { node { id } } } }"}' "$API" | sed -E 's/.*"id":"([^"]+)".*/\1/')

DEVICE=$(xcrun simctl list devices available | grep -E '^ +iPhone' | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')
xcrun simctl boot "$DEVICE"
xcrun simctl bootstatus "$DEVICE" -b
xcrun simctl install "$DEVICE" "$OUT"
curl -sS -H 'content-type: application/json' -d "{\"query\":\"mutation { startRun(input: {workflowId: \\\"$FIRST\\\"}) { __typename } }\"}" "$API"
SIMCTL_CHILD_AUTOFLOW_GRAPHQL_URL="$API" xcrun simctl launch "$DEVICE" dev.autoflow.ios
sleep 8
xcrun simctl io "$DEVICE" screenshot build/ios-workflows.png
