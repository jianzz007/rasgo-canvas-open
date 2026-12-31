# Rasgo Canvas PS plugin - one-click installer (no UDT / no Creative Cloud / no admin).
#
# IMPORTANT: this file must stay pure ASCII. A GBK console mis-decodes non-ASCII
# bytes in a .ps1 file (PowerShell 5.1 reads UTF-8 without BOM as ANSI), which
# corrupts the script and breaks the run on some machines. English only.
#
# How it works (verified on Photoshop 2026 / 27.1.0, 2026-11-18):
#   Photoshop scans user fallback plugins at:
#     %APPDATA%\Adobe\UXP\Plugins\External\<plugin id>\
#   Dropping the plugin source there makes PS load it on next launch:
#     "Number of plugins added from user's fallback: 1" in UXPLogs.
#   This path does not go through Creative Cloud .ccx import, so it works on
#   offline / non-CC Photoshop installs.
#
#   Two blockers are handled here:
#   1) The .ccx holds a DEV manifest (host is an array, manifestVersion 4), but
#      production install requires host to be an OBJECT (3P plugin), otherwise
#      PS logs "Expected the host attribute to be an object for the 3P Plugin".
#      This script rewrites the manifest into production form.
#   2) PS caches the scan result in %APPDATA%\Adobe\UXP\PluginsInfo\v1\PS.json
#      and then stops scanning fallback folders. This script deletes that cache
#      so PS rescans on next launch.
#
# Idempotent: running again overwrites. To upgrade, put the new .ccx in the same
# folder and run this script once more. No admin rights needed.

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host ''
Write-Host '  Rasgo Canvas PS plugin - one-click installer' -ForegroundColor Cyan
Write-Host '  -------------------------------------------' -ForegroundColor DarkGray

# 1) Find the newest .ccx in this folder
$ccx = Get-ChildItem -LiteralPath $scriptDir -Filter 'rasgo-canvas-ps-plugin-*.ccx' -File |
       Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $ccx) {
    Write-Host '  [X] No package found: rasgo-canvas-ps-plugin-*.ccx' -ForegroundColor Red
    Write-Host '      Keep the .ccx and this script in the same folder.' -ForegroundColor Yellow
    exit 1
}
Write-Host "  Package: $($ccx.Name)  ($($ccx.Length) bytes)"

# 2) Extract (.ccx is a zip; Expand-Archive needs a .zip extension, so use .NET)
$tmp = Join-Path $env:TEMP ('rasgo-install-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($ccx.FullName, $tmp)
} catch {
    Write-Host "  [X] Extract failed: $($_.Exception.Message)" -ForegroundColor Red
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    exit 1
}

$srcManifest = Join-Path $tmp 'manifest.json'
if (-not (Test-Path $srcManifest)) {
    Write-Host '  [X] manifest.json missing inside the package' -ForegroundColor Red
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    exit 1
}
$manifest = Get-Content -LiteralPath $srcManifest -Raw -Encoding UTF8 | ConvertFrom-Json

# 3) Target = PS user fallback plugin folder
$pluginId = $manifest.id
$dest = Join-Path $env:APPDATA "Adobe\UXP\Plugins\External\$pluginId"
Write-Host "  Install to: $dest"

# 4) Replace install
if (Test-Path $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
foreach ($name in @('index.html', 'main.js')) {
    $f = Join-Path $tmp $name
    if (-not (Test-Path $f)) {
        Write-Host "  [X] Package is missing $name" -ForegroundColor Red
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
        exit 1
    }
    Copy-Item -LiteralPath $f -Destination (Join-Path $dest $name) -Force
}

# 5) Production manifest. Prefer the prebuilt manifest.prod.json shipped beside this
#    script (the macOS installer uses the same file), so BOTH platforms install a
#    byte-identical manifest. Fall back to generating it from the dev manifest for
#    older packages that do not include manifest.prod.json.
$prodSrc = Join-Path $scriptDir 'manifest.prod.json'
if (Test-Path -LiteralPath $prodSrc) {
    Copy-Item -LiteralPath $prodSrc -Destination (Join-Path $dest 'manifest.json') -Force
    $pre = Get-Content -LiteralPath (Join-Path $dest 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pre.host -is [System.Array] -or $pre.manifestVersion -ne 5) {
        Write-Host '  [X] manifest.prod.json is not a production (v5, host-object) manifest' -ForegroundColor Red
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
        exit 1
    }
} else {
    $hosts = @($manifest.host)
    $h0 = $hosts[0]
    $domains = @('http://localhost:3230', 'http://127.0.0.1:3230', 'https://rasgoai.top', 'https://www.rasgoai.top')
    if ($h0.requiredPermissions -and $h0.requiredPermissions.network -and $h0.requiredPermissions.network.domains) {
        $domains = @($h0.requiredPermissions.network.domains) + $domains | Select-Object -Unique
    }
    $prod = [ordered]@{
        id                  = $manifest.id
        name                = $manifest.name
        version             = $manifest.version
        main                = $manifest.main
        manifestVersion     = 5
        host                = [ordered]@{
            app        = $h0.app
            minVersion = '23.3.0'
            data       = [ordered]@{ apiVersion = 2 }
        }
        requiredPermissions = [ordered]@{
            network         = [ordered]@{ domains = @($domains) }
            localFileSystem = 'request'
        }
        entrypoints         = @($manifest.entrypoints)
    }
    $prodJson = $prod | ConvertTo-Json -Depth 12
    [System.IO.File]::WriteAllText((Join-Path $dest 'manifest.json'), $prodJson, (New-Object System.Text.UTF8Encoding($false)))
}

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue

# 6) Delete the plugin info cache so PS rescans fallback folders next launch
$cache = Join-Path $env:APPDATA 'Adobe\UXP\PluginsInfo\v1\PS.json'
if (Test-Path $cache) {
    Remove-Item -LiteralPath $cache -Force
    Write-Host '  Cleared old plugin cache (PS will rescan on next start)'
}

# 6.5) Register the cache watchdog Scheduled Task (current user, no admin).
#      It deletes the UXP scan cache ONLY when Photoshop is NOT running, so the
#      "plugin disappears after restart" cache bug can never recur. Failure to
#      register must NOT block the plugin installation itself.
#      The task runs powershell.exe THROUGH a wscript .vbs launcher: wscript has
#      no console window, so the every-minute tick never flashes a PowerShell
#      window (verified 2026-11-19: -WindowStyle Hidden alone still flashes, the
#      console is allocated before it is hidden). ASCII only.
$watchdogSrc = Join-Path $scriptDir 'rasgo-cache-watchdog.ps1'
if (Test-Path -LiteralPath $watchdogSrc) {
    $watchdogDst = Join-Path $dest 'rasgo-cache-watchdog.ps1'
    Copy-Item -LiteralPath $watchdogSrc -Destination $watchdogDst -Force
    $launcherDst = Join-Path $dest 'rasgo-cache-watchdog-launcher.vbs'
    $launcherVbs = @"
' Rasgo Canvas plugin cache watchdog - invisible launcher.
' wscript has no console window, so the every-minute Scheduled Task no longer
' flashes a PowerShell window. ASCII only.
Set sh = CreateObject("WScript.Shell")
ps = sh.ExpandEnvironmentStrings("%APPDATA%\Adobe\UXP\Plugins\External\$pluginId\rasgo-cache-watchdog.ps1")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps & """", 0, False
"@
    [System.IO.File]::WriteAllText($launcherDst, $launcherVbs, (New-Object System.Text.UTF8Encoding($false)))
    $taskName = 'RasgoCanvasPluginCacheWatchdog'
    $taskArgs = "//B //NoLogo `"$launcherDst`""
    $registered = $false
    try {
        # Two triggers: at logon, and every 1 minute. The every-minute tick closes the
        # "restart Photoshop without re-login" gap; the Photoshop-process guard makes
        # the tick a no-op while Photoshop runs.
        $logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        $tick  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1)
        $tick.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)).Repetition
        $action  = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $taskArgs
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($logon, $tick) -Force -ErrorAction Stop | Out-Null
        $registered = $true
    } catch {
        try {
            schtasks /Create /F /TN $taskName /SC MINUTE /MO 1 /TR "wscript.exe $taskArgs" | Out-Null
            $registered = $true
        } catch { }
    }
    if ($registered) {
        Write-Host '  Watchdog task registered (wscript launcher: no window flash, clears UXP cache at logon + every minute while Photoshop is closed)'
    } else {
        Write-Host '  [!] Watchdog task registration failed (the plugin itself is fine). If the plugin' -ForegroundColor Yellow
        Write-Host '      ever disappears after a restart, re-run this installer or delete' -ForegroundColor Yellow
        Write-Host '      %APPDATA%\Adobe\UXP\PluginsInfo\v1\PS.json manually while Photoshop is closed.' -ForegroundColor Yellow
    }
} else {
    Write-Host '  [!] rasgo-cache-watchdog.ps1 missing from package; watchdog not registered.' -ForegroundColor Yellow
}

# 7) Self-check
$ok = $true
foreach ($name in @('index.html', 'main.js', 'manifest.json')) {
    if (-not (Test-Path (Join-Path $dest $name))) { $ok = $false }
}
$installed = Get-Content -LiteralPath (Join-Path $dest 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($installed.host -is [System.Array]) { $ok = $false }

Write-Host ''
if ($ok) {
    # Do not echo $installed.name here: the manifest inside the .ccx contains a
    # Chinese plugin name, which renders as mojibake on a GBK console. The script
    # itself stays pure ASCII, so print a fixed English label instead.
    Write-Host "  [OK] Installed Rasgo Canvas PS plugin v$($installed.version)" -ForegroundColor Green
    Write-Host ''
    Write-Host '  Next steps:' -ForegroundColor Cyan
    Write-Host '    1. Quit Photoshop completely (not just minimize)'
    Write-Host '    2. Open Photoshop again'
    Write-Host '    3. Menu Plug-ins -> Rasgo Canvas panel'
    Write-Host ''
    Write-Host '  To upgrade: put the new .ccx here and run this script again.' -ForegroundColor DarkGray
    Write-Host '  Writes only to your user folder; no admin rights, no changes to the PS install.' -ForegroundColor DarkGray
    exit 0
} else {
    Write-Host '  [X] Self-check failed. Please send the text above to support.' -ForegroundColor Red
    exit 1
}
