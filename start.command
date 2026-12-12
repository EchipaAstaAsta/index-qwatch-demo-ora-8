#!/bin/bash
# macOS: double-click to start Queue Watch (first time: right-click > Open, or run `chmod +x start.command`)
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install it from https://nodejs.org (LTS) or with: brew install node"
  read -n 1 -s -r -p "Press any key to close"; exit 1
fi
(sleep 2; open "http://localhost:8080") &
node camera-plugin/server.js
