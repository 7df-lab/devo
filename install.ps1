# install.ps1 — Download and install the latest devo binary for Windows.
#
# Usage (run as administrator is not required, installs to user-local bin):
#   irm https://raw.githubusercontent.com/7df-lab/devo/main/install.ps1 | iex
#
# Pin a specific version:
#   $env:VERSION = "v0.2.0"; irm https://raw.githubusercontent.com/7df-lab/devo/main/install.ps1 | iex
#
#
# Offline install from assets next to install.ps1:
#   .\install.ps1 -Offline
#
# Set DEVO_NO_MODIFY_PATH=1 to skip PATH updates. DEVO_NODE and DEVO_PYTHON
# can point to existing compatible Node.js and CPython executables.

param(
    [string]$Version = $env:VERSION,
    [switch]$Offline,
    [string]$OfflinePackages,
    [switch]$Yes
)

$ErrorActionPreference = "Stop"
# Load ZipFile on Windows PowerShell 5.1 as well as PowerShell 7.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$Repo = "7df-lab/devo"
$AssumeYes = $Yes -or $env:DEVO_INSTALL_ASSUME_YES -eq "1"

# SHA-256 via .NET, uppercase hex like Get-FileHash: Get-FileHash requires
# Windows PowerShell 4+, but `devo upgrade` must also work under 3.0
# (the Windows 8 / Server 2012 default), where the cmdlet does not exist.
function Get-Sha256Hex {
    param([Parameter(Mandatory = $true)][string]$Path)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = [System.IO.File]::OpenRead($Path)
        try { ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('X2') }) -join '' }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}

# ── Platform detection ───────────────────────────────────────────────────
function Get-Target {
    $arch = if ($env:PROCESSOR_ARCHITEW6432 -eq "ARM64" -or $env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "aarch64" } elseif ([Environment]::Is64BitOperatingSystem) { "x86_64" } else {
        Write-Error "32-bit Windows is not supported"
        exit 1
    }
    return "${arch}-pc-windows-msvc"
}

function Normalize-PathEntry {
    param(
        [string]$Value
    )

    $normalized = $Value.Trim()
    while ($normalized.Length -gt 3 -and $normalized.EndsWith("\")) {
        $normalized = $normalized.Substring(0, $normalized.Length - 1)
    }

    return $normalized
}

function Test-PathEntryPresent {
    param(
        [string]$PathValue,
        [string]$Entry
    )

    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        return $false
    }

    $normalizedEntry = Normalize-PathEntry $Entry
    foreach ($candidate in ($PathValue -split ";")) {
        if ([string]::IsNullOrWhiteSpace($candidate)) {
            continue
        }

        if ((Normalize-PathEntry $candidate) -ieq $normalizedEntry) {
            return $true
        }
    }

    return $false
}

function Add-InstallDirToPath {
    param(
        [string]$InstallDir
    )

    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")
    try {
        $currentUserPath = $key.GetValue("Path", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $expandedUserPath = [Environment]::ExpandEnvironmentVariables([string]$currentUserPath)
        if (-not (Test-PathEntryPresent -PathValue $expandedUserPath -Entry $InstallDir)) {
            $newUserPath = if ([string]::IsNullOrWhiteSpace($currentUserPath)) {
                $InstallDir
            } else {
                "$InstallDir;$currentUserPath"
            }
            $kind = if ($null -eq $currentUserPath) { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $key.GetValueKind("Path") }
            $key.SetValue("Path", $newUserPath, $kind)
            [IO.File]::WriteAllText((Join-Path $InstallDir ".devo-path"), $InstallDir)
            Broadcast-EnvironmentChange
        }
    } finally {
        $key.Dispose()
    }

    if (-not (Test-PathEntryPresent -PathValue $env:Path -Entry $InstallDir)) {
        $env:Path = if ([string]::IsNullOrWhiteSpace($env:Path)) {
            $InstallDir
        } else {
            "$InstallDir;$env:Path"
        }
    }
}

function Broadcast-EnvironmentChange {
    if (-not ("Win32.NativeMethods" -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

namespace Win32 {
    public static class NativeMethods {
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeout(
            IntPtr hWnd,
            int Msg,
            UIntPtr wParam,
            string lParam,
            int fuFlags,
            int uTimeout,
            out UIntPtr lpdwResult);
    }
}
"@
    }

    $result = [UIntPtr]::Zero
    [Win32.NativeMethods]::SendMessageTimeout(
        [IntPtr]0xffff,
        0x1A,
        [UIntPtr]::Zero,
        "Environment",
        2,
        5000,
        [ref]$result
    ) | Out-Null
}

# ── Resolve version ──────────────────────────────────────────────────────
function Resolve-GitHubLatestVersion {
    param(
        [string]$RepoName
    )

    $latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$RepoName/releases/latest"
    return $latest.tag_name
}

function Resolve-Version {
    if ($Version) {
        return Normalize-Version $Version
    }

    return Normalize-Version (Resolve-GitHubLatestVersion -RepoName $Repo)
}

function Normalize-Version {
    param(
        [string]$Value
    )

    $normalized = $Value.Trim()
    if ($normalized.StartsWith("v")) {
        return $normalized
    }

    return "v$normalized"
}

function Test-Truthy {
    param(
        [string]$Value
    )

    return $Value -match "^(1|true|yes|on)$"
}



function Get-DevoHome {
    if (-not [string]::IsNullOrWhiteSpace($env:DEVO_HOME)) {
        return $env:DEVO_HOME
    }

    return Join-Path $HOME ".devo"
}

function Normalize-DevoVersionOutput {
    param(
        [string]$RawVersion
    )

    foreach ($part in ($RawVersion -split "\s+")) {
        if ($part -match "^v\d+\.\d+\.\d+.*$") {
            return $part
        }
        if ($part -match "^\d+\.\d+\.\d+.*$") {
            return "v$part"
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($RawVersion)) {
        return $RawVersion.Trim()
    }

    return "unknown"
}

function Get-ExistingDevoPath {
    param(
        [string]$InstallDir
    )

    $installedTarget = Join-Path $InstallDir "devo.exe"
    if (Test-Path $installedTarget) {
        return $installedTarget
    }

    $command = Get-Command "devo.exe" -ErrorAction SilentlyContinue
    if ($command) {
        if ($command.Source) {
            return $command.Source
        }
        return $command.Path
    }

    $command = Get-Command "devo" -ErrorAction SilentlyContinue
    if ($command) {
        if ($command.Source) {
            return $command.Source
        }
        return $command.Path
    }

    return $null
}

function Get-InstalledDevoVersion {
    param(
        [string]$DevoPath
    )

    try {
        $rawVersion = (& $DevoPath --version 2>$null) -join " "
    } catch {
        $rawVersion = ""
    }

    return Normalize-DevoVersionOutput $rawVersion
}

function Write-VersionTransition {
    param(
        [string]$InstallDir,
        [string]$TargetVersion
    )

    $installedPath = Get-ExistingDevoPath -InstallDir $InstallDir
    if ($installedPath) {
        $currentVersion = Get-InstalledDevoVersion -DevoPath $installedPath
    } else {
        $currentVersion = "not installed"
    }

    Write-Host "Version: $currentVersion -> $TargetVersion"
}

function Test-DevoVersionInstalled {
    param(
        [string]$InstallDir,
        [string]$ExpectedVersion,
        [string]$ExpectedAppDigest
    )

    $installedPath = Get-ExistingDevoPath -InstallDir $InstallDir
    if (-not $installedPath) {
        return $false
    }

    $installedVersion = Get-InstalledDevoVersion -DevoPath $installedPath
    $digestPath = Join-Path $InstallDir "runtime\app.sha256"
    $digestMatches = (Test-Path -LiteralPath $digestPath -PathType Leaf) -and
        ((Get-Content -LiteralPath $digestPath -Raw).Trim() -ceq $ExpectedAppDigest)
    # Explicit runtime choices are re-probed even if the version and path match.
    $hasOverride = $ExternalRuntimes.node -or $ExternalRuntimes.python -or
        (Test-Path -LiteralPath (Join-Path $InstallDir "runtime\node.external")) -or
        (Test-Path -LiteralPath (Join-Path $InstallDir "runtime\python.external"))
    if (-not $hasOverride -and $installedVersion -eq $ExpectedVersion -and $digestMatches -and (Test-DevoBundle -Directory $InstallDir)) {
        Write-Host "devo $ExpectedVersion is already installed at $installedPath"
        return $true
    }

    Write-Host "Found existing devo at $installedPath ($installedVersion)"
    return $false
}

# ── Banner ───────────────────────────────────────────────────────────────
function Print-Banner {
    Write-Host "Devo installer"
}

function Get-InstallerAssetDir {
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        return $PSScriptRoot
    }

    return (Get-Location).Path
}

function Get-FirstMatchingFile {
    param(
        [string]$Directory,
        [string]$Pattern
    )

    return Get-ChildItem -Path $Directory -Filter $Pattern -File |
        Sort-Object -Property Name |
        Select-Object -First 1
}

function Resolve-ExternalRuntime {
    param([string]$Variable, [string]$Value, [string]$InstallDir)
    if ([string]::IsNullOrEmpty($Value)) { return }
    if ($Value -match '[\r\n]') { throw "$Variable must be a single-line executable path." }
    $resolved = Get-Item -LiteralPath $Value -ErrorAction SilentlyContinue
    if ($resolved -isnot [IO.FileInfo] -or $resolved.Extension -ine ".exe" -or $resolved.Directory.Name -ieq "WindowsApps") {
        throw "$Variable must point to an existing executable file: $Value"
    }
    $path = $resolved.FullName
    if ($Variable -eq "DEVO_NODE" -and $resolved.Name -ine "node.exe") {
        throw "DEVO_NODE must point to a file named node.exe so devo can start Node from agent subprocesses: $Value"
    }
    $target = $path
    for ($count = 0; $count -lt 40; $count++) {
        foreach ($name in @("runtime", "tui", "devo.exe", "rg.exe", "devo-web-mcp.exe", "devo-windows-sandbox-setup.exe", "devo-command-runner.exe")) {
            $owned = Join-Path $InstallDir $name
            if ($target -ieq $owned -or $target.StartsWith($owned + '\', [StringComparison]::OrdinalIgnoreCase)) {
                throw "$Variable must point to an executable outside Devo-managed installation files."
            }
        }
        # Check both executable links and junctions in their parent directories.
        $item = Get-Item -LiteralPath $target
        while ($item -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
        }
        if (-not $item) { return $path }
        $link = @($item.Target)[0]
        if (-not $link) { throw "Cannot resolve the reparse point in $Variable at $($item.FullName)." }
        if ($link.StartsWith('\\?\')) { $link = $link.Substring(4) }
        if (-not [IO.Path]::IsPathRooted($link)) { $link = Join-Path (Split-Path $item.FullName -Parent) $link }
        $suffix = $target.Substring($item.FullName.Length)
        $target = [IO.Path]::GetFullPath($link.TrimEnd('\') + $suffix)
    }
    throw "Too many symbolic links in $Variable."
}

function Set-ExternalRuntimes {
    param([string]$Directory)
    if (-not ($ExternalRuntimes.node -or $ExternalRuntimes.python)) { return }
    $runtime = Join-Path $Directory "runtime"
    $manifest = Get-Content -LiteralPath (Join-Path $runtime "manifest.json") -Raw | ConvertFrom-Json
    if ($manifest.externalRuntimePaths -ne $true) {
        throw "This Devo release does not support custom runtimes. Use a newer release or clear DEVO_NODE and DEVO_PYTHON."
    }
    if ($ExternalRuntimes.node) {
        $arch = if ((Get-Target).StartsWith("aarch64")) { "arm64" } else { "x64" }
        $nodeOptions = $env:NODE_OPTIONS
        $nodePath = $env:NODE_PATH
        try {
            $env:NODE_OPTIONS = $null
            $env:NODE_PATH = $null
            $result = & $ExternalRuntimes.node -e 'const [major,minor] = process.versions.node.split(''.'').map(Number); if ((major > 22 || major === 22 && minor >= 8) && process.arch === process.argv[1]) console.log(''devo-node-compatible''); else process.exitCode = 1' $arch
            if ($LASTEXITCODE -ne 0 -or [string]$result -cne "devo-node-compatible") {
                throw "DEVO_NODE requires a working Node.js 22.8+ executable for ${arch}: $($ExternalRuntimes.node)"
            }
        } finally {
            $env:NODE_OPTIONS = $nodeOptions
            $env:NODE_PATH = $nodePath
        }
    }
    if ($ExternalRuntimes.python) {
        $probe = @'
import sys, sysconfig
if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 13) or sysconfig.get_config_var("Py_GIL_DISABLED"):
    sys.exit("Devo requires standard CPython 3.13")
sys.path.insert(0, sys.argv[1])
import ssl, sqlite3, ctypes, rlm.repl, mcp, tyro, dill, lxml.etree, pydantic_core
print("devo-python-compatible")
'@
        # Windows PowerShell's native argument handling strips embedded double
        # quotes. Send the multiline probe on stdin.
        $result = $probe | & $ExternalRuntimes.python -I -S -B - (Join-Path $runtime "python-site")
        if ($LASTEXITCODE -ne 0 -or [string]$result -cne "devo-python-compatible") {
            throw "DEVO_PYTHON requires standard CPython 3.13 and must load the bundled Python dependencies: $($ExternalRuntimes.python)"
        }
    }
    foreach ($kind in @("node", "python")) {
        if (-not $ExternalRuntimes[$kind]) { continue }
        $bundled = if ($kind -eq "node") { Join-Path $runtime "node\node.exe" } else { Join-Path $runtime "python" }
        if (Test-Path -LiteralPath $bundled) { Remove-Item -LiteralPath $bundled -Recurse -Force }
        $reference = Join-Path $runtime "$kind.path"
        if (Test-Path -LiteralPath $reference) { Remove-Item -LiteralPath $reference -Force }
        [IO.File]::WriteAllText((Join-Path $runtime "$kind.external"), $ExternalRuntimes[$kind])
    }
}

function Test-DevoBundle {
    param([string]$Directory)
    foreach ($name in @("runtime\manifest.json", "runtime\python-site\dill\__init__.py", "runtime\python-site\rlm\repl.py", "tui\src\index.js", "rg.exe", "devo.exe", "devo-windows-sandbox-setup.exe", "devo-command-runner.exe")) {
        if (-not (Test-Path -LiteralPath (Join-Path $Directory $name) -PathType Leaf)) { return $false }
    }
    foreach ($kind in @("node", "python")) {
        $external = Join-Path $Directory "runtime\$kind.external"
        if ([IO.File]::Exists($external)) {
            $executable = [IO.File]::ReadAllText($external).TrimEnd([char[]]"`r`n")
            if ($executable -notmatch '^(?:[a-zA-Z]:[\\/]|\\\\)' -or -not [IO.File]::Exists($executable)) { return $false }
            continue
        }
        $runtimeRoot = Join-Path $Directory "runtime\$kind"
        $reference = Join-Path $Directory "runtime\$kind.path"
        if (Test-Path -LiteralPath $reference) {
            $runtimeRoot = [IO.File]::ReadAllText($reference).TrimEnd([char[]]"`r`n")
            if (-not [IO.Path]::IsPathRooted($runtimeRoot)) { return $false }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $runtimeRoot "$kind.exe") -PathType Leaf)) { return $false }
        if (Test-Path -LiteralPath $reference) {
            $entry = Split-Path (Split-Path $runtimeRoot -Parent) -Parent
            $complete = Join-Path $entry ".complete"
            $binaryHash = Join-Path $entry ".binary.sha256"
            if (-not (Test-Path -LiteralPath $complete) -or -not (Test-Path -LiteralPath $binaryHash)) { return $false }
            if ([IO.File]::ReadAllText($complete).Trim() -ne (Split-Path $entry -Leaf) -or (Get-Sha256Hex (Join-Path $runtimeRoot "$kind.exe")) -ine [IO.File]::ReadAllText($binaryHash).Trim()) { return $false }
        }
    }
    try { return (Get-Content -LiteralPath (Join-Path $Directory "runtime\manifest.json") -Raw | ConvertFrom-Json).schema -eq 1 } catch { return $false }
}

function Receive-DevoAsset {
    param([string]$Url, [string]$Destination)
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination
            return
        } catch {
            if ($attempt -eq 2 -or ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404)) { throw }
            Start-Sleep -Seconds ($attempt + 1)
        }
    }
}

function Expand-DevoArchive {
    param(
        [Parameter(Mandatory = $true)][string]$Archive,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    if ($Archive -like "*.zip") {
        [IO.Compression.ZipFile]::ExtractToDirectory($Archive, $Destination)
    } else {
        & "$env:SystemRoot\System32\tar.exe" -xzf $Archive -C $Destination
        if ($LASTEXITCODE -ne 0) { throw "Failed to extract $Archive" }
    }
}

function Get-CachedDevoRuntime {
    param([string]$Kind, [string]$Digest, [string]$Asset, [string]$BaseUrl)
    $cache = if ($env:DEVO_RUNTIME_CACHE) { $env:DEVO_RUNTIME_CACHE } else { Join-Path $env:LOCALAPPDATA "devo\runtimes" }
    $cache = [IO.Path]::GetFullPath($cache)
    New-Item -ItemType Directory -Force -Path $cache | Out-Null
    $destination = Join-Path $cache $Digest
    $lockPath = Join-Path $cache "$Digest.lock"
    $lock = $null
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    while (-not $lock) {
        try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') } catch [IO.IOException] {
            if ([DateTime]::UtcNow -gt $deadline) { throw "Timed out waiting for runtime cache lock: $lockPath" }
            Start-Sleep -Milliseconds 200
        }
    }
    $stage = Join-Path $cache (".stage-" + [guid]::NewGuid().ToString("N"))
    try {
        $binary = Join-Path $destination "runtime\$Kind\$Kind.exe"
        $complete = Join-Path $destination ".complete"
        $binaryHash = Join-Path $destination ".binary.sha256"
        if ((Test-Path -LiteralPath $complete) -and (Test-Path -LiteralPath $binary) -and (Test-Path -LiteralPath $binaryHash)) {
            if ([IO.File]::ReadAllText($complete).Trim() -eq $Digest -and (Get-Sha256Hex $binary) -ieq [IO.File]::ReadAllText($binaryHash).Trim()) {
                Write-Host "Using cached $Kind runtime."
                return (Join-Path $destination "runtime\$Kind")
            }
        }
        New-Item -ItemType Directory -Path $stage | Out-Null
        $archiveName = if ($Asset -like "*.zip") { "pack.zip" } else { "pack.tar.gz" }
        $archive = Join-Path $stage $archiveName
        Write-Host "Downloading $Kind runtime ..."
        Receive-DevoAsset -Url "$BaseUrl/$Asset" -Destination $archive
        if ((Get-Sha256Hex $archive) -ine $Digest) { throw "Runtime SHA-256 verification failed: $Asset" }
        Expand-DevoArchive -Archive $archive -Destination $stage
        Remove-Item -LiteralPath $archive
        $extractedBinary = Join-Path $stage "runtime\$Kind\$Kind.exe"
        if (-not (Test-Path -LiteralPath $extractedBinary -PathType Leaf)) { throw "Incomplete $Kind runtime pack" }
        [IO.File]::WriteAllText((Join-Path $stage ".binary.sha256"), (Get-Sha256Hex $extractedBinary))
        [IO.File]::WriteAllText((Join-Path $stage ".complete"), $Digest)
        if (Test-Path -LiteralPath $destination) {
            # Preserve any in-use damaged tree; never delete or change a runtime
            # belonging to a running terminal while repairing its replacement.
            Move-Item -LiteralPath $destination -Destination (Join-Path $cache (".damaged-" + [guid]::NewGuid().ToString("N")))
        }
        Move-Item -LiteralPath $stage -Destination $destination
        return (Join-Path $destination "runtime\$Kind")
    } finally {
        if ([IO.Path]::GetFullPath($stage).StartsWith($cache + [IO.Path]::DirectorySeparatorChar) -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Recurse -ErrorAction SilentlyContinue }
        $lock.Dispose()
    }
}

function Install-DevoOnline {
    param([string]$Target, [string]$ResolvedVersion, [string]$InstallDir, [string]$TempRoot)
    $origin = if ($env:DEVO_RELEASE_BASE_URL) { $env:DEVO_RELEASE_BASE_URL.TrimEnd('/') } else { "https://github.com/$Repo/releases/download" }
    $baseUrl = "$origin/$ResolvedVersion"
    $indexName = "devo-tui-${ResolvedVersion}-${Target}.install.txt"
    $index = Join-Path $TempRoot $indexName
    $checksums = Join-Path $TempRoot "SHA256SUMS.txt"
    Receive-DevoAsset -Url "$baseUrl/SHA256SUMS.txt" -Destination $checksums
    $hasPacks = $true
    try { Receive-DevoAsset -Url "$baseUrl/$indexName" -Destination $index } catch {
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) { $hasPacks = $false } else { throw }
    }
    $extracted = Join-Path $TempRoot "app"
    New-Item -ItemType Directory -Path $extracted | Out-Null
    if ($hasPacks) {
        Test-ArchiveChecksum -Archive $index -ChecksumFile $checksums -AssetName $indexName
        $lines = @(Get-Content -LiteralPath $index)
        if ($lines.Count -ne 4 -or $lines[0] -ne "devo-install-v1") { throw "Invalid runtime installation index" }
        $packs = @{}
        for ($i = 1; $i -le 3; $i++) {
            $kind = @("app", "node", "python")[$i - 1]
            $parts = $lines[$i] -split ' '
            if ($parts.Count -ne 3 -or $parts[0] -ne $kind -or $parts[1] -cnotmatch '^[a-f0-9]{64}$' -or $parts[2] -cnotmatch '^[a-zA-Z0-9_.-]+\.(tar\.gz|zip)$') { throw "Invalid $kind runtime index entry" }
            $packs[$kind] = @{ Digest = $parts[1]; Asset = $parts[2] }
        }
        # A version tag can be rebuilt; compare its verified app digest before
        # skipping an installation. Older installs without a receipt are repaired.
        if (Test-DevoVersionInstalled -InstallDir $InstallDir -ExpectedVersion $ResolvedVersion -ExpectedAppDigest $packs.app.Digest) { return }
        # Runspaces work on Windows PowerShell 5.1 without opening helper windows.
        # Independent downloads/extraction run together, with per-digest locks.
        $workers = @()
        $roots = @{}
        $failure = $null
        $runtimeBase = if ($env:DEVO_RUNTIME_BASE_URL) { $env:DEVO_RUNTIME_BASE_URL.TrimEnd('/') } else { $baseUrl }
        try {
            foreach ($kind in @("node", "python")) {
                if ($ExternalRuntimes[$kind]) { continue }
                $shell = [PowerShell]::Create()
                # Function definitions live only in this runspace; the worker
                # runspaces get them re-declared, including the PS 3.0-safe
                # SHA-256 helper used by Get-CachedDevoRuntime.
                $workerScript = "param(`$Kind, `$Digest, `$Asset, `$BaseUrl)`n`$ErrorActionPreference = 'Stop'`nAdd-Type -AssemblyName System.IO.Compression.FileSystem`nfunction Get-Sha256Hex { $((Get-Command Get-Sha256Hex).Definition) }`nfunction Receive-DevoAsset { $((Get-Command Receive-DevoAsset).Definition) }`nfunction Expand-DevoArchive { $((Get-Command Expand-DevoArchive).Definition) }`nfunction Get-CachedDevoRuntime { $((Get-Command Get-CachedDevoRuntime).Definition) }`nGet-CachedDevoRuntime -Kind `$Kind -Digest `$Digest -Asset `$Asset -BaseUrl `$BaseUrl"
                [void]$shell.AddScript($workerScript).AddArgument($kind).AddArgument($packs[$kind].Digest).AddArgument($packs[$kind].Asset).AddArgument($runtimeBase)
                $workers += @{ Kind = $kind; Shell = $shell; Handle = $shell.BeginInvoke() }
            }
            $appArchiveName = if ($packs.app.Asset -like "*.zip") { "app.zip" } else { "app.tar.gz" }
            $appArchive = Join-Path $TempRoot $appArchiveName
            Receive-DevoAsset -Url "$baseUrl/$($packs.app.Asset)" -Destination $appArchive
            if ((Get-Sha256Hex $appArchive) -ine $packs.app.Digest) { throw "App SHA-256 verification failed" }
            Expand-DevoArchive -Archive $appArchive -Destination $extracted
        } catch { $failure = $_ } finally {
            foreach ($worker in $workers) {
                try {
                    $result = $worker.Shell.EndInvoke($worker.Handle)
                    if ($worker.Shell.HadErrors -or $result.Count -ne 1) { throw "Runtime installation failed: $($worker.Shell.Streams.Error)" }
                    $roots[$worker.Kind] = [string]$result[0]
                } catch { if (-not $failure) { $failure = $_ } } finally { $worker.Shell.Dispose() }
            }
        }
        if ($failure) { throw $failure }
        foreach ($kind in $roots.Keys) {
            [IO.File]::WriteAllText((Join-Path $extracted "runtime\$kind.path"), $roots[$kind] + "`n", (New-Object Text.UTF8Encoding $false))
        }
        [IO.File]::WriteAllText((Join-Path $extracted "runtime\app.sha256"), $packs.app.Digest + "`n", (New-Object Text.UTF8Encoding $false))
        Install-DevoBundle -Source $extracted -InstallDir $InstallDir
    } else {
        # Releases predating runtime packs retain their complete archive layout.
        $name = "devo-tui-${ResolvedVersion}-${Target}.zip"
        $archive = Join-Path $TempRoot $name
        Receive-DevoAsset -Url "$baseUrl/$name" -Destination $archive
        Test-ArchiveChecksum -Archive $archive -ChecksumFile $checksums -AssetName $name
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $extracted)
        $exe = Get-ChildItem -Recurse -Filter "devo.exe" -Path $extracted | Select-Object -First 1
        if (-not $exe) { throw "devo.exe not found in the archive" }
        Install-DevoBundle -Source $exe.DirectoryName -InstallDir $InstallDir
    }
}

function Test-ArchiveChecksum {
    param([string]$Archive, [string]$ChecksumFile, [string]$AssetName)
    $line = Get-Content -LiteralPath $ChecksumFile | Where-Object { $_ -match ("^[a-fA-F0-9]{64}  " + [regex]::Escape($AssetName) + "$") } | Select-Object -First 1
    if (-not $line -or (Get-Sha256Hex $Archive) -ine $line.Substring(0, 64)) {
        throw "Release archive SHA-256 verification failed: $AssetName"
    }
}

function Preserve-UserPackages {
    param([string]$OldRoot, [string]$NewRoot)
    $oldRuntime = Join-Path $OldRoot "runtime"
    $newRuntime = Join-Path $NewRoot "runtime"
    if (-not (Test-Path -LiteralPath $oldRuntime -PathType Container)) { return }

    $oldSite = Join-Path $oldRuntime "python-site"
    $newSite = Join-Path $newRuntime "python-site"
    if ((Test-Path -LiteralPath $oldSite -PathType Container) -and (Test-Path -LiteralPath $newSite -PathType Container)) {
        $baseSite = Join-Path $newRuntime (".python-site-base-" + [guid]::NewGuid().ToString("N"))
        Move-Item -LiteralPath $newSite -Destination $baseSite
        New-Item -ItemType Directory -Path $newSite | Out-Null
        foreach ($item in (Get-ChildItem -LiteralPath $oldSite -Force)) {
            Copy-Item -LiteralPath $item.FullName -Destination $newSite -Recurse -Force
        }
        foreach ($item in (Get-ChildItem -LiteralPath $baseSite -Force)) {
            Copy-Item -LiteralPath $item.FullName -Destination $newSite -Recurse -Force
        }
        Remove-Item -LiteralPath $baseSite -Recurse -Force
    }

    $oldNode = Join-Path $oldRuntime "node"
    $newNode = Join-Path $newRuntime "node"
    New-Item -ItemType Directory -Force -Path $newNode | Out-Null
    $oldModules = Join-Path $oldNode "node_modules"
    $newModules = Join-Path $newNode "node_modules"
    if (Test-Path -LiteralPath $oldModules -PathType Container) {
        $baseModules = Join-Path $newNode (".node-modules-base-" + [guid]::NewGuid().ToString("N"))
        if (Test-Path -LiteralPath $newModules -PathType Container) { Move-Item -LiteralPath $newModules -Destination $baseModules }
        New-Item -ItemType Directory -Force -Path $newModules | Out-Null
        foreach ($item in (Get-ChildItem -LiteralPath $oldModules -Force)) {
            Copy-Item -LiteralPath $item.FullName -Destination $newModules -Recurse -Force
        }
        if (Test-Path -LiteralPath $baseModules -PathType Container) {
            foreach ($item in (Get-ChildItem -LiteralPath $baseModules -Force)) {
                Copy-Item -LiteralPath $item.FullName -Destination $newModules -Recurse -Force
            }
            Remove-Item -LiteralPath $baseModules -Recurse -Force
        }
    }
    if (Test-Path -LiteralPath $oldNode -PathType Container) {
        foreach ($item in (Get-ChildItem -LiteralPath $oldNode -File -Force | Where-Object { $_.Extension -in @(".cmd", ".ps1") -and $_.Name -ine "node.cmd" })) {
            $destination = Join-Path $newNode $item.Name
            if (-not (Test-Path -LiteralPath $destination)) { Copy-Item -LiteralPath $item.FullName -Destination $destination -Force }
        }
    }

    $oldPackagesPath = Join-Path $oldRuntime "packages.json"
    $newPackagesPath = Join-Path $newRuntime "packages.json"
    $oldPackages = if (Test-Path -LiteralPath $oldPackagesPath -PathType Leaf) { Get-Content -LiteralPath $oldPackagesPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{ schema = 1; python = @(); node = @() } }
    $incoming = if (Test-Path -LiteralPath $newPackagesPath -PathType Leaf) { Get-Content -LiteralPath $newPackagesPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{ schema = 1; python = @(); node = @() } }
    $merged = @{ schema = 1 }
    foreach ($kind in @("python", "node")) {
        $values = [ordered]@{}
        foreach ($package in @($oldPackages.$kind)) {
            if ([string]::IsNullOrWhiteSpace([string]$package)) { continue }
            $key = if ($kind -eq "node") { ([string]$package).Substring(0, ([string]$package).LastIndexOf('@')) } else { ([string]$package).Split('=')[0].Split('[')[0].ToLowerInvariant() -replace '[-_.]+', '-' }
            $values[$key] = [string]$package
        }
        foreach ($package in @($incoming.$kind)) {
            if ([string]::IsNullOrWhiteSpace([string]$package)) { continue }
            $key = if ($kind -eq "node") { ([string]$package).Substring(0, ([string]$package).LastIndexOf('@')) } else { ([string]$package).Split('=')[0].Split('[')[0].ToLowerInvariant() -replace '[-_.]+', '-' }
            $values[$key] = [string]$package
        }
        $merged[$kind] = @($values.Values)
    }
    [IO.File]::WriteAllText($newPackagesPath, (ConvertTo-Json -InputObject $merged -Depth 8) + "`n", (New-Object Text.UTF8Encoding $false))

    $oldRuntimePath = Join-Path $oldRuntime "packages-runtime.json"
    $newRuntimePath = Join-Path $newRuntime "packages-runtime.json"
    if (Test-Path -LiteralPath $oldRuntimePath -PathType Leaf) {
        $oldRuntimeReceipt = Get-Content -LiteralPath $oldRuntimePath -Raw | ConvertFrom-Json
        $newRuntimeReceipt = if (Test-Path -LiteralPath $newRuntimePath -PathType Leaf) { Get-Content -LiteralPath $newRuntimePath -Raw | ConvertFrom-Json } else { [pscustomobject]@{ node = $null; nodeAbi = $null; python = $null } }
        if (@($oldPackages.node).Count -gt 0 -and @($incoming.node).Count -eq 0) {
            $newRuntimeReceipt.node = $oldRuntimeReceipt.node
            $newRuntimeReceipt.nodeAbi = $oldRuntimeReceipt.nodeAbi
        }
        if (@($oldPackages.python).Count -gt 0 -and @($incoming.python).Count -eq 0) {
            $newRuntimeReceipt.python = $oldRuntimeReceipt.python
        }
        [IO.File]::WriteAllText($newRuntimePath, (ConvertTo-Json -InputObject $newRuntimeReceipt -Depth 8) + "`n", (New-Object Text.UTF8Encoding $false))
    }
}
function Confirm-DevoExistingChange {
    param([string]$Action, [string]$InstallDir)
    $devoPath = Join-Path $InstallDir "devo.exe"
    if (-not (Test-Path -LiteralPath $devoPath -PathType Leaf)) { return }
    Write-Host "Target installation: $InstallDir"
    Write-Host "Current version: $(Get-InstalledDevoVersion -DevoPath $devoPath)"
    $runtime = Join-Path $InstallDir "runtime"
    $node = Join-Path $runtime "node\node.exe"
    $python = Join-Path $runtime "python\python.exe"
    $nodeExternal = Join-Path $runtime "node.external"
    $pythonExternal = Join-Path $runtime "python.external"
    if (Test-Path -LiteralPath $nodeExternal -PathType Leaf) { $node = [IO.File]::ReadAllText($nodeExternal).TrimEnd([char[]]"`r`n") }
    if (Test-Path -LiteralPath $pythonExternal -PathType Leaf) { $python = [IO.File]::ReadAllText($pythonExternal).TrimEnd([char[]]"`r`n") }
    $nodePath = Join-Path $runtime "node.path"
    $pythonPath = Join-Path $runtime "python.path"
    if ((Test-Path -LiteralPath $nodePath -PathType Leaf) -and -not (Test-Path -LiteralPath $nodeExternal -PathType Leaf)) { $node = Join-Path ([IO.File]::ReadAllText($nodePath).TrimEnd([char[]]"`r`n")) "node.exe" }
    if ((Test-Path -LiteralPath $pythonPath -PathType Leaf) -and -not (Test-Path -LiteralPath $pythonExternal -PathType Leaf)) { $python = Join-Path ([IO.File]::ReadAllText($pythonPath).TrimEnd([char[]]"`r`n")) "python.exe" }
    Write-Host "Node: $node"
    Write-Host "Node packages: $(Join-Path $runtime 'node\node_modules')"
    Write-Host "Python: $python"
    Write-Host "Python packages: $(Join-Path $runtime 'python-site')"
    if ($AssumeYes) { return }
    if ([Console]::IsInputRedirected) { throw "Cannot confirm the existing installation without a terminal. Re-run with -Yes after reviewing the target." }
    $answer = Read-Host "$Action [y/N]"
    if ($answer -notin @("y", "Y", "yes", "YES")) { throw "Cancelled; the existing installation was not changed." }
}

function Ensure-NodeCommand {
    param([string]$Directory)
    $runtime = Join-Path $Directory "runtime"
    $reference = Join-Path $runtime "node.external"
    if (-not (Test-Path -LiteralPath $reference -PathType Leaf)) { return }
    $executable = [IO.File]::ReadAllText($reference).TrimEnd([char[]]"`r`n")
    $prefix = Join-Path $runtime "node"
    New-Item -ItemType Directory -Force -Path $prefix | Out-Null
    $shim = Join-Path $prefix "node.cmd"
    [IO.File]::WriteAllText($shim, "@echo off`r`n`"$executable`" %*`r`nexit /b %errorlevel%`r`n", (New-Object Text.UTF8Encoding $false))
}

function Test-DevoPackageRuntimes {
    param([string]$Directory)
    $receipt = Join-Path $Directory "runtime\packages-runtime.json"
    if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) { return }
    $requirements = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
    $runtime = Join-Path $Directory "runtime"
    if ($requirements.nodeAbi) {
        $node = Join-Path $runtime "node\node.exe"
        $external = Join-Path $runtime "node.external"
        $reference = Join-Path $runtime "node.path"
        if (Test-Path -LiteralPath $external -PathType Leaf) { $node = [IO.File]::ReadAllText($external).TrimEnd([char[]]"`r`n") }
        if ((Test-Path -LiteralPath $reference -PathType Leaf) -and -not (Test-Path -LiteralPath $external -PathType Leaf)) { $node = Join-Path ([IO.File]::ReadAllText($reference).TrimEnd([char[]]"`r`n")) "node.exe" }
        $oldOptions = $env:NODE_OPTIONS
        $oldPath = $env:NODE_PATH
        try {
            $env:NODE_OPTIONS = $null
            $env:NODE_PATH = $null
            $abi = (& $node -p "process.versions.modules" 2>$null | Select-Object -First 1).Trim()
        } finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldPath }
        if ($abi -ne [string]$requirements.nodeAbi) { throw "The selected Node.js runtime has ABI $abi, but this offline bundle's Node packages require ABI $($requirements.nodeAbi). Use the matching DEVO_NODE or prepare packages for the bundled runtime." }
    }
    if ($requirements.python) {
        $python = Join-Path $runtime "python\python.exe"
        $external = Join-Path $runtime "python.external"
        $reference = Join-Path $runtime "python.path"
        if (Test-Path -LiteralPath $external -PathType Leaf) { $python = [IO.File]::ReadAllText($external).TrimEnd([char[]]"`r`n") }
        if ((Test-Path -LiteralPath $reference -PathType Leaf) -and -not (Test-Path -LiteralPath $external -PathType Leaf)) { $python = Join-Path ([IO.File]::ReadAllText($reference).TrimEnd([char[]]"`r`n")) "python.exe" }
        $version = (& $python -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null | Select-Object -First 1).Trim()
        $expected = ([string]$requirements.python).Split('.')[0..1] -join '.'
        if ($version -ne $expected) { throw "The selected Python runtime is $version, but this offline bundle's Python packages require $expected. Use the matching DEVO_PYTHON or prepare packages for the bundled runtime." }
    }
}

function Install-DevoBundle {
    param([string]$Source, [string]$InstallDir)
    Confirm-DevoExistingChange -Action "Install or update devo?" -InstallDir $InstallDir
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $stage = Join-Path $InstallDir (".devo-install-" + [guid]::NewGuid().ToString("N"))
    $fresh = Join-Path $stage "new"
    $backup = Join-Path $stage "old"
    New-Item -ItemType Directory -Path $fresh, $backup -Force | Out-Null
    $names = @("runtime", "tui", "rg.exe")
    if (Test-Path -LiteralPath (Join-Path $Source "devo-web-mcp.exe") -PathType Leaf) {
        $names += "devo-web-mcp.exe"
    }
    $names += @("devo.exe", "devo-windows-sandbox-setup.exe", "devo-command-runner.exe")
    $changed = @()
    try {
        foreach ($name in @("devo.exe", "devo-windows-sandbox-setup.exe", "devo-command-runner.exe", "runtime\node\node.exe", "runtime\python\python.exe")) {
            $existing = Join-Path $InstallDir $name
            if (Test-Path -LiteralPath $existing) {
                $handle = [IO.File]::Open($existing, 'Open', 'ReadWrite', 'None')
                $handle.Dispose()
            }
        }
        foreach ($name in $names) {
            $component = Join-Path $Source $name
            if (-not (Test-Path -LiteralPath $component)) { throw "Incomplete Devo archive: missing $name." }
            Copy-Item -LiteralPath $component -Destination (Join-Path $fresh $name) -Recurse
        }
        foreach ($kind in @("node", "python")) {
            if ($ExternalRuntimes[$kind]) { continue }
            $previous = Join-Path $InstallDir "runtime\$kind.external"
            if (Test-Path -LiteralPath $previous -PathType Leaf) {
                $recorded = [IO.File]::ReadAllText($previous).TrimEnd([char[]]"`r`n")
                $variable = if ($kind -eq "node") { "DEVO_NODE" } else { "DEVO_PYTHON" }
                $ExternalRuntimes[$kind] = Resolve-ExternalRuntime -Variable $variable -Value $recorded -InstallDir $InstallDir
            }
        }
        Set-ExternalRuntimes -Directory $fresh
        $packageMerger = Join-Path $fresh "runtime\merge-packages.mjs"
        if (Test-Path -LiteralPath $packageMerger -PathType Leaf) {
            $bundleNode = Join-Path $fresh "runtime\node\node.exe"
            $externalNode = Join-Path $fresh "runtime\node.external"
            $nodeReference = Join-Path $fresh "runtime\node.path"
            if (Test-Path -LiteralPath $externalNode -PathType Leaf) { $bundleNode = [IO.File]::ReadAllText($externalNode).TrimEnd([char[]]"`r`n") }
            if ((Test-Path -LiteralPath $nodeReference -PathType Leaf) -and -not (Test-Path -LiteralPath $externalNode -PathType Leaf)) { $bundleNode = Join-Path ([IO.File]::ReadAllText($nodeReference).TrimEnd([char[]]"`r`n")) "node.exe" }
            & $bundleNode $packageMerger full-upgrade (Join-Path $InstallDir "runtime") (Join-Path $fresh "runtime") "" "" "" "" "" ""
            if ($LASTEXITCODE -ne 0) { throw "Cannot preserve existing Python and Node packages during upgrade." }
        } else {
            Preserve-UserPackages -OldRoot $InstallDir -NewRoot $fresh
        }
        Test-DevoPackageRuntimes -Directory $fresh
        Ensure-NodeCommand -Directory $fresh
        if (-not (Test-DevoBundle -Directory $fresh)) { throw "Incomplete Devo archive. Download the complete runtime bundle." }
        foreach ($name in $names) {
            $destination = Join-Path $InstallDir $name
            if (Test-Path -LiteralPath $destination) { Move-Item -LiteralPath $destination -Destination (Join-Path $backup $name) }
            $changed += $name
            Move-Item -LiteralPath (Join-Path $fresh $name) -Destination $destination
        }
    } catch {
        [array]::Reverse($changed)
        foreach ($name in $changed) {
            $destination = Join-Path $InstallDir $name
            if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Recurse }
            $previous = Join-Path $backup $name
            if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $destination }
        }
        throw "Devo installation failed: $($_.Exception.Message). Close running Devo apps and terminals, then retry."
    } finally {
        if ([IO.Path]::GetFullPath($stage).StartsWith([IO.Path]::GetFullPath($InstallDir) + [IO.Path]::DirectorySeparatorChar)) {
            Remove-Item -LiteralPath $stage -Recurse -ErrorAction SilentlyContinue
        }
    }
}

function Install-DevoOffline {
    param(
        [string]$AssetDir,
        [string]$InstallDir,
        [string]$TempRoot
    )

    $localExe = Join-Path $AssetDir "devo.exe"
    if (Test-Path $localExe) {
        Install-DevoBundle -Source $AssetDir -InstallDir $InstallDir
        return
    }

    $target = Get-Target
    $archive = Get-FirstMatchingFile -Directory $AssetDir -Pattern "devo-tui-v*-${target}.zip"
    if (-not $archive) {
        Write-Error "Offline devo asset not found. Place devo-tui-*-${target}.zip or devo.exe next to install.ps1."
    }

    Write-Host "Installing devo from offline archive: $($archive.FullName)"
    $checksumFile = Join-Path $AssetDir "SHA256SUMS.txt"
    if (Test-Path -LiteralPath $checksumFile) { Test-ArchiveChecksum -Archive $archive.FullName -ChecksumFile $checksumFile -AssetName $archive.Name }
    $devoTmpDir = Join-Path $TempRoot "devo-offline"
    New-Item -ItemType Directory -Force -Path $devoTmpDir | Out-Null
    [IO.Compression.ZipFile]::ExtractToDirectory($archive.FullName, $devoTmpDir)

    $exe = Get-ChildItem -Recurse -Filter "devo.exe" -Path $devoTmpDir | Select-Object -First 1
    if (-not $exe) {
        Write-Error "devo.exe not found in the offline archive"
    }

    Install-DevoBundle -Source $exe.DirectoryName -InstallDir $InstallDir
}


function Get-PackageInfoValue {
    param([string]$Path, [string]$Name)
    $line = Get-Content -LiteralPath $Path | Where-Object { $_ -match ("^" + [regex]::Escape($Name) + " ") } | Select-Object -First 1
    if (-not $line) { throw "Offline package kit is missing '$Name' metadata." }
    return $line.Substring($Name.Length).Trim()
}

function Test-PackageKitChecksum {
    param([string]$KitDir, [string]$Name)
    $file = Join-Path $KitDir $Name
    $checksumFile = Join-Path $KitDir "SHA256SUMS.txt"
    $line = Get-Content -LiteralPath $checksumFile | Where-Object { $_ -match ("^[a-fA-F0-9]{64}  " + [regex]::Escape($Name) + "$") } | Select-Object -First 1
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or -not $line -or (Get-Sha256Hex $file) -ine $line.Substring(0, 64)) {
        throw "Offline package kit SHA-256 verification failed: $Name"
    }
}

function Apply-OfflinePackages {
    param([string]$PackageDir, [string]$InstallDir, [string]$TempRoot)
    $devoPath = Join-Path $InstallDir "devo.exe"
    $runtimeManifestPath = Join-Path $InstallDir "runtime\manifest.json"
    if (-not (Test-Path -LiteralPath $devoPath -PathType Leaf) -or -not (Test-Path -LiteralPath $runtimeManifestPath -PathType Leaf)) {
        throw "No complete devo installation found at $InstallDir"
    }
    $info = Join-Path $PackageDir "devo-packages-v1.txt"
    $packagesFile = Join-Path $PackageDir "packages.json"
    $sums = Join-Path $PackageDir "SHA256SUMS.txt"
    if (-not (Test-Path -LiteralPath $info -PathType Leaf) -or -not (Test-Path -LiteralPath $packagesFile -PathType Leaf) -or -not (Test-Path -LiteralPath $sums -PathType Leaf)) {
        throw "Offline package kit is incomplete."
    }
    Write-Host "Existing packages omitted from this update are preserved. Packages selected directly or as dependencies may update existing packages with the same names."
    Confirm-DevoExistingChange -Action "Apply this offline package kit?" -InstallDir $InstallDir
    $infoLines = [IO.File]::ReadAllLines($info)
    if ($infoLines.Count -ne 8 -or $infoLines[0] -cne "devo-packages-v1") { throw "Offline package kit metadata is invalid." }
    foreach ($key in @("version", "target", "node", "node-abi", "python", "node-packages", "python-packages")) {
        if (@($infoLines | Where-Object { $_ -match ("^" + [regex]::Escape($key) + " ") }).Count -ne 1) { throw "Offline package kit must contain one '$key' field." }
    }
    foreach ($name in @("devo-packages-v1.txt", "packages.json", "merge-packages.mjs", "python-site.zip", "node-global.zip")) {
        Test-PackageKitChecksum -KitDir $PackageDir -Name $name
    }
    $installed = Get-Content -LiteralPath $runtimeManifestPath -Raw | ConvertFrom-Json
    $kitVersion = Get-PackageInfoValue -Path $info -Name "version"
    $kitTarget = Get-PackageInfoValue -Path $info -Name "target"
    $kitNode = Get-PackageInfoValue -Path $info -Name "node"
    $kitNodeAbi = Get-PackageInfoValue -Path $info -Name "node-abi"
    $kitPython = Get-PackageInfoValue -Path $info -Name "python"
    $nodePackages = Get-PackageInfoValue -Path $info -Name "node-packages"
    $pythonPackages = Get-PackageInfoValue -Path $info -Name "python-packages"
    if ($kitVersion -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$' -or $kitNode -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$' -or $kitPython -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$') { throw "Offline package kit runtime metadata is invalid." }
    if ($nodePackages -notin @("0", "1") -or $pythonPackages -notin @("0", "1") -or ($kitNodeAbi -ne "none" -and $kitNodeAbi -cnotmatch '^[0-9]+$')) { throw "Offline package kit package flags or Node ABI are invalid." }
    $installedVersion = "v$($installed.version.ToString().TrimStart('v'))"
    if ($kitVersion -ne $installedVersion) { throw "Package kit targets devo $kitVersion, but this installation is devo $installedVersion. Prepare a full offline upgrade kit." }
    if ($kitTarget -ne (Get-Target)) { throw "Package kit target $kitTarget does not match this computer." }

    $runtime = Join-Path $InstallDir "runtime"
    $node = Join-Path $runtime "node\node.exe"
    $python = Join-Path $runtime "python\python.exe"
    $nodeExternal = Join-Path $runtime "node.external"
    $pythonExternal = Join-Path $runtime "python.external"
    $nodeReference = Join-Path $runtime "node.path"
    $pythonReference = Join-Path $runtime "python.path"
    if (Test-Path -LiteralPath $nodeExternal -PathType Leaf) { $node = [IO.File]::ReadAllText($nodeExternal).TrimEnd([char[]]"`r`n") }
    if (Test-Path -LiteralPath $pythonExternal -PathType Leaf) { $python = [IO.File]::ReadAllText($pythonExternal).TrimEnd([char[]]"`r`n") }
    if ((Test-Path -LiteralPath $nodeReference -PathType Leaf) -and -not (Test-Path -LiteralPath $nodeExternal -PathType Leaf)) { $node = Join-Path ([IO.File]::ReadAllText($nodeReference).TrimEnd([char[]]"`r`n")) "node.exe" }
    if ((Test-Path -LiteralPath $pythonReference -PathType Leaf) -and -not (Test-Path -LiteralPath $pythonExternal -PathType Leaf)) { $python = Join-Path ([IO.File]::ReadAllText($pythonReference).TrimEnd([char[]]"`r`n")) "python.exe" }
    if ($nodePackages -eq "1") {
        $actualNode = (& $node -p "process.versions.node" 2>$null | Select-Object -First 1).Trim()
        $actualAbi = (& $node -p "process.versions.modules" 2>$null | Select-Object -First 1).Trim()
        if (-not $actualNode -or $actualNode.Split('.')[0] -ne $kitNode.Split('.')[0] -or $actualAbi -ne $kitNodeAbi) { throw "Package kit requires Node.js $kitNode (ABI $kitNodeAbi), but the selected runtime reports $actualNode (ABI $actualAbi)." }
    }
    if ($pythonPackages -eq "1") {
        $actualPython = (& $python -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null | Select-Object -First 1).Trim()
        $kitPythonMinor = ($kitPython.Split('.')[0..1] -join '.')
        if (-not $actualPython -or $actualPython -ne $kitPythonMinor) { throw "Package kit requires Python $kitPythonMinor, but the selected runtime reports $actualPython." }
    }
    try { $manifest = Get-Content -LiteralPath $packagesFile -Raw | ConvertFrom-Json } catch { throw "Offline package manifest is invalid JSON." }
    if ($manifest.schema -ne 1 -or $manifest.python -isnot [Array] -or $manifest.node -isnot [Array]) { throw "Offline package manifest is invalid." }
    foreach ($package in $manifest.python) {
        if ($package -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9_,.-]+\])?==[A-Za-z0-9][A-Za-z0-9.+!-]*$' -or $package -match '==.*[xX*]') { throw "Offline Python package is not pinned to an exact version: $package" }
    }
    foreach ($package in $manifest.node) {
        if ($package -cnotmatch '^(?:@[A-Za-z0-9._~-]+/)?[A-Za-z0-9._~-]+@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$') { throw "Offline Node package is not pinned to an exact version: $package" }
    }
    if (($manifest.node.Count -gt 0) -ne ($nodePackages -eq "1") -or ($manifest.python.Count -gt 0) -ne ($pythonPackages -eq "1")) { throw "Offline package manifest does not match its package flags." }

    $stage = Join-Path $InstallDir (".devo-packages-" + [guid]::NewGuid().ToString("N"))
    $extract = Join-Path $stage "extract"
    $new = Join-Path $stage "new"
    $old = Join-Path $stage "old"
    New-Item -ItemType Directory -Path $extract, $new, $old -Force | Out-Null
    $changed = @()
    try {
        foreach ($archive in @("python-site.zip", "node-global.zip")) {
            $zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $PackageDir $archive))
            try {
                foreach ($entry in $zip.Entries) {
                    $relative = $entry.FullName.Replace('/', '\')
                    if ([IO.Path]::IsPathRooted($relative) -or $relative.Split('\') -contains '..') { throw "Offline package archive contains an unsafe path: $($entry.FullName)" }
                }
            } finally { $zip.Dispose() }
            $destination = Join-Path $extract ([IO.Path]::GetFileNameWithoutExtension($archive))
            [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $PackageDir $archive), $destination)
        }
        $site = Join-Path $extract "python-site\python-site"
        $nodeGlobal = Join-Path $extract "node-global\node-global"
        if (-not (Test-Path -LiteralPath $site -PathType Container) -or -not (Test-Path -LiteralPath $nodeGlobal -PathType Container)) { throw "Offline package kit archives are incomplete." }
        if ($pythonPackages -eq "1" -and -not (Get-ChildItem -LiteralPath $site -File -Recurse | Select-Object -First 1)) { throw "Offline package kit contains no Python package files." }
        if ($nodePackages -eq "1" -and -not (Test-Path -LiteralPath (Join-Path $nodeGlobal "node_modules") -PathType Container)) { throw "Offline package kit is missing its Node global modules." }
        $newRuntime = Join-Path $new "runtime"
        New-Item -ItemType Directory -Path $newRuntime -Force | Out-Null
        & $node (Join-Path $PackageDir "merge-packages.mjs") package-kit $runtime $newRuntime $site $nodeGlobal $packagesFile $kitNode $kitNodeAbi $kitPython
        if ($LASTEXITCODE -ne 0) { throw "Cannot merge offline package kit with the installed package trees." }

        foreach ($relative in @("runtime\python-site", "runtime\node", "runtime\packages.json", "runtime\packages-runtime.json")) {
            $destination = Join-Path $InstallDir $relative
            $previous = Join-Path $old $relative
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $previous) | Out-Null
            if (Test-Path -LiteralPath $destination) { Move-Item -LiteralPath $destination -Destination $previous }
            $changed += $relative
            Move-Item -LiteralPath (Join-Path $new $relative) -Destination $destination
        }
        Ensure-NodeCommand -Directory $InstallDir
    } catch {
        [array]::Reverse($changed)
        foreach ($relative in $changed) {
            $destination = Join-Path $InstallDir $relative
            if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Recurse -Force }
            $previous = Join-Path $old $relative
            if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $destination }
        }
        throw "Offline package update failed: $($_.Exception.Message)"
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host "Updated agent Python and Node packages at $InstallDir."
}

# ── Install ──────────────────────────────────────────────────────────────
function Main {
    Print-Banner

    $tmpDir = Join-Path $env:TEMP ("devo-install-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

    try {
        $installDir = if ($env:DEVO_INSTALL_DIR) { $env:DEVO_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\devo" }

        $installDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($installDir)
        $ExternalRuntimes = @{
            node = Resolve-ExternalRuntime -Variable DEVO_NODE -Value $env:DEVO_NODE -InstallDir $installDir
            python = Resolve-ExternalRuntime -Variable DEVO_PYTHON -Value $env:DEVO_PYTHON -InstallDir $installDir
        }

        if ($OfflinePackages) {
            Apply-OfflinePackages -PackageDir $OfflinePackages -InstallDir $installDir -TempRoot $tmpDir
        } elseif ($Offline) {
            $assetDir = Get-InstallerAssetDir
            Write-Host "Offline asset directory: $assetDir"
            Install-DevoOffline -AssetDir $assetDir -InstallDir $installDir -TempRoot $tmpDir
        } else {
            $target = Get-Target
            $version = Resolve-Version
            Write-VersionTransition -InstallDir $installDir -TargetVersion $version

            Install-DevoOnline -Target $target -ResolvedVersion $version -InstallDir $installDir -TempRoot $tmpDir
        }

        if ($env:DEVO_NO_MODIFY_PATH -ne "1") { Add-InstallDirToPath -InstallDir $installDir }

        Write-Host "Installed devo to ${installDir}\devo.exe"
        if ($env:DEVO_NO_MODIFY_PATH -ne "1") {
            Write-Host "PATH was updated for future terminals."
            Write-Host "Open a new terminal, or run:"
            Write-Host "  `$env:Path = `"$installDir;`$env:Path`""
        }
        Write-Host "Run 'devo' to get started."
    }
    finally {
        if ([IO.Path]::GetFullPath($tmpDir).StartsWith([IO.Path]::GetFullPath($env:TEMP) + [IO.Path]::DirectorySeparatorChar)) {
            Remove-Item -LiteralPath $tmpDir -Recurse -ErrorAction SilentlyContinue
        }
    }
}

$ExternalRuntimes = @{}
Main
