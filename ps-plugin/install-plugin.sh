#!/usr/bin/env bash
# Rasgo Canvas PS plugin - macOS one-click installer (no UDT / no Creative Cloud).
#
# IMPORTANT: pure ASCII only. Do not add non-ASCII text here.
#
# Primary route: double-click install-plugin.command in Finder (it calls this
# script with --interactive and keeps its window open). Fallback: run
# "bash install-plugin.sh" from Terminal. Never double-click the .ccx: the
# system-level CC installer can write a root-owned path PS will not load.
#
# How it works (feature parity with the Windows installer, 2026-11-19):
#   Photoshop scans a user fallback plugins folder and loads plugin source from
#   it. Handled here:
#   1) The .ccx holds a DEV manifest (host is an array). Production install
#      requires host to be an OBJECT and PS 23.3.0+ (manifest v5 feature set).
#      The production manifest is prebuilt into manifest.prod.json at packaging
#      time (no jq/python3/node needed on a clean Mac) and VALIDATED here
#      before install, so both platforms ship a byte-identical manifest.
#   2) PS caches the scan result in PluginsInfo/v1/PS.json and then stops
#      rescanning. The cache is deleted here. Since plugin v0.3.12 the plugin
#      also self-heals the cache at every PS startup (manifest loadEvent:
#      startup), so this is belt and braces.
#   3) A watchdog LaunchAgent (com.rasgo.canvas.plugin-watchdog) runs at login
#      AND every 60 seconds (StartInterval, same cadence as the Windows
#      scheduled task): Photoshop-running guard first, then unconditional
#      cache delete + staged auto-update apply.
#   4) If Photoshop is running, the installer OFFERS (interactive only,
#      default No) to quit it first - installing while PS is closed is the
#      verified healthy recipe - and relaunches it after a clean install.
#      It never kills Photoshop by force.
#   5) After install, every installed file is byte-compared against the
#      package (checksum step).
#
# Paths can be overridden with env vars for testing:
#   RASGO_UXP_BASE   (default: "$HOME/Library/Application Support/Adobe/UXP")
#   RASGO_PLUGIN_ID  (default: com.rasgo.canvas.psplugin)
#
# Idempotent: running again overwrites. To upgrade, put the new .ccx in the same
# folder and run again.

set -euo pipefail
cd "$(dirname "$0")"

INTERACTIVE=0
for a in "$@"; do
  case "$a" in --interactive) INTERACTIVE=1 ;; esac
done

# Prompt helper: only prompts when launched from the double-click wrapper and
# stdin is a terminal; scripted runs never block. Returns 0 only on explicit y.
ask() {
  [ "$INTERACTIVE" -eq 1 ] && [ -t 0 ] || return 1
  printf '  %s [y/N] ' "$1"
  read -r ans || return 1
  [ "$ans" = "y" ] || [ "$ans" = "Y" ]
}

printf '\n'
printf '  Rasgo Canvas PS plugin - macOS installer\n'
printf '  ----------------------------------------\n'

# 1) Find the newest .ccx in this folder (ls -t, no GNU-only flags)
ccx=$(ls -t rasgo-canvas-ps-plugin-*.ccx 2>/dev/null | head -n 1 || true)
if [ -z "$ccx" ]; then
  printf '  [X] No package found: rasgo-canvas-ps-plugin-*.ccx\n'
  printf '      Keep the .ccx and this script in the same folder.\n'
  exit 1
fi
printf '  Package: %s\n' "$ccx"

# 2) Validate the prebuilt production manifest BEFORE touching the install dir
#    (parity with the Windows installer's v5/host-object check).
if [ ! -f manifest.prod.json ]; then
  printf '  [X] manifest.prod.json is missing from this folder.\n'
  exit 1
fi
if ! grep -q '"manifestVersion": 5' manifest.prod.json; then
  printf '  [X] manifest.prod.json is not a production (manifestVersion 5) manifest.\n'
  exit 1
fi
if ! grep -q '"host": {' manifest.prod.json; then
  printf '  [X] manifest.prod.json is not a production (host object) manifest.\n'
  exit 1
fi

# 3) Extract the .ccx (zip). Use -o to overwrite; unzip is present on stock macOS.
tmp=$(mktemp -d "${TMPDIR:-/tmp}/rasgo-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
if ! unzip -oq "$ccx" -d "$tmp"; then
  printf '  [X] Failed to extract %s\n' "$ccx"
  exit 1
fi
for f in index.html main.js manifest.json; do
  if [ ! -f "$tmp/$f" ]; then
    printf '  [X] Package is missing %s\n' "$f"
    exit 1
  fi
done

# 4) Photoshop running? Offer a clean quit (interactive only, never forced).
ps_was_running=0
quit_ps=0
if pgrep -x Photoshop >/dev/null 2>&1; then
  ps_was_running=1
  printf '  Photoshop is currently running.\n'
  if ask 'Save your work, then quit Photoshop now so the plugin installs cleanly?'; then
    printf '  Quitting Photoshop (wait up to 30s)...\n'
    osascript -e 'tell application id "com.adobe.Photoshop" to quit' >/dev/null 2>&1 || true
    i=0
    while pgrep -x Photoshop >/dev/null 2>&1 && [ "$i" -lt 15 ]; do
      sleep 2
      i=$((i + 1))
    done
    if pgrep -x Photoshop >/dev/null 2>&1; then
      printf '  [!] Photoshop is still running. Installing anyway; quit it manually before\n'
      printf '      starting PS again so the new version is loaded cleanly.\n'
    else
      quit_ps=1
      printf '  Photoshop closed.\n'
    fi
  else
    printf '  Keeping Photoshop running. The new files load on its NEXT launch;\n'
    printf '  restart Photoshop after this install.\n'
  fi
fi

# 5) Target = PS user fallback plugin folder
base="${RASGO_UXP_BASE:-$HOME/Library/Application Support/Adobe/UXP}"
pid="${RASGO_PLUGIN_ID:-com.rasgo.canvas.psplugin}"
dest="$base/Plugins/External/$pid"
cache="$base/PluginsInfo/v1/PS.json"
printf '  Install to: %s\n' "$dest"

# 6) Replace install
rm -rf "$dest"
mkdir -p "$dest"
cp "$tmp/index.html" "$dest/index.html"
cp "$tmp/main.js" "$dest/main.js"
cp manifest.prod.json "$dest/manifest.json"

# Make the launcher executable if the user prefers double-click later.
# Not required for "bash install-plugin.sh"; harmless if chmod fails.
chmod +x install-plugin.sh install-plugin.command 2>/dev/null || true

# 7) Delete the plugin info cache so PS rescans next launch
cache_existed=0
if [ -f "$cache" ]; then
  cache_existed=1
  rm -f "$cache"
  printf '  Cleared old plugin cache (PS will rescan on next start)\n'
fi

# 8) Install the cache watchdog LaunchAgent (current user, no admin).
#    Cadence parity with Windows: RunAtLoad (login) + StartInterval 60s.
#    It deletes the UXP scan cache ONLY when Photoshop is NOT running, so the
#    "plugin disappears after restart" cache bug can never recur. Failure to
#    register must NOT block the plugin installation itself.
watchdog_src="rasgo-cache-watchdog.sh"
watchdog_dst="$dest/rasgo-cache-watchdog.sh"
plist="$HOME/Library/LaunchAgents/com.rasgo.canvas.plugin-watchdog.plist"
if [ -f "$watchdog_src" ]; then
  cp "$watchdog_src" "$watchdog_dst"
  chmod +x "$watchdog_dst" 2>/dev/null || true
  mkdir -p "$HOME/Library/LaunchAgents" 2>/dev/null || true
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.rasgo.canvas.plugin-watchdog</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$watchdog_dst</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
</dict>
</plist>
PLIST
  launchctl unload "$plist" 2>/dev/null || true
  if launchctl load "$plist" 2>/dev/null; then
    printf '  Watchdog LaunchAgent installed (at login + every 60s, clears the UXP\n'
    printf '  cache and applies staged updates only while Photoshop is closed)\n'
  else
    printf '  [!] Watchdog LaunchAgent registration failed (the plugin itself is fine). If the plugin\n'
    printf '      ever disappears after a restart, re-run this installer or delete while Photoshop is closed:\n'
    printf '      %s\n' "$cache"
  fi
else
  printf '  [!] rasgo-cache-watchdog.sh missing from package; watchdog not installed.\n'
fi

# 9) Checksum: byte-compare every installed file against the package.
sum_ok=1
cmp -s "$tmp/index.html" "$dest/index.html" || sum_ok=0
cmp -s "$tmp/main.js" "$dest/main.js" || sum_ok=0
cmp -s manifest.prod.json "$dest/manifest.json" || sum_ok=0

# 10) Self-check
ok=1
for f in index.html main.js manifest.json; do
  [ -f "$dest/$f" ] || ok=0
done
[ "$sum_ok" -eq 1 ] || ok=0

printf '\n'
if [ "$ok" -eq 1 ]; then
  printf '  [OK] Installed Rasgo Canvas PS plugin\n'
  printf '\n'
  printf '  Next steps:\n'
  printf '    1. Quit Photoshop completely (Cmd+Q) if it is running\n'
  printf '    2. Open Photoshop again\n'
  printf '    3. Menu Plug-ins -> Rasgo Canvas panel (or Window > Extensions)\n'
  printf '\n'
  printf '  --- Diagnostics (send a screenshot of this block back if PS does not show the plugin) ---\n'
  printf '  plugin dir      : %s\n' "$dest"
  printf '  files installed : %s\n' "$(ls -1 "$dest" | tr '\n' ' ')"
  printf '  manifest version: %s\n' "$(grep -o '"manifestVersion"[^,]*' "$dest/manifest.json" | head -n 1)"
  printf '  host is object  : %s\n' "$(grep -q '"host": {' "$dest/manifest.json" && printf yes || printf no)"
  printf '  plugin version  : %s\n' "$(grep -o '"version"[^,]*' "$dest/manifest.json" | head -n 1)"
  printf '  checksum match  : %s\n' "$([ "$sum_ok" -eq 1 ] && printf yes || printf no)"
  printf '  sha256 main.js  : %s\n' "$(shasum -a 256 "$dest/main.js" 2>/dev/null | cut -d ' ' -f1)"
  printf '  minVersion      : %s\n' "$(grep -o '"minVersion"[^,]*' "$dest/manifest.json" | head -n 1)"
  printf '  cache path      : %s\n' "$cache"
  printf '  cache was there : %s\n' "$([ "$cache_existed" -eq 1 ] && printf yes || printf no)"
  printf '  cache now gone  : %s\n' "$([ ! -f "$cache" ] && printf yes || printf no)"
  printf '  watchdog plist  : %s (login + every 60s)\n' "$plist"
  printf '  PS version      : %s\n' "$(defaults read /Applications/Adobe*/Adobe\ Photoshop*/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || printf 'unknown: check Photoshop > About')"
  printf '  quarantine attr : %s\n' "$(xattr -p com.apple.quarantine install-plugin.command 2>/dev/null || printf 'none')"
  printf '  ------------------------------------------------------------------\n'
  printf '\n'
  printf '  To upgrade: put the new .ccx here and run this script again.\n'
  printf '  Writes only to your user Library folder; no admin rights needed.\n'
  if [ "$quit_ps" -eq 1 ]; then
    if ask 'Relaunch Photoshop now?'; then
      open -b com.adobe.Photoshop >/dev/null 2>&1 || true
      printf '  Photoshop relaunched.\n'
    fi
  fi
  exit 0
else
  printf '  [X] Self-check failed. Please send the text above to support.\n'
  exit 1
fi
