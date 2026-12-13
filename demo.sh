#!/usr/bin/env bash
# Usage: ./demo.sh <github_org> [company]
# Serves the planner on localhost and opens it scanning that one account. PORT overrides 8080.
set -euo pipefail
cd "$(dirname "$0")"
org="${1:?usage: ./demo.sh <github_org> [company]}"
port="${PORT:-8080}"
enc() { python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1]))' "$1"; }
url="http://localhost:${port}/?scan=$(enc "$org")"
if [ $# -gt 1 ]; then url="${url}&company=$(enc "$2")"; fi
python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null' EXIT
sleep 0.5
echo "Serving on port ${port}. Open ${url}"
echo "Press Ctrl+C to stop."
if command -v open >/dev/null; then open "$url"; elif command -v xdg-open >/dev/null; then xdg-open "$url" >/dev/null 2>&1 || true; fi
wait "$server"
