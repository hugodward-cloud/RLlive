@echo off
setlocal EnableExtensions
set "SELF=%~f0"
set "PS1=%TEMP%\rllive-setup.ps1"
powershell -NoProfile -Command "$t=[IO.File]::ReadAllText('%SELF%'); $a=[regex]::Match($t,'(?m)^__PS__\r?$'); $b=[regex]::Match($t,'(?m)^__ENDPS__\r?$'); if(-not $a.Success -or -not $b.Success){exit 1}; [IO.File]::WriteAllText('%PS1%', $t.Substring($a.Index+$a.Length, $b.Index-$a.Index-$a.Length))"
if errorlevel 1 (
  echo Could not read the embedded installer - the download may be corrupted.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -SelfPath "%SELF%"
set "RC=%ERRORLEVEL%"
del "%PS1%" >nul 2>&1
if not "%RC%"=="0" pause
exit /b %RC%
__PS__
param([string]$SelfPath)

# RLlive one-file installer.
# Everything below __PS__ is plain Windows PowerShell 5.1 (ASCII only).
# RLLIVE_HOME overrides the install folder; RLLIVE_TEST=1 is a dry run
# that skips the registry, the game config and the launch step.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$TestMode = ($env:RLLIVE_TEST -eq '1')
$DEST = if ($env:RLLIVE_HOME) { $env:RLLIVE_HOME } else { Join-Path $env:LOCALAPPDATA 'RLLive' }

function Say([string]$m, [string]$c = 'Gray') { Write-Host $m -ForegroundColor $c }
function OK([string]$m) { Say ('  [ok] ' + $m) 'Green' }
function Warn([string]$m) { Say ('  [!!] ' + $m) 'Yellow' }

if (-not $SelfPath -or -not (Test-Path $SelfPath)) { Say 'Installer could not find its own file.' 'Red'; exit 1 }

Say '=== RLlive installer ===' 'Cyan'
Say ('Install folder: ' + $DEST)
if ($TestMode) { Say 'TEST MODE: registry, game config and launch are skipped.' 'Magenta' }

# ------------------------------------------------------------ 1. payload
$text = [IO.File]::ReadAllText($SelfPath)
$m = [regex]::Match($text, '(?m)^__PAYLOAD__\r?$')
if (-not $m.Success) { Say 'Embedded payload marker missing - corrupted download.' 'Red'; exit 1 }
$files = @{}
foreach ($line in ($text.Substring($m.Index + $m.Length) -split "`r?`n")) {
  if ($line.Length -lt 3) { continue }
  $eq = $line.IndexOf('=')
  if ($eq -lt 1) { continue }
  try { $files[$line.Substring(0, $eq)] = [Convert]::FromBase64String($line.Substring($eq + 1)) } catch { }
}
if ($files.Count -lt 2) { Say 'Could not decode the embedded files - corrupted download.' 'Red'; exit 1 }
foreach ($k in @($files.Keys)) {
  $rel = $k -replace '/', [IO.Path]::DirectorySeparatorChar
  $out = Join-Path $DEST $rel
  New-Item -ItemType Directory -Force -Path (Split-Path $out -Parent) | Out-Null
  [IO.File]::WriteAllBytes($out, $files[$k])
}
OK ('wrote ' + $files.Count + ' file(s): ' + ((@($files.Keys | Sort-Object) -join ', ')))

# ------------------------------------------------------------ 2. Node.js
$node = $null
$portable = Join-Path $DEST 'node\node.exe'
if (Test-Path $portable) {
  $node = $portable
  OK 'using the bundled portable Node.js'
} else {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    $ver = ''
    try { $ver = [string](& $cmd.Source -v 2>$null | Select-Object -First 1) } catch { }
    $maj = 0
    $digits = ($ver -replace '[^0-9.]', '') -split '\.'
    if ($digits.Count -gt 0) { [void][int]::TryParse($digits[0], [ref]$maj) }
    if ($maj -ge 18) { $node = $cmd.Source; OK ('using Node.js ' + $ver + ' found on PATH') }
    else { Warn ('Node.js on PATH is too old or broken (' + $ver + ') - fetching a portable copy') }
  }
}
if (-not $node) {
  Say '  Node.js not found - downloading a portable copy (one time, about 30 MB)...' 'Yellow'
  try {
    $idx = (Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/latest-v22.x/').Content
    $zipName = [regex]::Match($idx, 'node-v[\d.]+-win-x64\.zip').Value
    if (-not $zipName) { throw 'could not determine the download file name' }
    $zip = Join-Path $env:TEMP $zipName
    Invoke-WebRequest -UseBasicParsing -Uri ('https://nodejs.org/dist/latest-v22.x/' + $zipName) -OutFile $zip
    $tmp = Join-Path $env:TEMP ('rl-node-' + [guid]::NewGuid().ToString('N'))
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $inner = (Get-ChildItem $tmp -Directory | Select-Object -First 1).FullName
    New-Item -ItemType Directory -Force -Path (Join-Path $DEST 'node') | Out-Null
    Copy-Item -Path (Join-Path $inner '*') -Destination (Join-Path $DEST 'node') -Recurse -Force
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    $node = $portable
    OK ('portable Node.js installed: ' + [string](& $node -v))
  } catch {
    Say ('Node.js download failed: ' + $_.Exception.Message) 'Red'
    Say '  Install Node.js 18 or newer from https://nodejs.org, then run this file again.' 'Yellow'
    exit 1
  }
}

# ------------------------------------------- 3. background launcher script
$vbsPath = Join-Path $DEST 'start-hidden.vbs'
$vbs = @(
  'Set sh = CreateObject("WScript.Shell")',
  'Set fso = CreateObject("Scripting.FileSystemObject")',
  'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
  'sh.CurrentDirectory = dir',
  ('sh.Run """" & "' + $node + '" & """ """ & dir & "\server.js""", 0, False')
) -join "`r`n"
[IO.File]::WriteAllText($vbsPath, $vbs + "`r`n")
OK 'wrote hidden background launcher'

# ------------------------------------- 4. Rocket League Stats API settings
function Find-RocketLeague {
  $found = @()
  # 1. Uninstall registry entries: the Epic launcher and Steam both record the
  #    game's InstallLocation there, including custom install folders.
  foreach ($rk in @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )) {
    try {
      Get-ItemProperty $rk -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'rocket\s*league' } | ForEach-Object {
        if ($_.InstallLocation) { $found += ([string]$_.InstallLocation).Trim() }
        else {
          $icon = ([string]$_.DisplayIcon) -replace ',\d+$', ''
          $cut = $icon.IndexOf('\Binaries\')
          if ($cut -gt 0) { $found += $icon.Substring(0, $cut) }
        }
      }
    } catch { }
  }
  # 2. Epic launcher manifests record custom install locations exactly.
  Get-ChildItem (Join-Path $env:ProgramData 'Epic\EpicGamesLauncher\Data\Manifests\*.item') -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $c = [IO.File]::ReadAllText($_.FullName)
      if ($c -match 'rocketleague' -and $c -match '"InstallLocation"\s*:\s*"([^"]+)"') { $found += $Matches[1] }
    } catch { }
  }
  # 3. Steam: registry plus libraryfolders.vdf (libraries can live on any drive).
  $roots = @()
  foreach ($rk in @('HKLM:\SOFTWARE\WOW6432Node\Valve\Steam', 'HKLM:\SOFTWARE\Valve\Steam', 'HKCU:\SOFTWARE\Valve\Steam')) {
    try { $p = (Get-ItemProperty $rk -ErrorAction Stop).InstallPath; if ($p) { $roots += $p } } catch { }
  }
  $roots += @("${env:ProgramFiles(x86)}\Steam", "$env:ProgramFiles\Steam")
  foreach ($s in $roots) {
    if (-not $s) { continue }
    $found += (Join-Path $s 'steamapps\common\rocketleague')
    $vf = Join-Path $s 'steamapps\libraryfolders.vdf'
    if (Test-Path $vf) {
      foreach ($mm in [regex]::Matches([IO.File]::ReadAllText($vf), '"path"\s*"([^"]+)"')) {
        $lib = $mm.Groups[1].Value -replace '\\\\', '\'
        $found += (Join-Path $lib 'steamapps\common\rocketleague')
      }
    }
  }
  $found += @("$env:ProgramFiles\Epic Games\rocketleague", "${env:ProgramFiles(x86)}\Epic Games\rocketleague", "$HOME\Epic Games\rocketleague")
  foreach ($f in $found) {
    if ($f -and (Test-Path (Join-Path $f 'TAGame\Config'))) { return $f }
  }
  return $null
}

function Patch-Ini([string]$path, [string]$section, [hashtable]$vals) {
  $lines = if (Test-Path $path) { [IO.File]::ReadAllLines($path) } else { @() }
  $out = New-Object System.Collections.Generic.List[string]
  $inTarget = $false
  $foundSection = $false
  $seen = @{}
  foreach ($l in $lines) {
    if ($l -match '^\s*\[(.+?)\]\s*$') {
      if ($inTarget) {
        foreach ($k in $vals.Keys) { if (-not $seen.ContainsKey($k)) { $out.Add($k + '=' + $vals[$k]) } }
        $inTarget = $false
      }
      $cur = $Matches[1].Trim()
      if ($cur -eq $section) { $inTarget = $true; $foundSection = $true; $seen = @{} }
      $out.Add($l)
      continue
    }
    if ($inTarget) {
      $k = ($l -split '=', 2)[0].Trim()
      if ($vals.ContainsKey($k)) { $out.Add($k + '=' + $vals[$k]); $seen[$k] = $true; continue }
    }
    $out.Add($l)
  }
  if ($inTarget) {
    foreach ($k in $vals.Keys) { if (-not $seen.ContainsKey($k)) { $out.Add($k + '=' + $vals[$k]) } }
  }
  if (-not $foundSection) {
    if ($out.Count -gt 0 -and $out[$out.Count - 1].Trim() -ne '') { $out.Add('') }
    $out.Add('[' + $section + ']')
    foreach ($k in $vals.Keys) { $out.Add($k + '=' + $vals[$k]) }
  }
  [IO.File]::WriteAllLines($path, $out)
}

if (-not $TestMode) {
  $rl = Find-RocketLeague
  if ($rl) {
    $cfgDir = Join-Path $rl 'TAGame\Config'
    # DefaultStatsAPI.ini is the file proven to work. An ALREADY existing
    # TAStatsAPI.ini wins in the game's config chain, so update that one
    # instead when present - but never create it (merge semantics unclear).
    $ini = Join-Path $cfgDir 'DefaultStatsAPI.ini'
    $ta = Join-Path $cfgDir 'TAStatsAPI.ini'
    if (Test-Path $ta) { $ini = $ta }
    $want = @{ PacketSendRate = '30'; Port = '49123'; WebPort = '49124' }
    try {
      Patch-Ini $ini 'TAGame.MatchStatsExporter_TA' $want
      OK ('Stats API enabled in ' + $ini)
      Warn 'restart Rocket League if it is running (the game reads this file only at launch)'
    } catch {
      Say ('Could not write ' + $ini + ': ' + $_.Exception.Message) 'Red'
      Warn 'right-click this file - Run as administrator - or edit it by hand:'
      Say ('  ' + $ini)
      Say '  [TAGame.MatchStatsExporter_TA]'
      Say '  PacketSendRate=30'
      Say '  Port=49123'
      Say '  WebPort=49124'
    }
  } else {
    Warn 'Rocket League install not found - enable the Stats API by hand:'
    Say '  edit <Rocket League>\TAGame\Config\DefaultStatsAPI.ini and add:'
    Say '  [TAGame.MatchStatsExporter_TA]'
    Say '  PacketSendRate=30'
    Say '  Port=49123'
    Say '  WebPort=49124'
  }
}

# ----------------------------------------------- 5. start at login (hidden)
if (-not $TestMode) {
  $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  New-Item -Path $runKey -Force | Out-Null
  Set-ItemProperty -Path $runKey -Name 'RLlive' -Value ('wscript.exe "' + $vbsPath + '"')
  OK 'starts automatically at login, hidden in the background'
}

# ------------------------------------------- 6. uninstaller for later use
$un = Join-Path $DEST 'Uninstall.bat'
$unLines = @(
  '@echo off',
  'reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "RLlive" /f >nul 2>&1',
  'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name=''node.exe''\" | Where-Object { $_.CommandLine -like ''*RLLive*server.js*'' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"',
  'echo Removed. This folder deletes itself in a few seconds - you can close this window.',
  'start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 8; Remove-Item -LiteralPath ''%~dp0'' -Recurse -Force -ErrorAction SilentlyContinue"'
)
[IO.File]::WriteAllLines($un, $unLines)
OK 'wrote Uninstall.bat'

# --------------------------------------------------- 7. start it right now
if ($TestMode) {
  Say 'TEST MODE: launch skipped.' 'Magenta'
} else {
  $up = [bool](Get-NetTCPConnection -LocalPort 49130 -State Listen -ErrorAction SilentlyContinue)
  if ($up) {
    OK 'tracker is already running'
  } else {
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'wscript.exe "' + $vbsPath + '"' }
    if ($r.ReturnValue -ne 0) { Warn ('could not start (code ' + $r.ReturnValue + ')') }
    for ($i = 0; $i -lt 20 -and -not $up; $i++) {
      Start-Sleep -Milliseconds 500
      $up = [bool](Get-NetTCPConnection -LocalPort 49130 -State Listen -ErrorAction SilentlyContinue)
    }
    if ($up) { OK 'tracker started in the background' }
    else { Warn ('startup failed - see ' + (Join-Path $DEST 'server.log')) }
  }
}

# ------------------------------------------------------------- 8. finish
Say ''
if ($TestMode) {
  Say 'TEST MODE complete - nothing was registered.' 'Magenta'
  exit 0
}
Say 'DONE - RLlive is installed.' 'Green'
Say '  - runs hidden in the background from now on' 'Cyan'
Say '  - opens the scoreboard fullscreen when Rocket League starts' 'Cyan'
Say '  - closes itself when the game exits' 'Cyan'
Say '  - Uninstall.bat in the install folder removes everything' 'Cyan'
Warn 'restart Rocket League now if it is running'
Say ''
Read-Host 'Press Enter to close'
exit 0
__ENDPS__
__PAYLOAD__
