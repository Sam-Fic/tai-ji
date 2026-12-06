# TaiJi one-line installer for Windows (PowerShell 5.1 compatible).
# Shipped as a release attachment on both mirrors. Release attachments are served
# as application/octet-stream, and PowerShell 5.1 hands octet-stream bodies back
# from Invoke-RestMethod as a byte array, so the documented invocation downloads
# the file first instead of `irm | iex`. The script itself still resolves and
# installs the latest release at run time. Invocation:
#   CN (GitCode; README pins the script URL to a release version):
#     Invoke-WebRequest "https://gitcode.com/qq_18433817/tai-ji/releases/download/v<X.Y.Z>/install.ps1" -OutFile install.ps1 -UseBasicParsing
#     powershell -ExecutionPolicy Bypass -File install.ps1
#   Global (GitHub, latest attachment):
#     Invoke-WebRequest "https://github.com/zhushanwen321/tai-ji/releases/latest/download/install.ps1" -OutFile install.ps1 -UseBasicParsing
#     powershell -ExecutionPolicy Bypass -File install.ps1 -Mirror github
# Offline tool modes (no network, no install; they run the same functions as the
# install flow):
#   install.ps1 -ResolveOnly -ManifestPath <manifest.json> -Os win32 -Arch x64
#   install.ps1 -VerifyOnly -Path <file> -Sha256 <expected>
#   install.ps1 -LatestTagOnly -ApiJsonPath <gitcode-releases-latest-api.json>
#   install.ps1 -PlanOnly -GitCodeManifest <manifest.json|down> -GitHubManifest <manifest.json|down> [-Mirror auto|gitcode|github] [-Arch x64|arm64]
# Notes: all output text is ASCII on purpose - a script file without BOM is read
# as ANSI by PS 5.1, and non-ASCII would garble on legacy code pages.
# The install flow fails by throwing (keeps the caller's session open and shows
# the reason); tool modes exit with a code because they are machine-invoked.

param(
    [string]$Version = '',
    [ValidateSet('auto', 'gitcode', 'github')][string]$Mirror = 'auto',
    [switch]$NoLaunch,
    [switch]$Silent,
    [switch]$ResolveOnly,
    [string]$ManifestPath = '',
    [switch]$LatestTagOnly,
    [string]$ApiJsonPath = '',
    [string]$Os = '',
    [string]$Arch = '',
    [switch]$VerifyOnly,
    [string]$Path = '',
    [string]$Sha256 = '',
    [switch]$PlanOnly,
    [string]$GitCodeManifest = '',
    [string]$GitHubManifest = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# PS 5.1 may not negotiate TLS 1.2 by default; gitcode/github require it.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$GitCodeBase = 'https://gitcode.com/qq_18433817/tai-ji/releases'
$GitHubBase = 'https://github.com/zhushanwen321/tai-ji/releases'
$ReleasePage = 'https://github.com/zhushanwen321/tai-ji/releases'
# gitcode has no "latest" attachment alias (releases/latest/download and
# raw/main both return an HTML page, not the file), so the latest version is
# resolved through the API and then fetched from the versioned asset URL.
$GitCodeApiLatest = 'https://gitcode.com/api/v5/repos/qq_18433817/tai-ji/releases/latest'

$script:UnsupportedPlatform = $false
# Empty = detect the host architecture; -PlanOnly tests set it explicitly.
$script:HostArch = ''

function Write-Fail([string]$Message) {
    [Console]::Error.WriteLine("ERROR: $Message")
    exit 1
}

# Install-flow failure: throw instead of exit, so a caller that ran the script in
# its own session keeps that session and sees the reason. With -File an unhandled
# throw still ends the process with a non-zero exit code.
function Stop-Install([string]$Message) {
    throw "TaiJi installer: $Message"
}

function Show-Usage {
    $text = @'
TaiJi installer (Windows)

Usage:
  powershell -ExecutionPolicy Bypass -File install.ps1 [-Version X.Y.Z] [-Mirror auto|gitcode|github] [-Silent] [-NoLaunch]

Offline tool modes (no network, no install):
  install.ps1 -ResolveOnly -ManifestPath <manifest.json> -Os win32 -Arch x64
      Prints: version=<v> asset=<file> sha256=<hex> size=<bytes>
  install.ps1 -VerifyOnly -Path <file> -Sha256 <expected>
      Exit 0 when the file hash matches, 1 otherwise.
  install.ps1 -LatestTagOnly -ApiJsonPath <api-json-file>
      Prints: version=X.Y.Z parsed from a GitCode releases/latest API JSON.
  install.ps1 -PlanOnly -GitCodeManifest <manifest.json|down> -GitHubManifest <manifest.json|down> [-Mirror auto|gitcode|github] [-Arch x64|arm64]
      Runs mirror selection on local manifest files ("down" = mirror unreachable).
      Prints: base=<mirror url> version=<v> asset=<file> sha256=<hex> size=<bytes>
'@
    [Console]::Error.WriteLine($text)
}

function Get-MirrorBase([string]$Name) {
    if ($Name -eq 'gitcode') { return $GitCodeBase }
    if ($Name -eq 'github') { return $GitHubBase }
    return $null
}

function Get-HostArch {
    if ($script:HostArch) { return $script:HostArch }
    # PROCESSOR_ARCHITEW6432 is set when a 32-bit PowerShell runs on 64-bit Windows.
    $envArch = $env:PROCESSOR_ARCHITEW6432
    if (-not $envArch) { $envArch = $env:PROCESSOR_ARCHITECTURE }
    if ($envArch -eq 'AMD64') { return 'x64' }
    if ($envArch -eq 'ARM64') { return 'arm64' }
    return 'unknown'
}

function Get-AssetName([string]$Ver, [string]$OsName, [string]$ArchName) {
    # Windows only ships an x64 NSIS installer; other combos have no package.
    if ($OsName -eq 'win32' -and $ArchName -eq 'x64') { return "TaiJi-$Ver-setup-x64.exe" }
    return $null
}

# Parse the manifest and select the current platform asset.
# Returns a hashtable on success, $null on failure (error already printed).
# Sets $script:UnsupportedPlatform when the combo has no package (caller must
# not retry other mirrors in that case - it is not a mirror problem).
function Resolve-Asset([object]$Manifest, [string]$OsName, [string]$ArchName) {
    $script:UnsupportedPlatform = $false
    $ver = [string]$Manifest.version
    if ($ver -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
        [Console]::Error.WriteLine("ERROR: Manifest parse failed: top-level 'version' missing or not X.Y.Z (got '$ver').")
        return $null
    }
    $asset = Get-AssetName $ver $OsName $ArchName
    if (-not $asset) {
        [Console]::Error.WriteLine("ERROR: No TaiJi package for this platform yet: os=$OsName arch=$ArchName (version $ver). Supported: win32/x64. Manual download: $ReleasePage")
        $script:UnsupportedPlatform = $true
        return $null
    }
    if (-not $Manifest.assets) {
        [Console]::Error.WriteLine("ERROR: Manifest parse failed: no 'assets' object.")
        return $null
    }
    $entry = $null
    foreach ($prop in $Manifest.assets.PSObject.Properties) {
        if ($prop.Name -eq $asset) { $entry = $prop.Value; break }
    }
    if (-not $entry) {
        [Console]::Error.WriteLine("ERROR: Manifest parse failed: asset '$asset' missing in manifest.")
        return $null
    }
    $sha = [string]$entry.sha256
    if ($sha -notmatch '^[0-9a-f]{64}$') {
        [Console]::Error.WriteLine("ERROR: Manifest parse failed: sha256 '$sha' is not 64 hex chars.")
        return $null
    }
    if ($null -eq $entry.size) {
        [Console]::Error.WriteLine("ERROR: Manifest parse failed: asset '$asset' missing size field.")
        return $null
    }
    return @{ Version = $ver; Asset = $asset; Sha256 = $sha.ToLowerInvariant(); Size = [int64]$entry.size }
}

# Both mirrors serve manifest.json as application/octet-stream, so
# Invoke-RestMethod hands back a byte array instead of a parsed object. Fetch
# the raw body and parse JSON explicitly.
function Get-JsonFromUrl([string]$Url) {
    $response = Invoke-WebRequest -Uri $Url -Method Get -UseBasicParsing -TimeoutSec 30
    if ($response.Content -is [byte[]]) {
        $text = [System.Text.Encoding]::UTF8.GetString($response.Content)
    }
    else {
        $text = [string]$response.Content
    }
    return ($text | ConvertFrom-Json)
}

# Parse the top-level tag_name out of a GitCode releases/latest API JSON.
# ConvertFrom-Json scopes naturally to the top-level property, so body text
# cannot smuggle a nested tag_name; the value is still strictly validated to
# make the contract explicit.
function Get-LatestVersionFromApi([object]$ApiJson) {
    $tag = [string]$ApiJson.tag_name
    if ($tag -notmatch '^v?[0-9]+\.[0-9]+\.[0-9]+$') {
        [Console]::Error.WriteLine("ERROR: GitCode latest-release API parse failed: tag_name '$tag' is not vX.Y.Z.")
        return $null
    }
    if ($tag.StartsWith('v')) { $tag = $tag.Substring(1) }
    return $tag
}

function Get-ManifestForMirror([string]$Base, [string]$MirrorName) {
    if ($Version) {
        $url = "$Base/download/v$Version/manifest.json"
        Write-Host "Fetching manifest: $url"
        return Get-JsonFromUrl $url
    }
    if ($MirrorName -eq 'gitcode') {
        # gitcode has no "latest" attachment alias (that URL returns an HTML page):
        # resolve the newest version through the API first.
        Write-Host "Fetching latest release info: $GitCodeApiLatest"
        $latest = Get-LatestVersionFromApi (Get-JsonFromUrl $GitCodeApiLatest)
        if (-not $latest) { return $null }
        $url = "$Base/download/v$latest/manifest.json"
        Write-Host "Fetching manifest: $url"
        return Get-JsonFromUrl $url
    }
    # The "latest" alias has a different path shape than versioned assets:
    # releases/latest/download/<file>; "latest" is not a version segment.
    $url = "$Base/latest/download/manifest.json"
    Write-Host "Fetching manifest: $url"
    return Get-JsonFromUrl $url
}

# Mirror selection of the install flow. $Fetch is a scriptblock (base, mirrorName)
# that returns a parsed manifest, returns $null on an unusable manifest, or throws
# when the mirror is unreachable. The install flow passes the network fetch and
# -PlanOnly passes a local-file fetch, so both run this same code.
# Returns @{ Base = <url>; Resolved = <hashtable> } on success, @{ Unsupported = $true }
# when this platform has no package (not a mirror problem), or $null when every
# allowed mirror failed. An explicit mirror lets fetch errors propagate to the caller.
function Resolve-FromMirrors([string]$Mode, [scriptblock]$Fetch) {
    if ($Mode -ne 'auto') {
        $base = Get-MirrorBase $Mode
        $manifest = & $Fetch $base $Mode
        $resolved = Resolve-Asset $manifest 'win32' (Get-HostArch)
        if (-not $resolved) {
            if ($script:UnsupportedPlatform) { return @{ Unsupported = $true } }
            return $null
        }
        return @{ Base = $base; Resolved = $resolved }
    }
    foreach ($mirrorName in @('gitcode', 'github')) {
        $base = Get-MirrorBase $mirrorName
        $manifest = $null
        $fetchFailed = $false
        try {
            $manifest = & $Fetch $base $mirrorName
        }
        catch {
            Write-Host "Mirror failed: $base ($($_.Exception.Message))"
            $fetchFailed = $true
        }
        if (-not $fetchFailed) {
            $resolved = Resolve-Asset $manifest 'win32' (Get-HostArch)
            if ($resolved) { return @{ Base = $base; Resolved = $resolved } }
            if ($script:UnsupportedPlatform) { return @{ Unsupported = $true } }
        }
        # github is the last mirror: when it fails too there is no "next" to fall back to.
        if ($mirrorName -eq 'gitcode') { Write-Host 'Falling back to next mirror...' }
    }
    return $null
}

function Get-TaiJiProcess {
    return @(Get-Process -Name 'TaiJi' -ErrorAction SilentlyContinue)
}

function Find-TaiJiExe {
    # electron-builder NSIS default install roots; search two directory levels.
    $roots = @()
    if ($env:LOCALAPPDATA) { $roots += (Join-Path $env:LOCALAPPDATA 'Programs') }
    if ($env:ProgramFiles) { $roots += $env:ProgramFiles }
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        $found = Get-ChildItem -Path $root -Filter 'TaiJi.exe' -Recurse -Depth 1 -File -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($found) { return $found.FullName }
    }
    return $null
}

if ($LatestTagOnly) {
    if (-not $ApiJsonPath) {
        Show-Usage
        exit 2
    }
    if (-not (Test-Path $ApiJsonPath)) {
        Write-Fail "API JSON file not found: $ApiJsonPath"
    }
    try {
        $api = Get-Content $ApiJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    catch {
        Write-Fail "API JSON parse failed ($($_.Exception.Message)): $ApiJsonPath"
    }
    $latest = Get-LatestVersionFromApi $api
    if (-not $latest) { exit 1 }
    Write-Output "version=$latest"
    exit 0
}

if ($ResolveOnly) {
    if (-not $ManifestPath -or -not $Os -or -not $Arch) {
        Show-Usage
        exit 2
    }
    if (-not (Test-Path $ManifestPath)) {
        Write-Fail "Manifest file not found: $ManifestPath"
    }
    $manifest = Get-Content $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $resolved = Resolve-Asset $manifest $Os $Arch
    if (-not $resolved) {
        if ($script:UnsupportedPlatform) { exit 2 }
        exit 1
    }
    Write-Output ("version=" + $resolved.Version)
    Write-Output ("asset=" + $resolved.Asset)
    Write-Output ("sha256=" + $resolved.Sha256)
    Write-Output ("size=" + $resolved.Size)
    exit 0
}

if ($VerifyOnly) {
    if (-not $Path -or -not $Sha256) {
        Show-Usage
        exit 2
    }
    if (-not (Test-Path $Path)) {
        [Console]::Error.WriteLine("ERROR: verify-sha256: file not found: $Path")
        exit 1
    }
    if ($Sha256 -notmatch '^[0-9a-fA-F]{64}$') {
        [Console]::Error.WriteLine("ERROR: verify-sha256: expected hash is not 64 hex chars: $Sha256")
        exit 1
    }
    $got = (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($got -eq $Sha256.ToLowerInvariant()) {
        Write-Output 'OK: sha256 matches'
        exit 0
    }
    [Console]::Error.WriteLine("ERROR: MISMATCH: sha256 of '$Path' differs from the expected value")
    exit 1
}

if ($PlanOnly) {
    if (-not $GitCodeManifest -or -not $GitHubManifest) {
        Show-Usage
        exit 2
    }
    # -Arch overrides the host architecture so the no-package path can be exercised anywhere.
    if ($Arch) { $script:HostArch = $Arch }
    # "down" = that mirror is unreachable (the fetch throws, like a failed request).
    $planFetch = {
        param($base, $mirrorName)
        $spec = if ($mirrorName -eq 'gitcode') { $GitCodeManifest } else { $GitHubManifest }
        if ($spec -eq 'down') { throw 'simulated unreachable mirror' }
        if (-not (Test-Path $spec)) { Write-Fail "Manifest file not found: $spec (use 'down' to simulate an unreachable mirror)" }
        return (Get-Content $spec -Raw -Encoding UTF8 | ConvertFrom-Json)
    }
    try {
        $plan = Resolve-FromMirrors $Mirror $planFetch
    }
    catch {
        Write-Fail "Mirror '$Mirror' failed ($($_.Exception.Message)). Re-run with a different -Mirror."
    }
    if (-not $plan) { exit 1 }
    if ($plan.Unsupported) { exit 2 }
    Write-Output ("base=" + $plan.Base)
    Write-Output ("version=" + $plan.Resolved.Version)
    Write-Output ("asset=" + $plan.Resolved.Asset)
    Write-Output ("sha256=" + $plan.Resolved.Sha256)
    Write-Output ("size=" + $plan.Resolved.Size)
    exit 0
}

# ---- install flow ----
if ($Version -and $Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
    Stop-Install "-Version expects X.Y.Z, got '$Version'"
}

$networkFetch = {
    param($base, $mirrorName)
    return Get-ManifestForMirror $base $mirrorName
}
$plan = $null
try {
    $plan = Resolve-FromMirrors $Mirror $networkFetch
}
catch {
    Stop-Install "Mirror '$Mirror' failed ($($_.Exception.Message)). Re-run with a different -Mirror, or manual download: $ReleasePage"
}
if (-not $plan) {
    Stop-Install "All mirrors failed (network error, non-200, or bad manifest). Manual download: $ReleasePage"
}
if ($plan.Unsupported) {
    Stop-Install "No TaiJi package for this platform (arch $(Get-HostArch)); nothing was installed. Manual download: $ReleasePage"
}
$usedBase = $plan.Base
$resolved = $plan.Resolved

$assetUrl = "$usedBase/download/v$($resolved.Version)/$($resolved.Asset)"
$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("taiji-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
$exePath = Join-Path $tmpDir $resolved.Asset

Write-Host "Installing TaiJi $($resolved.Version) ($($resolved.Asset))"
Write-Host "Downloading $assetUrl"
try {
    Invoke-WebRequest -Uri $assetUrl -OutFile $exePath -UseBasicParsing
}
catch {
    Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    Stop-Install "Download failed ($($_.Exception.Message)). Manual download: $assetUrl"
}

$actualSize = (Get-Item -LiteralPath $exePath).Length
if ($actualSize -ne $resolved.Size) {
    Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    Stop-Install "Downloaded file size mismatch (expected $($resolved.Size), got $actualSize). Re-run, or manual download: $assetUrl"
}
$actualHash = (Get-FileHash -Path $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualHash -ne $resolved.Sha256) {
    Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    Stop-Install "SHA256 mismatch for $($resolved.Asset) (corrupted download?). Re-run, or manual download: $assetUrl"
}
Write-Host "Checksum OK ($($resolved.Asset))"

# Running instance: interactive mode leaves it to the NSIS wizard; silent mode
# asks for a graceful quit first (never Stop-Process).
if ($Silent) {
    $procs = @(Get-TaiJiProcess)
    if ($procs.Count -gt 0) {
        Write-Host 'TaiJi is running; requesting a graceful quit (waiting up to 10s)...'
        foreach ($p in $procs) { $null = $p.CloseMainWindow() }
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline) {
            if (@(Get-TaiJiProcess).Count -eq 0) { break }
            Start-Sleep -Milliseconds 500
        }
        if (@(Get-TaiJiProcess).Count -gt 0) {
            Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
            Stop-Install 'TaiJi is still running. Quit it manually, then re-run with -Silent.'
        }
    }
    Start-Process -FilePath $exePath -ArgumentList '/S' -Wait | Out-Null
}
else {
    # Start-Process -Wait instead of `& $exe`: PowerShell does not wait for
    # GUI-subsystem programs invoked with &, only -Wait guarantees completion.
    Start-Process -FilePath $exePath -Wait | Out-Null
}
Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
Write-Host 'Installer finished.'

if (-not $NoLaunch) {
    if (@(Get-TaiJiProcess).Count -gt 0) {
        Write-Host 'TaiJi is already running; skipping launch.'
    }
    else {
        $app = Find-TaiJiExe
        if ($app) {
            Start-Process -FilePath $app | Out-Null
            Write-Host "Launched: $app"
        }
        else {
            Write-Host 'Installation complete. Start TaiJi from the Start menu.'
        }
    }
}
Write-Host "Done. TaiJi $($resolved.Version) installed."
