#!/bin/sh
# Rasgo Canvas PS plugin update applier + cache watchdog (macOS).
#
# Installed as a LaunchAgent by install-plugin.sh (label:
# com.rasgo.canvas.plugin-watchdog). Photoshop-running guard first:
#   - Photoshop running  -> exit, touch nothing.
#   - Photoshop closed   -> two duties:
#     1) delete the UXP scan cache (PS.json) UNCONDITIONALLY: a cache file that
#        exists (even {"plugins":[]}) makes PS skip the fallback-folder scan
#        entirely ("Zero plugins found in user's PluginsInfo file"), which is
#        what makes the plugin "disappear"; a MISSING cache makes PS rescan.
#     2) if a staged update exists (rasgo-update-stage-staged.json in the
#        PluginData root), apply it: copy the three staged files into the
#        install dir and leave rasgo-update-stage-applied.json for the plugin
#        to read at next launch.
#
# IMPORTANT: pure ASCII only. Do not add non-ASCII text here.

if pgrep -x Photoshop >/dev/null 2>&1; then
  exit 0
fi
cache="$HOME/Library/Application Support/Adobe/UXP/PluginsInfo/v1/PS.json"
if [ -f "$cache" ]; then
  rm -f "$cache"
fi
dataRoot=$(ls -d "$HOME/Library/Application Support/Adobe/UXP/PluginsStorage/PHSP/"*/External/com.rasgo.canvas.psplugin/PluginData 2>/dev/null | head -n 1)
if [ -n "$dataRoot" ] && [ -f "$dataRoot/rasgo-update-stage-staged.json" ]; then
  dest="$HOME/Library/Application Support/Adobe/UXP/Plugins/External/com.rasgo.canvas.psplugin"
  mkdir -p "$dest" 2>/dev/null || true
  ok=1
  for f in main.js index.html manifest.json; do
    if [ -f "$dataRoot/rasgo-update-stage-$f" ]; then
      cp "$dataRoot/rasgo-update-stage-$f" "$dest/$f" || ok=0
    else
      ok=0
    fi
  done
  if [ "$ok" -eq 1 ]; then
    ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$dataRoot/rasgo-update-stage-staged.json" | head -n 1)
    printf '{"version": "%s"}' "$ver" > "$dataRoot/rasgo-update-stage-applied.json" 2>/dev/null || true
    rm -f "$dataRoot/rasgo-update-stage-staged.json"
  fi
fi
exit 0
