# Builds the self-contained one-file installer: <project>\RLlive.bat
# and syncs the installed copy in %LOCALAPPDATA%\RLLive (if present), so
# the shareable file and the local install always match the source files.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File build\build.ps1
#
# Run this after EVERY change to server.js / public\index.html / test-boost.js
# / README.md.
#
# The .bat is a trampoline: everything between __PS__ and __ENDPS__ is a
# plain PowerShell installer, everything after __PAYLOAD__ is the tracker
# itself as base64 lines of "relative/path=BASE64".

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path   # ...\rl-tracker\build
$proj = Split-Path -Parent $here                          # ...\rl-tracker
$body = Join-Path $here 'setup-body.bat'
$out  = Join-Path $proj 'RLlive.bat'

$payload = @(
  @{ rel = 'server.js';           src = (Join-Path $proj 'server.js') },
  @{ rel = 'public/index.html';   src = (Join-Path $proj 'public\index.html') },
  @{ rel = 'test-boost.js';       src = (Join-Path $proj 'test-boost.js') },
  @{ rel = 'README.md';           src = (Join-Path $proj 'README.md') }
)

foreach ($p in $payload) {
  if (-not (Test-Path $p.src)) { throw ('missing payload file: ' + $p.src) }
}

$lines = New-Object System.Collections.Generic.List[string]
foreach ($l in [IO.File]::ReadAllLines($body)) { $lines.Add($l) }

foreach ($marker in @('__PS__', '__ENDPS__', '__PAYLOAD__')) {
  $hits = @($lines | Where-Object { $_ -eq $marker })
  if ($hits.Count -ne 1) { throw ('marker ' + $marker + ' found ' + $hits.Count + 'x in setup-body.bat (need exactly 1)') }
}

$lines.Add('__PAYLOAD__')
foreach ($p in $payload) {
  $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($p.src))
  $lines.Add($p.rel + '=' + $b64)
}

[IO.File]::WriteAllLines($out, $lines)

$size = (Get-Item $out).Length
Write-Host ('built: ' + $out) -ForegroundColor Green
Write-Host ('  ' + $payload.Count + ' files embedded, ' + [math]::Round($size / 1KB) + ' KB total')
foreach ($p in $payload) {
  $kb = [math]::Round((Get-Item $p.src).Length / 1KB, 1)
  Write-Host ('  - ' + $p.rel + ' (' + $kb + ' KB)')
}

# --------------------------------------------- sync the installed local copy
$installed = Join-Path $env:LOCALAPPDATA 'RLLive'
if (Test-Path (Join-Path $installed 'server.js')) {
  $changed = @()
  foreach ($p in $payload) {
    $dst = Join-Path $installed ($p.rel -replace '/', [IO.Path]::DirectorySeparatorChar)
    $dir = Split-Path $dst -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $need = $true
    if (Test-Path $dst) {
      $need = (Get-FileHash $p.src).Hash -ne (Get-FileHash $dst).Hash
    }
    if ($need) { Copy-Item -Path $p.src -Destination $dst -Force; $changed += $p.rel }
  }
  if ($changed.Count -eq 0) {
    Write-Host ('installed copy already current: ' + $installed) -ForegroundColor DarkGray
  } else {
    Write-Host ('installed copy updated (' + ($changed -join ', ') + ')') -ForegroundColor Green
    if ($changed -contains 'server.js') {
      $running = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like ('*' + $installed + '\server.js*') })
      if ($running.Count -gt 0) {
        if (Get-Process RocketLeague -ErrorAction SilentlyContinue) {
          Write-Host '  Rocket League is running: server.js takes effect at next login (index.html edits are already live)' -ForegroundColor Yellow
        } else {
          $running | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
          Start-Sleep -Milliseconds 500
          $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = 'wscript.exe "' + (Join-Path $installed 'start-hidden.vbs') + '"' }
          if ($r.ReturnValue -eq 0) { Write-Host '  installed tracker restarted with the new code' -ForegroundColor Green }
          else { Write-Host ('  restart failed (code ' + $r.ReturnValue + ') - start it at next login') -ForegroundColor Yellow }
        }
      }
    }
  }
}
