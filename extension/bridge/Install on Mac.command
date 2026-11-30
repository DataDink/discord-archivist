#!/bin/bash
# Double-click this file to set up the Claude bridge for Discord Archivist.
# (If macOS refuses to open it, right-click it and choose Open.)
cd "$(dirname "$0")" || exit 1

NODE="$(command -v node)"
for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.local/bin/node"; do
  if [ -z "$NODE" ] && [ -x "$candidate" ]; then NODE="$candidate"; fi
done
if [ -z "$NODE" ] && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
  NODE="$(command -v node)"
fi

echo
if [ -z "$NODE" ]; then
  echo "Node.js was not found on this Mac."
  echo "Install it from https://nodejs.org, then double-click this file again."
else
  "$NODE" install.mjs
fi
echo
read -n 1 -s -r -p "Press any key to close this window."
echo
