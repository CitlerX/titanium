#!/bin/bash
# Used by Titanium.app. "start" starts the server if it is not running and opens the page, "stop" stops a server that "start" started.
# What goes to the error output is shown by the app.
cd "$(dirname "$0")/.." || exit 1
data="${TITANIUM_DATA:-data}"
url="http://localhost:${PORT:-3000}"
up() { curl -fs -m 3 "$url/api/setup" | grep -q firstRun; }

case "$1" in
start)
  if ! up; then
    command -v node >/dev/null || { echo 'Node.js was not found. Install it from https://nodejs.org, then run mac/build.sh again.' >&2; exit 1; }
    mkdir -p "$data"
    node server.js >"$data/mac.log" 2>&1 </dev/null &
    server=$!
    echo "$server" >"$data/mac.pid"
    for ((i = 0; ; i++)); do
      up && break
      if ! kill -0 "$server" 2>/dev/null; then tail -n 5 "$data/mac.log" >&2; exit 1; fi
      if ((i >= 60)); then kill "$server"; echo "The server did not answer within a minute. What it wrote is in $data/mac.log." >&2; exit 1; fi
      sleep 1
    done
  fi
  open "$url"
  ;;
stop)
  server="$(cat "$data/mac.pid" 2>/dev/null)" || exit 0
  rm -f "$data/mac.pid"
  # After a restart of the Mac the number can belong to another program.
  if ps -o command= -p "$server" 2>/dev/null | grep -q 'server\.js'; then kill "$server"; fi
  ;;
*) echo 'Use start or stop.' >&2; exit 2 ;;
esac
