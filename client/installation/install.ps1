# Installs or upgrades ovc on Windows. Running it again upgrades in place.
#
#   irm https://github.com/shooting-star-studio/ovc_cli/releases/latest/download/install.ps1 | iex
#
# Settings, through environment variables set before running it:
#   $env:OVC_VERSION = "0.2.0"     a specific release
#   $env:OVC_CHANNEL = "beta"      the newest release, prereleases included
#   $env:OVC_REPO                  GitHub repository to download from (default shooting-star-studio/ovc_cli)
#   $env:OVC_INSTALL_DIR           where ovc lives (default %LOCALAPPDATA%\Programs\ovc); fixed, so the
#                                  logon entry written by `ovc daemon install` survives upgrades
#   $env:OVC_ARCHIVE               install this local zip instead of downloading (testing)
#
# Works in Windows PowerShell 5.1 and PowerShell 7. Installs WinFsp (one UAC prompt) if it's missing.
# Wrapped in a script block so `irm | iex` doesn't leave variables behind or close the user's window on an error.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes Invoke-WebRequest very slow in 5.1
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $Repo = if ($env:OVC_REPO) { $env:OVC_REPO } else { 'shooting-star-studio/ovc_cli' }
  $InstallDir = if ($env:OVC_INSTALL_DIR) { $env:OVC_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\ovc' }
  $Asset = 'ovc-windows-x64.zip'
  $Exe = Join-Path $InstallDir 'ovc.exe'

  # Runs a program and returns its output. Windows PowerShell 5.1 turns a native program's stderr into
  # terminating errors while ErrorActionPreference is Stop, so relax it for the call.
  function Invoke-Native([string]$Path, [string[]]$Arguments) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { return (& $Path @Arguments 2>&1 | Out-String) } finally { $ErrorActionPreference = $old }
  }

  if (-not [Environment]::Is64BitOperatingSystem) { throw 'ovc needs 64-bit Windows' }
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { Write-Warning 'ARM64 Windows: ovc runs as x64 under emulation' }

  # ------------------------------------------------------------------ WinFsp

  function Get-WinFspDir {
    foreach ($key in 'HKLM:\SOFTWARE\WOW6432Node\WinFsp', 'HKLM:\SOFTWARE\WinFsp') {
      $dir = (Get-ItemProperty -Path $key -Name InstallDir -ErrorAction SilentlyContinue).InstallDir
      if ($dir -and (Test-Path (Join-Path $dir 'bin\winfsp-x64.dll'))) { return $dir }
    }
    return $null
  }

  if (Get-WinFspDir) {
    Write-Host 'WinFsp is installed'
  } else {
    Write-Host 'ovc needs WinFsp (https://winfsp.dev) for mounts; installing it (Windows asks for permission)'
    try {
      if (Get-Command winget -ErrorAction SilentlyContinue) {
        Invoke-Native 'winget' @('install', '--id', 'WinFsp.WinFsp', '--exact', '--silent', '--accept-package-agreements', '--accept-source-agreements') | Write-Host
      } else {
        # no winget (e.g. Windows Server): the signed MSI from WinFsp's latest GitHub release
        $release = Invoke-RestMethod -UseBasicParsing 'https://api.github.com/repos/winfsp/winfsp/releases/latest'
        $msiAsset = $release.assets | Where-Object { $_.name -like '*.msi' } | Select-Object -First 1
        if (-not $msiAsset) { throw 'no MSI in the latest WinFsp release' }
        $msi = Join-Path ([IO.Path]::GetTempPath()) $msiAsset.name
        Invoke-WebRequest -UseBasicParsing -Uri $msiAsset.browser_download_url -OutFile $msi
        $p = Start-Process msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qb', '/norestart') -Verb RunAs -Wait -PassThru
        Remove-Item $msi -ErrorAction SilentlyContinue
        if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "WinFsp installer exited with $($p.ExitCode)" }
      }
    } catch {
      Write-Warning "installing WinFsp failed: $($_.Exception.Message)"
    }
    # a failed WinFsp install doesn't stop ovc installing: plain-folder commands work without it
    if (-not (Get-WinFspDir)) { Write-Warning "WinFsp isn't installed; mounts won't work until it is (https://winfsp.dev)" }
  }

  # ------------------------------------------------------------------ download

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("ovc-install-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp $Asset
    $sums = Join-Path $tmp 'SHA256SUMS'
    if ($env:OVC_ARCHIVE) {
      Write-Host "installing $env:OVC_ARCHIVE"
      Copy-Item $env:OVC_ARCHIVE $zip
      # package.ts writes <archive>.sha256 next to it
      if (Test-Path "$env:OVC_ARCHIVE.sha256") { Copy-Item "$env:OVC_ARCHIVE.sha256" $sums }
    } else {
      if ($env:OVC_VERSION) {
        $base = "https://github.com/$Repo/releases/download/v$($env:OVC_VERSION.TrimStart('v'))"
      } elseif ($env:OVC_CHANNEL -eq 'beta') {
        # newest release of any kind; the list comes newest first
        $tag = (Invoke-RestMethod -UseBasicParsing "https://api.github.com/repos/$Repo/releases?per_page=1")[0].tag_name
        if (-not $tag) { throw "could not find a release of $Repo" }
        $base = "https://github.com/$Repo/releases/download/$tag"
      } else {
        $base = "https://github.com/$Repo/releases/latest/download"
      }
      Write-Host "downloading $base/$Asset"
      Invoke-WebRequest -UseBasicParsing -Uri "$base/$Asset" -OutFile $zip
      Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sums
    }

    if (Test-Path $sums) {
      $line = Get-Content $sums | Where-Object { $_ -match "\s$([regex]::Escape($Asset))$" } | Select-Object -First 1
      if (-not $line) { throw "no checksum for $Asset" }
      $want = ($line -split '\s+')[0]
      $got = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash
      if ($got -ne $want) { throw "checksum mismatch for $Asset; not installing" } # -ne ignores case
    } else {
      Write-Warning 'no checksum file next to the archive; skipping verification'
    }

    # ---------------------------------------------------------------- install

    # Windows locks running programs, so stop the daemon (it runs libexec\node.exe) before replacing files.
    $wasRunning = $false
    if (Test-Path $Exe) {
      $wasRunning = (Invoke-Native $Exe @('daemon', 'status')) -match 'daemon running'
      if ($wasRunning) { Invoke-Native $Exe @('daemon', 'stop') | Out-Null }
      $prefix = (Join-Path $InstallDir '') # trailing backslash: don't match a sibling folder like ovc-old
      $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) }
      if ($procs) {
        $procs | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue
        $procs | Where-Object { -not $_.HasExited } | Stop-Process -Force -ErrorAction SilentlyContinue
      }
    }

    # Unpack next to the install folder (same drive, so the folder moves are renames), then swap.
    $staging = "$InstallDir.new"
    $old = "$InstallDir.old"
    Remove-Item $staging, $old -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path (Split-Path $InstallDir) -Force | Out-Null
    Expand-Archive -Path $zip -DestinationPath $staging
    if (-not (Test-Path (Join-Path $staging 'ovc-windows-x64\ovc.exe'))) { throw 'archive has no ovc-windows-x64\ovc.exe' }
    if (Test-Path $InstallDir) {
      try { Move-Item $InstallDir $old } catch { throw "can't replace $InstallDir; close programs using ovc and run this again" }
    }
    Move-Item (Join-Path $staging 'ovc-windows-x64') $InstallDir
    Remove-Item $staging, $old -Recurse -Force -ErrorAction SilentlyContinue

    # PATH, for this user: new terminals pick it up; this session gets it now
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @($userPath -split ';' | Where-Object { $_ })
    if ($entries -notcontains $InstallDir) {
      [Environment]::SetEnvironmentVariable('Path', (($entries + $InstallDir) -join ';'), 'User')
      Write-Host "added $InstallDir to your PATH (open a new terminal to use it)"
    }
    if (($env:Path -split ';') -notcontains $InstallDir) { $env:Path = "$env:Path;$InstallDir" }

    Write-Host "installed $((Invoke-Native $Exe @('--version')).Trim()) to $InstallDir"

    # ---------------------------------------------------------------- daemon
    if ($wasRunning) {
      Invoke-Native $Exe @('daemon', 'restart') | Out-Null
      Write-Host 'restarted the ovc daemon'
    }
  } finally {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
