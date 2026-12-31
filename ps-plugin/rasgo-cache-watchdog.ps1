# Rasgo Canvas PS plugin update applier + cache watchdog.
#
# Runs from a logon+every-minute Scheduled Task (name: RasgoCanvasPluginCacheWatchdog,
# registered by install-plugin.ps1). Photoshop-running guard first:
#   - Photoshop running  -> exit, touch nothing.
#   - Photoshop closed   -> two duties:
#     1) delete the UXP scan cache (PS.json) UNCONDITIONALLY: a cache file that
#        exists (even {"plugins":[]}) makes PS skip the fallback-folder scan
#        entirely ("Zero plugins found in user's PluginsInfo file"), which is
#        what makes the plugin "disappear"; a MISSING cache makes PS rescan.
#     2) if a staged update exists (rasgo-update-stage-staged.json written by
#        the plugin's auto-update into the PluginData root), apply it: copy the
#        three staged files into the install dir and leave
#        rasgo-update-stage-applied.json for the plugin to read at next launch.
#
# IMPORTANT: this file must stay pure ASCII (same reason as install-plugin.ps1).

$proc = Get-Process -Name 'Photoshop' -ErrorAction SilentlyContinue
if ($proc) { exit 0 }

$cache = "$env:APPDATA\Adobe\UXP\PluginsInfo\v1\PS.json"
if (Test-Path -LiteralPath $cache) {
    Remove-Item -LiteralPath $cache -Force -ErrorAction SilentlyContinue
}

$staged = Get-Item -Path "$env:APPDATA\Adobe\UXP\PluginsStorage\PHSP\*\External\com.rasgo.canvas.psplugin\PluginData\rasgo-update-stage-staged.json" -ErrorAction SilentlyContinue | Select-Object -First 1
if ($staged) {
    $dataRoot = $staged.DirectoryName
    $pluginDir = "$env:APPDATA\Adobe\UXP\Plugins\External\com.rasgo.canvas.psplugin"
    $ok = $true
    foreach ($name in @('main.js', 'index.html', 'manifest.json')) {
        try {
            Copy-Item -LiteralPath (Join-Path $dataRoot ('rasgo-update-stage-' + $name)) -Destination (Join-Path $pluginDir $name) -Force -ErrorAction Stop
        } catch {
            $ok = $false
        }
    }
    if ($ok) {
        try {
            $ver = (Get-Content -LiteralPath $staged.FullName -Raw -Encoding UTF8 | ConvertFrom-Json).version
            [System.IO.File]::WriteAllText((Join-Path $dataRoot 'rasgo-update-stage-applied.json'), '{"version": "' + $ver + '"}')
        } catch { }
        Remove-Item -LiteralPath $staged.FullName -Force -ErrorAction SilentlyContinue
    }
}
exit 0
