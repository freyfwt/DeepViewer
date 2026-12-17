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
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"',
    'if %ERRORLEVEL% NEQ 0 (',
    '  echo.',
    '  echo Installation failed. Please check the error message above.',
    '  pause',
    '  exit /b %ERRORLEVEL%',
    ')',
    'echo.',
    'pause',
    '',
  ].join('\r\n');
}

export function buildWinUninstallBat() {
  return [
    '@echo off',
    'setlocal',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"',
    'echo.',
    'pause',
    '',
  ].join('\r\n');
}

export function buildWinInstallPs1(version) {
  return `$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PayloadDir = Join-Path $ScriptDir 'payload'
$ExeSource = Join-Path $PayloadDir 'DeepViewer.exe'

if (-not (Test-Path $ExeSource)) {
  Write-Error "payload\\DeepViewer.exe not found next to install.ps1."
  exit 1
}

$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\\DeepViewer'
Write-Host "Installing DeepViewer v${version} to $InstallDir ..."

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
$UninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DeepViewer'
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
Write-Host "DeepViewer v${version} installed successfully!" -ForegroundColor Green
Write-Host "You can now double-click DeepViewer on your Desktop or Start Menu."
Write-Host "(Local database and settings are stored in: $env:APPDATA\\DeepViewer)"
`;
}

export function buildWinUninstallPs1() {
  return `$ErrorActionPreference = 'SilentlyContinue'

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

$UninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DeepViewer'
if (Test-Path $UninstallKey) {
  Remove-Item -Path $UninstallKey -Recurse -Force
}

$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\\DeepViewer'
if (Test-Path $InstallDir) {
  Remove-Item -Path $InstallDir -Recurse -Force
  Write-Host "Removed install directory: $InstallDir"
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
    '2. Double-click install.bat, or run in PowerShell:',
    '   powershell -ExecutionPolicy Bypass -File .\\install.ps1',
    '3. Double-click the DeepViewer icon on your Desktop or Start Menu.',
    '',
    'Uninstall / 卸载方式',
    '--------------------',
    'Run uninstall.bat, or uninstall DeepViewer from Windows Settings -> Apps.',
    '(Local data in %APPDATA%\\DeepViewer is preserved.)',
    '',
  ].join('\r\n');
}
