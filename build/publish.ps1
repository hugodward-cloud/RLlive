# Publishes an RLlive update as a GitHub release.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File build\publish.ps1 -Version 1.1.0
#
# What it does:
#   1. Bumps VERSION in server.js to the given version (if different).
#   2. Stages the two runtime files (server.js, public\index.html) + a
#      SHA256SUMS.txt manifest in the format the in-app updater verifies.
#   3. Commits, tags v<version>, pushes.
#   4. Creates the GitHub release with those three assets attached.
#
# The app downloads ONLY those two files on update - history.json and
# settings.json are never part of a release.

param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Notes = ''
)

$ErrorActionPreference = 'Stop'

$gh  = Join-Path $env:LOCALAPPDATA 'Programs\gh\bin\gh.exe'
$git = Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe'
if (-not (Test-Path $gh))  { throw 'gh CLI not found - install it first' }
if (-not (Test-Path $git)) { throw 'git not found - install it first' }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path   # ...\rl-tracker\build
$proj = Split-Path -Parent $here                          # ...\rl-tracker
$server = Join-Path $proj 'server.js'
$index  = Join-Path $proj 'public\index.html'

if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Version must look like 1.2.3' }
$tag = 'v' + $Version

# ---- 1. bump VERSION in server.js (in place, keeps the rest byte-identical)
$src = [IO.File]::ReadAllText($server)
$src2 = [regex]::Replace($src, "const VERSION = '[^']+';", "const VERSION = '$Version';", 1)
if ($src2 -eq $src -and $src -notmatch [regex]::Escape("const VERSION = '$Version';")) {
  throw 'VERSION constant not found in server.js'
}
[IO.File]::WriteAllText($server, $src2)
Write-Host "VERSION -> $Version" -ForegroundColor Green

# ---- 2. stage: two runtime files + checksum manifest (the exact format
#         server.js's /update/apply parses: "<sha256>  <filename>")
$stage = Join-Path $env:TEMP ('rllive-publish-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
Copy-Item $server (Join-Path $stage 'server.js')
Copy-Item $index  (Join-Path $stage 'index.html')

$sums = foreach ($f in @('server.js', 'index.html')) {
  $h = (Get-FileHash (Join-Path $stage $f) -Algorithm SHA256).Hash.ToLower()
  "$h  $f"
}
[IO.File]::WriteAllLines((Join-Path $stage 'SHA256SUMS.txt'), $sums)
Write-Host 'staged: server.js, index.html, SHA256SUMS.txt' -ForegroundColor DarkGray

# ---- 3. commit + tag + push
# Push over an HTTPS URL carrying a fresh gh token: MinGit's credential
# helper (GCM) blocks on a GUI dialog here and this gh build has no
# `git-credential` subcommand, so we authenticate per-push instead.
$tok = (& $gh auth token).Trim()
if (-not $tok) { throw 'gh is not authenticated - run gh auth login first' }
$authUrl = "https://x-access-token:$tok@github.com/hugodward-cloud/RLlive.git"
Push-Location $proj
try {
  & $git add server.js public/index.html README.md test-boost.js
  & $git commit -m "RLlive $Version" -q
  & $git tag $tag -f -a -m "RLlive $Version"
  $prev = $env:GIT_TERMINAL_PROMPT; $env:GIT_TERMINAL_PROMPT = '0'
  $prevEap = $ErrorActionPreference
  try {
    # git reports progress on stderr; with EAP=Stop a `2>&1` redirect turns
    # even "Everything up-to-date" into a terminating error - relax it here.
    $ErrorActionPreference = 'Continue'
    & $git push $authUrl main 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'git push failed' }
    & $git push $authUrl "refs/tags/$tag" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'git push of tag failed' }
  } finally { $env:GIT_TERMINAL_PROMPT = $prev; $ErrorActionPreference = $prevEap }
} finally { Pop-Location }

# ---- 4. release with the three assets
if (-not $Notes) {
  $Notes = "RLlive $Version - in-app update. Downloads and verifies only server.js and index.html; your match history and settings are untouched."
}
& $gh release create $tag `
  (Join-Path $stage 'server.js') `
  (Join-Path $stage 'index.html') `
  (Join-Path $stage 'SHA256SUMS.txt') `
  --repo hugodward-cloud/RLlive `
  --title "RLlive $Version" `
  --notes $Notes

if ($LASTEXITCODE -ne 0) { throw 'gh release create failed' }
Remove-Item $stage -Recurse -Force
Write-Host "released: $tag -> github.com/hugodward-cloud/RLlive/releases/tag/$tag" -ForegroundColor Green
