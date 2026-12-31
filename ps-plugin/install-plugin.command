#!/bin/bash
# Rasgo Canvas PS plugin - macOS double-click installer.
#
# ASCII only. Do not add non-ASCII text here.
#
# Double-click this file in Finder. It runs install-plugin.sh in the same folder
# and keeps this window open so the result stays readable.
#
# First run only: if macOS says the file is from an unidentified developer,
# right-click -> Open once (unsigned scripts cannot bypass Gatekeeper).
# Everything after that is automatic: package check, install, plugin-cache
# reset, optional Photoshop quit/relaunch, checksum verification.

set -u

DIR=$(cd "$(dirname "$0")" && pwd) || {
  printf '  [X] Cannot resolve the script folder.\n'
  exit 2
}
cd "$DIR" || exit 2

printf '\n'
printf '  Rasgo Canvas PS plugin - one-click installer\n'
printf '  -------------------------------------------\n'

# Make the sibling script usable even if this folder came out of a zip that
# dropped Unix permission bits, and clear quarantine so later steps run clean.
chmod +x "$DIR/install-plugin.sh" 2>/dev/null || true
xattr -dr com.apple.quarantine "$DIR" 2>/dev/null || true

if [ ! -f "$DIR/install-plugin.sh" ]; then
  printf '  [X] install-plugin.sh is missing from this folder.\n'
  printf '      Keep the .command, install-plugin.sh, manifest.prod.json and the .ccx together.\n'
  rc=2
else
  bash "$DIR/install-plugin.sh" --interactive
  rc=$?
fi

printf '\n'
case "$rc" in
  0) printf '  Finished. You can close this window.\n' ;;
  1) printf '  Install failed. Read the messages above before closing.\n' ;;
  2) printf '  Prerequisites are missing. Read the messages above before closing.\n' ;;
  *) printf '  Unexpected exit code: %s\n' "$rc" ;;
esac

# Pause only when attached to a terminal, so scripted runs never block.
if [ -t 0 ]; then
  printf '\n  Press Return to close this window... '
  read -r _ || true
  printf '\n'
fi

exit "$rc"
