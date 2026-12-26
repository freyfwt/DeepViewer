/** Templates for bundled macOS and Windows install/uninstall scripts and metadata. */

export function buildMacInfoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>DeepViewer</string>
  <key>CFBundleDisplayName</key>
  <string>DeepViewer</string>
  <key>CFBundleIdentifier</key>
  <string>com.deepviewer.app</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>DeepViewer</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
}

export function buildMacInstallScript(version) {
  return `#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_APP="$SCRIPT_DIR/DeepViewer.app"

if [ ! -d "$SRC_APP" ]; then
  echo "Error: DeepViewer.app not found next to install.sh." >&2
  exit 1
fi

ARCH="$(uname -m)"
if [ "$ARCH" != "arm64" ]; then
  echo "Error: This DeepViewer package is built for Apple Silicon (arm64), detected: $ARCH." >&2
  exit 1
fi

# Choose /Applications if writable, otherwise ~/Applications
if [ -w "/Applications" ]; then
  TARGET_DIR="/Applications"
else
  TARGET_DIR="$HOME/Applications"
  mkdir -p "$TARGET_DIR"
fi
DEST_APP="$TARGET_DIR/DeepViewer.app"

echo "Installing DeepViewer v${version} to $DEST_APP ..."

# Gracefully stop any running DeepViewer background server before replacing files
RUNTIME_FILE="$HOME/Library/Application Support/DeepViewer/server.json"
if [ -f "$RUNTIME_FILE" ]; then
  SERVER_URL="$(sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$RUNTIME_FILE" | head -n 1 || true)"
  if [ -n "$SERVER_URL" ]; then
    curl -fsS -X POST "$SERVER_URL/api/shutdown" >/dev/null 2>&1 || true
    sleep 1
  fi
fi
osascript -e 'tell application "DeepViewer" to quit' >/dev/null 2>&1 || true
sleep 0.5

rm -rf "$DEST_APP"
ditto "$SRC_APP" "$DEST_APP"

# Clear browser quarantine attribute and apply local ad-hoc signature for Apple Silicon
xattr -dr com.apple.quarantine "$DEST_APP" >/dev/null 2>&1 || true
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$DEST_APP" >/dev/null 2>&1 || true
fi

# Refresh Finder / LaunchServices icon cache
touch "$DEST_APP"
LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ -x "$LSREG" ]; then
  "$LSREG" -f "$DEST_APP" >/dev/null 2>&1 || true
fi

echo ""
echo "✓ DeepViewer v${version} installed successfully to: $DEST_APP"
echo "  You can now open DeepViewer from Applications, Launchpad, or Spotlight."
echo "  (Your local database and settings are stored in: ~/Library/Application Support/DeepViewer)"
`;
}

export function buildMacUninstallScript() {
  return `#!/bin/bash
set -euo pipefail

RUNTIME_FILE="$HOME/Library/Application Support/DeepViewer/server.json"
if [ -f "$RUNTIME_FILE" ]; then
  SERVER_URL="$(sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$RUNTIME_FILE" | head -n 1 || true)"
  if [ -n "$SERVER_URL" ]; then
    curl -fsS -X POST "$SERVER_URL/api/shutdown" >/dev/null 2>&1 || true
    sleep 1
  fi
fi
osascript -e 'tell application "DeepViewer" to quit' >/dev/null 2>&1 || true
launchctl bootout "gui/$(id -u)/com.deepviewer.server" >/dev/null 2>&1 || true

REMOVED=0
for APP in "/Applications/DeepViewer.app" "$HOME/Applications/DeepViewer.app"; do
  if [ -d "$APP" ]; then
    rm -rf "$APP"
    echo "✓ Removed: $APP"
    REMOVED=1
  fi
done

if [ "$REMOVED" -eq 0 ]; then
  echo "No installed DeepViewer.app found."
fi
echo "Note: Local database and settings were preserved in: ~/Library/Application Support/DeepViewer"
`;
}

export function buildMacReadme(version) {
  return `DeepViewer v${version} (macOS Apple Silicon / arm64)
====================================================

Installation / 安装方式
-----------------------
1. Open Terminal (打开「终端」).
2. Run install.sh inside this extracted folder:
   sh ./install.sh
   (Tip: type "sh " with a trailing space, drag install.sh into Terminal, and press Enter.)
3. Open DeepViewer from Applications, Launchpad, or Spotlight.

Uninstall / 卸载方式
--------------------
Run:
   sh ./uninstall.sh
(Or drag DeepViewer.app from Applications to Trash. Local data in
~/Library/Application Support/DeepViewer is preserved.)
`;
}

export function buildWinInstallBat() {
  return [
    '@echo off',
    'setlocal',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*',
    'set "EXIT_CODE=%ERRORLEVEL%"',
    'if %EXIT_CODE% NEQ 0 (',
    '  echo.',
    '  echo Installation failed. Please check the error message above.',
    '  if "%~1"=="" pause',
    '  exit /b %EXIT_CODE%',
    ')',
    'if "%~1"=="" (',
    '  echo.',
    '  pause',
    ')',
    'exit /b 0',
    '',
  ].join('\r\n');
}

export function buildWinUninstallBat() {
  return [
    '@echo off',
    'setlocal',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*',
    'set "EXIT_CODE=%ERRORLEVEL%"',
    'if %EXIT_CODE% NEQ 0 (',
    '  echo.',
    '  echo Uninstall failed. Please check the error message above.',
    '  if "%~1"=="" pause',
    '  exit /b %EXIT_CODE%',
    ')',
    'if "%~1"=="" (',
    '  echo.',
    '  pause',
    ')',
    'exit /b 0',
    '',
  ].join('\r\n');
}

export function buildWinInstallPs1(version) {
  return `$ErrorActionPreference = 'Stop'

$DefaultInstallDir = Join-Path $env:LOCALAPPDATA 'Programs\\DeepViewer'
$CustomDir = $null

for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  if ($arg -eq '--help' -or $arg -eq '-h' -or $arg -eq '-Help' -or $arg -eq '/?') {
    Write-Host "Usage: install.bat [--dir <path>]"
    Write-Host "       powershell -ExecutionPolicy Bypass -File .\\install.ps1 [--dir <path>]"
    Write-Host ""
    Write-Host "Options:"
    Write-Host "  --dir, -Dir, -d <path>  Install DeepViewer into a custom directory"
    Write-Host "                          (default: $DefaultInstallDir)"
    Write-Host "  --help, -h              Show this help message"
    exit 0
  } elseif ($arg -eq '--dir' -or $arg -eq '-Dir' -or $arg -eq '-d') {
    if ($i + 1 -ge $args.Count -or [string]::IsNullOrWhiteSpace([string]$args[$i + 1])) {
      Write-Error "Missing value for $arg. Example: install.bat --dir \`"D:\\Apps\\DeepViewer\`""
      exit 1
    }
    $i++
    $CustomDir = [string]$args[$i]
  } elseif ($arg -match '^(?:--dir|-dir|-d)=(.*)$') {
    if ([string]::IsNullOrWhiteSpace($Matches[1])) {
      Write-Error "Missing value for --dir. Example: install.bat --dir \`"D:\\Apps\\DeepViewer\`""
      exit 1
    }
    $CustomDir = $Matches[1]
  } else {
    Write-Error "Unknown argument: $arg. Run 'install.bat --help' for usage."
    exit 1
  }
}

function Resolve-NormalizedPath {
  param([string]$RawPath)
  $trimmed = $RawPath.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($trimmed)) {
    throw "Install directory path cannot be empty."
  }
  if ($trimmed -match '^[A-Za-z]:$') {
    $trimmed = "$trimmed\\"
  }
  if (-not [System.IO.Path]::IsPathRooted($trimmed) -and $trimmed -notmatch '^[A-Za-z]:') {
    $trimmed = Join-Path (Get-Location).Path $trimmed
  }
  $full = [System.IO.Path]::GetFullPath($trimmed)
  $root = [System.IO.Path]::GetPathRoot($full)
  if ($full.Length -gt $root.Length) {
    $full = $full.TrimEnd('\\', '/')
  }
  return $full
}

$ScriptDir = Resolve-NormalizedPath (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PayloadDir = Join-Path $ScriptDir 'payload'
$ExeSource = Join-Path $PayloadDir 'DeepViewer.exe'

if (-not (Test-Path $ExeSource)) {
  Write-Error "payload\\DeepViewer.exe not found next to install.ps1."
  exit 1
}

$InstallDir = if ($CustomDir) { Resolve-NormalizedPath $CustomDir } else { Resolve-NormalizedPath $DefaultInstallDir }

# Safety checks to prevent accidentally wiping drive roots, system directories, or unrelated folders
$InstallRoot = [System.IO.Path]::GetPathRoot($InstallDir)
if ($InstallDir -ieq $InstallRoot) {
  Write-Error "Refusing to install directly into a drive root ('$InstallDir'). Specify a subfolder such as '$($InstallRoot)DeepViewer'."
  exit 1
}

$ProtectedDirs = @(
  $env:USERPROFILE,
  $env:LOCALAPPDATA,
  $env:APPDATA,
  $env:ProgramFiles,
  \${env:ProgramFiles(x86)},
  $env:WINDIR
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { Resolve-NormalizedPath $_ }

if ($ProtectedDirs -contains $InstallDir) {
  Write-Error "Refusing to install directly into protected directory '$InstallDir'. Specify a subfolder such as '$InstallDir\\DeepViewer'."
  exit 1
}

if (
  $InstallDir -ieq $ScriptDir -or
  $InstallDir.StartsWith("$ScriptDir\\", [System.StringComparison]::OrdinalIgnoreCase) -or
  $ScriptDir.StartsWith("$InstallDir\\", [System.StringComparison]::OrdinalIgnoreCase)
) {
  Write-Error "Install directory '$InstallDir' cannot be or overlap with the extracted installer folder '$ScriptDir'."
  exit 1
}

if (Test-Path $InstallDir) {
  if (-not (Test-Path $InstallDir -PathType Container)) {
    Write-Error "Target path '$InstallDir' already exists and is a file, not a directory."
    exit 1
  }
  $ExistingEntries = @(Get-ChildItem -Path $InstallDir -Force -ErrorAction SilentlyContinue)
  if ($ExistingEntries.Count -gt 0 -and -not (Test-Path (Join-Path $InstallDir 'DeepViewer.exe'))) {
    Write-Error "Target directory '$InstallDir' already exists and is not empty (and does not contain an existing DeepViewer installation). Please choose an empty folder or a subfolder such as '$InstallDir\\DeepViewer'."
    exit 1
  }
}

Write-Host "Installing DeepViewer v${version} to $InstallDir ..."

# Record previous install location if moving to a new directory
$UninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DeepViewer'
$PreviousInstallDir = $null
if (Test-Path $UninstallKey) {
  try {
    $prevProp = (Get-ItemProperty -Path $UninstallKey -Name 'InstallLocation' -ErrorAction SilentlyContinue).InstallLocation
    if (-not [string]::IsNullOrWhiteSpace($prevProp)) {
      $PreviousInstallDir = Resolve-NormalizedPath $prevProp
    }
  } catch {}
}

# Gracefully stop any running DeepViewer server or window before replacing files
$RuntimeFile = Join-Path $env:APPDATA 'DeepViewer\\server.json'
if (Test-Path $RuntimeFile) {
  try {
    $rt = Get-Content -Raw $RuntimeFile | ConvertFrom-Json
    if ($rt.url) {
      Invoke-RestMethod -Method Post -Uri "$($rt.url)/api/shutdown" -TimeoutSec 2 | Out-Null
      Start-Sleep -Milliseconds 600
    }
  } catch {}
}
Get-Process -Name 'DeepViewer' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

if (Test-Path $InstallDir) {
  Remove-Item -Path $InstallDir -Recurse -Force
}
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
Copy-Item -Path (Join-Path $PayloadDir '*') -Destination $InstallDir -Recurse -Force

# Copy uninstall script into install directory so Windows Apps & Features can invoke it
$UninstallSrc = Join-Path $ScriptDir 'uninstall.ps1'
if (Test-Path $UninstallSrc) {
  Copy-Item -Path $UninstallSrc -Destination (Join-Path $InstallDir 'uninstall.ps1') -Force
}

# Remove browser Mark-of-the-Web (Zone.Identifier) from installed binaries
Get-ChildItem -Path $InstallDir -Recurse -File | ForEach-Object {
  try { Unblock-File -Path $_.FullName -ErrorAction SilentlyContinue } catch {}
}

$InstalledExe = Join-Path $InstallDir 'DeepViewer.exe'
$WshShell = New-Object -ComObject WScript.Shell

$DesktopDir = [Environment]::GetFolderPath('Desktop')
if (Test-Path $DesktopDir) {
  $sc = $WshShell.CreateShortcut((Join-Path $DesktopDir 'DeepViewer.lnk'))
  $sc.TargetPath = $InstalledExe
  $sc.WorkingDirectory = $InstallDir
  $sc.IconLocation = "$InstalledExe,0"
  $sc.Description = 'DeepViewer - AI PR Code Review Workbench'
  $sc.Save()
}

$StartMenuDir = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'
if (Test-Path $StartMenuDir) {
  $sc = $WshShell.CreateShortcut((Join-Path $StartMenuDir 'DeepViewer.lnk'))
  $sc.TargetPath = $InstalledExe
  $sc.WorkingDirectory = $InstallDir
  $sc.IconLocation = "$InstalledExe,0"
  $sc.Description = 'DeepViewer - AI PR Code Review Workbench'
  $sc.Save()
}

# Register per-user Uninstall entry for Windows Settings -> Apps
New-Item -Path $UninstallKey -Force | Out-Null
Set-ItemProperty -Path $UninstallKey -Name 'DisplayName' -Value 'DeepViewer'
Set-ItemProperty -Path $UninstallKey -Name 'DisplayVersion' -Value '${version}'
Set-ItemProperty -Path $UninstallKey -Name 'Publisher' -Value 'DeepViewer'
Set-ItemProperty -Path $UninstallKey -Name 'DisplayIcon' -Value "$InstalledExe,0"
Set-ItemProperty -Path $UninstallKey -Name 'InstallLocation' -Value $InstallDir
Set-ItemProperty -Path $UninstallKey -Name 'UninstallString' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \`"$InstallDir\\uninstall.ps1\`""
Set-ItemProperty -Path $UninstallKey -Name 'NoModify' -Value 1 -Type DWord
Set-ItemProperty -Path $UninstallKey -Name 'NoRepair' -Value 1 -Type DWord

Write-Host ""
Write-Host "DeepViewer v${version} installed successfully to: $InstallDir" -ForegroundColor Green
if ($PreviousInstallDir -and ($PreviousInstallDir -ine $InstallDir) -and (Test-Path $PreviousInstallDir)) {
  Write-Host "Note: A previous installation still exists at '$PreviousInstallDir'; you may remove it manually if no longer needed." -ForegroundColor Yellow
}
Write-Host "You can now double-click DeepViewer on your Desktop or Start Menu."
Write-Host "(Local database and settings are stored in: $env:APPDATA\\DeepViewer)"
`;
}

export function buildWinUninstallPs1() {
  return `$ErrorActionPreference = 'Stop'

$DefaultInstallDir = Join-Path $env:LOCALAPPDATA 'Programs\\DeepViewer'
$CustomDir = $null

for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  if ($arg -eq '--help' -or $arg -eq '-h' -or $arg -eq '-Help' -or $arg -eq '/?') {
    Write-Host "Usage: uninstall.bat [--dir <path>]"
    Write-Host "       powershell -ExecutionPolicy Bypass -File .\\uninstall.ps1 [--dir <path>]"
    Write-Host ""
    Write-Host "Options:"
    Write-Host "  --dir, -Dir, -d <path>  Uninstall DeepViewer from a specific directory"
    Write-Host "                          (defaults to registered InstallLocation or $DefaultInstallDir)"
    Write-Host "  --help, -h              Show this help message"
    exit 0
  } elseif ($arg -eq '--dir' -or $arg -eq '-Dir' -or $arg -eq '-d') {
    if ($i + 1 -ge $args.Count -or [string]::IsNullOrWhiteSpace([string]$args[$i + 1])) {
      Write-Error "Missing value for $arg. Example: uninstall.bat --dir \`"D:\\Apps\\DeepViewer\`""
      exit 1
    }
    $i++
    $CustomDir = [string]$args[$i]
  } elseif ($arg -match '^(?:--dir|-dir|-d)=(.*)$') {
    if ([string]::IsNullOrWhiteSpace($Matches[1])) {
      Write-Error "Missing value for --dir. Example: uninstall.bat --dir \`"D:\\Apps\\DeepViewer\`""
      exit 1
    }
    $CustomDir = $Matches[1]
  } else {
    Write-Error "Unknown argument: $arg. Run 'uninstall.bat --help' for usage."
    exit 1
  }
}

function Resolve-NormalizedPath {
  param([string]$RawPath)
  $trimmed = $RawPath.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($trimmed)) {
    return $null
  }
  if ($trimmed -match '^[A-Za-z]:$') {
    $trimmed = "$trimmed\\"
  }
  if (-not [System.IO.Path]::IsPathRooted($trimmed) -and $trimmed -notmatch '^[A-Za-z]:') {
    $trimmed = Join-Path (Get-Location).Path $trimmed
  }
  $full = [System.IO.Path]::GetFullPath($trimmed)
  $root = [System.IO.Path]::GetPathRoot($full)
  if ($full.Length -gt $root.Length) {
    $full = $full.TrimEnd('\\', '/')
  }
  return $full
}

$ErrorActionPreference = 'SilentlyContinue'

$ScriptDir = Resolve-NormalizedPath (Split-Path -Parent $MyInvocation.MyCommand.Path)
$UninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DeepViewer'

$RegisteredInstallDir = $null
if (Test-Path $UninstallKey) {
  $regLoc = (Get-ItemProperty -Path $UninstallKey -Name 'InstallLocation' -ErrorAction SilentlyContinue).InstallLocation
  if (-not [string]::IsNullOrWhiteSpace($regLoc)) {
    $RegisteredInstallDir = Resolve-NormalizedPath $regLoc
  }
}

$InstallDir = $null
if ($CustomDir) {
  $InstallDir = Resolve-NormalizedPath $CustomDir
} elseif ($RegisteredInstallDir) {
  $InstallDir = $RegisteredInstallDir
} elseif ($ScriptDir -and (Test-Path (Join-Path $ScriptDir 'DeepViewer.exe'))) {
  $InstallDir = $ScriptDir
} else {
  $InstallDir = Resolve-NormalizedPath $DefaultInstallDir
}

$RuntimeFile = Join-Path $env:APPDATA 'DeepViewer\\server.json'
if (Test-Path $RuntimeFile) {
  try {
    $rt = Get-Content -Raw $RuntimeFile | ConvertFrom-Json
    if ($rt.url) {
      Invoke-RestMethod -Method Post -Uri "$($rt.url)/api/shutdown" -TimeoutSec 2 | Out-Null
      Start-Sleep -Milliseconds 600
    }
  } catch {}
}
Get-Process -Name 'DeepViewer' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

$DesktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'DeepViewer.lnk'
$StartMenuLink = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\DeepViewer.lnk'
foreach ($lnk in @($DesktopLink, $StartMenuLink)) {
  if (Test-Path $lnk) {
    Remove-Item -Path $lnk -Force
    Write-Host "Removed shortcut: $lnk"
  }
}

if (Test-Path $UninstallKey) {
  Remove-Item -Path $UninstallKey -Recurse -Force
}

if ($InstallDir -and (Test-Path $InstallDir)) {
  $InstallRoot = [System.IO.Path]::GetPathRoot($InstallDir)
  if ($InstallDir -ieq $InstallRoot -or -not (Test-Path (Join-Path $InstallDir 'DeepViewer.exe'))) {
    Write-Warning "Skipping directory removal: '$InstallDir' does not look like a DeepViewer installation (DeepViewer.exe not found)."
  } else {
    $CurrentDir = Resolve-NormalizedPath (Get-Location).Path
    if ($CurrentDir -and ($CurrentDir -ieq $InstallDir -or $CurrentDir.StartsWith("$InstallDir\\", [System.StringComparison]::OrdinalIgnoreCase))) {
      Set-Location $env:TEMP
    }
    $ProcessDir = Resolve-NormalizedPath ([System.Environment]::CurrentDirectory)
    if ($ProcessDir -and ($ProcessDir -ieq $InstallDir -or $ProcessDir.StartsWith("$InstallDir\\", [System.StringComparison]::OrdinalIgnoreCase))) {
      [System.IO.Directory]::SetCurrentDirectory($env:TEMP)
    }
    Remove-Item -Path $InstallDir -Recurse -Force
    if (Test-Path $InstallDir) {
      Write-Warning "Could not fully remove install directory '$InstallDir' (a file or folder may still be in use). You may remove it manually."
    } else {
      Write-Host "Removed install directory: $InstallDir"
    }
  }
}

Write-Host "DeepViewer uninstalled. Local data in $env:APPDATA\\DeepViewer was preserved."
`;
}

export function buildWinReadme(version) {
  return [
    `DeepViewer v${version} (Windows x64)`,
    '===================================',
    '',
    'Installation / 安装方式',
    '-----------------------',
    '1. Extract this zip archive (右键 -> 全部解压缩).',
    '2. Double-click install.bat (installs to %LOCALAPPDATA%\\Programs\\DeepViewer),',
    '   or specify a custom directory from Command Prompt / PowerShell:',
    '   install.bat --dir "D:\\Apps\\DeepViewer"',
    '   powershell -ExecutionPolicy Bypass -File .\\install.ps1 --dir "D:\\Apps\\DeepViewer"',
    '3. Double-click the DeepViewer icon on your Desktop or Start Menu.',
    '',
    'Uninstall / 卸载方式',
    '--------------------',
    'Run uninstall.bat (or uninstall.bat --dir "D:\\Apps\\DeepViewer"),',
    'or uninstall DeepViewer from Windows Settings -> Apps.',
    '(Local data in %APPDATA%\\DeepViewer is preserved.)',
    '',
  ].join('\r\n');
}
