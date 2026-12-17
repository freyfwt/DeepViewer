import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureAppDataDir } from '@deepviewer/server';
import { resolveAppVersion } from './version.js';

export interface InstallAppOptions {
  platform?: NodeJS.Platform;
  targetDir?: string;
  nodePath?: string;
  cliEntryPath?: string;
  dataDir?: string;
  /** Set to true in test environments to skip OS registration commands (lsregister / powershell / update-desktop-database) */
  skipSystemHooks?: boolean;
}

export interface InstallAppResult {
  platform: NodeJS.Platform;
  installedPaths: string[];
  notes: string[];
}

export interface UninstallAppResult {
  platform: NodeJS.Platform;
  removedPaths: string[];
}

function getModuleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

export function resolveAssetsDir(): string {
  const dir = getModuleDir();
  const candidates = [
    path.resolve(dir, '../assets'),
    path.resolve(dir, '../../assets'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'icon.png'))) return c;
  }
  throw new Error(`Icon assets directory not found (searched: ${candidates.join(', ')})`);
}

export function resolveCliEntryPath(): string {
  const dir = getModuleDir();
  const compiled = path.resolve(dir, 'index.js');
  if (fs.existsSync(compiled)) return compiled;
  const distFallback = path.resolve(dir, '../dist/index.js');
  if (fs.existsSync(distFallback)) return distFallback;
  return compiled;
}

function escapeShellDoubleQuotes(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1');
}

function defaultMacAppDir(): string {
  const sysApps = '/Applications';
  try {
    fs.accessSync(sysApps, fs.constants.W_OK);
    return sysApps;
  } catch {
    return path.join(os.homedir(), 'Applications');
  }
}

function buildMacInfoPlist(isNativeWindow: boolean): string {
  const version = resolveAppVersion();
  const uiElementBlock = isNativeWindow
    ? ''
    : `  <key>LSUIElement</key>\n  <true/>\n`;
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
${uiElementBlock}  <key>NSHighResolutionCapable</key>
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

function buildMacLauncherScript(nodePath: string, cliEntryPath: string): string {
  const nodeBin = escapeShellDoubleQuotes(nodePath);
  const nodeDir = escapeShellDoubleQuotes(path.dirname(nodePath));
  const cliJs = escapeShellDoubleQuotes(cliEntryPath);
  return `#!/bin/bash
set -euo pipefail
NODE_BIN="${nodeBin}"
CLI_JS="${cliJs}"
export PATH="${nodeDir}:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
LOG_DIR="$HOME/Library/Application Support/DeepViewer"
mkdir -p "$LOG_DIR"
if ! "$NODE_BIN" "$CLI_JS" --daemon >> "$LOG_DIR/launcher.log" 2>&1; then
  osascript -e 'display alert "DeepViewer Failed to Start" message "Please make sure you have run pnpm build in the project directory, or check logs: ~/Library/Application Support/DeepViewer/launcher.log" as critical'
  exit 1
fi
`;
}

function compileMacNativeBinary(swiftSrc: string, outBin: string): boolean {
  if (!fs.existsSync(swiftSrc)) return false;
  try {
    execFileSync(
      'swiftc',
      ['-O', '-framework', 'Cocoa', '-framework', 'WebKit', swiftSrc, '-o', outBin],
      { stdio: 'ignore', timeout: 60_000 },
    );
    return fs.existsSync(outBin);
  } catch {
    return false;
  }
}

function installMacApp(opts: Required<Pick<InstallAppOptions, 'nodePath' | 'cliEntryPath'>> & InstallAppOptions): InstallAppResult {
  const assetsDir = resolveAssetsDir();
  const baseDir = opts.targetDir ? path.resolve(opts.targetDir) : defaultMacAppDir();
  const appPath = path.join(baseDir, 'DeepViewer.app');
  const macOsDir = path.join(appPath, 'Contents', 'MacOS');
  const resDir = path.join(appPath, 'Contents', 'Resources');

  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  fs.copyFileSync(path.join(assetsDir, 'icon.icns'), path.join(resDir, 'AppIcon.icns'));
  fs.writeFileSync(
    path.join(resDir, 'config.json'),
    JSON.stringify({ nodePath: opts.nodePath, cliEntry: opts.cliEntryPath }, null, 2),
    'utf8',
  );

  const launcherPath = path.join(macOsDir, 'DeepViewer');
  const swiftSrc = path.join(assetsDir, 'macos-app.swift');
  const isNative = !opts.skipSystemHooks && compileMacNativeBinary(swiftSrc, launcherPath);

  if (!isNative) {
    fs.writeFileSync(launcherPath, buildMacLauncherScript(opts.nodePath, opts.cliEntryPath), {
      encoding: 'utf8',
      mode: 0o755,
    });
  }
  fs.chmodSync(launcherPath, 0o755);
  fs.writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), buildMacInfoPlist(isNative), 'utf8');

  if (!opts.skipSystemHooks) {
    // Ad-hoc sign and refresh Finder / LaunchServices icon cache
    if (isNative) {
      try {
        execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
          stdio: 'ignore',
          timeout: 10_000,
        });
      } catch {
        // Non-critical step; ignore
      }
    }
    try {
      const now = new Date();
      fs.utimesSync(appPath, now, now);
      execFileSync(
        '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
        ['-f', appPath],
        { stdio: 'ignore', timeout: 5000 },
      );
    } catch {
      // Non-critical step; ignore failure
    }
  }

  return {
    platform: 'darwin',
    installedPaths: [appPath],
    notes: [
      `Installed to: ${appPath} (${isNative ? 'native WKWebView window mode, ~150KB' : 'Chrome/Edge --app window mode'})`,
      'You can now launch DeepViewer from Applications, Launchpad, or Spotlight. While running, it appears in the Dock and supports Cmd+Tab / Cmd+Q.',
    ],
  };
}

function escapeVbs(value: string): string {
  return value.replace(/"/g, '""');
}

function escapePsSingle(value: string): string {
  return value.replace(/'/g, "''");
}

function createWindowsShortcut(shortcutPath: string, vbsPath: string, icoPath: string): void {
  const script = [
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut('${escapePsSingle(shortcutPath)}')`,
    `$sc.TargetPath = 'wscript.exe'`,
    `$sc.Arguments = '"${escapePsSingle(vbsPath)}"'`,
    `$sc.IconLocation = '${escapePsSingle(icoPath)},0'`,
    `$sc.Description = 'DeepViewer — AI PR Code Review Workbench'`,
    '$sc.Save()',
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    stdio: 'ignore',
    timeout: 15_000,
    windowsHide: true,
  });
}

function installWindowsApp(
  opts: Required<Pick<InstallAppOptions, 'nodePath' | 'cliEntryPath'>> & InstallAppOptions,
): InstallAppResult {
  const assetsDir = resolveAssetsDir();
  const dataDir = opts.dataDir ?? ensureAppDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const icoPath = path.join(dataDir, 'deepviewer.ico');
  const vbsPath = path.join(dataDir, 'launch-deepviewer.vbs');
  fs.copyFileSync(path.join(assetsDir, 'icon.ico'), icoPath);

  // 0 = hide console window so double-clicking the shortcut doesn't flash a cmd window
  const vbs = [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run """${escapeVbs(opts.nodePath)}"" ""${escapeVbs(opts.cliEntryPath)}"" --daemon", 0, False`,
  ].join('\r\n');
  fs.writeFileSync(vbsPath, vbs, 'utf8');

  const installedPaths = [vbsPath, icoPath];
  const shortcuts: string[] = [];
  if (opts.targetDir) {
    fs.mkdirSync(opts.targetDir, { recursive: true });
    shortcuts.push(path.join(opts.targetDir, 'DeepViewer.lnk'));
  } else {
    const desktop = path.join(os.homedir(), 'Desktop');
    if (fs.existsSync(desktop)) shortcuts.push(path.join(desktop, 'DeepViewer.lnk'));
    const appData = process.env['APPDATA'];
    if (appData) {
      const startMenu = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
      if (fs.existsSync(startMenu)) shortcuts.push(path.join(startMenu, 'DeepViewer.lnk'));
    }
  }

  if (!opts.skipSystemHooks) {
    for (const sc of shortcuts) {
      createWindowsShortcut(sc, vbsPath, icoPath);
      installedPaths.push(sc);
    }
  }

  return {
    platform: 'win32',
    installedPaths,
    notes: [
      ...shortcuts.map((s) => `Created shortcut: ${s}`),
      'You can now double-click the DeepViewer icon on your Desktop or Start Menu to open a standalone window (without a console flash).',
    ],
  };
}

function installLinuxApp(
  opts: Required<Pick<InstallAppOptions, 'nodePath' | 'cliEntryPath'>> & InstallAppOptions,
): InstallAppResult {
  const assetsDir = resolveAssetsDir();
  const dataHome = process.env['XDG_DATA_HOME'] || path.join(os.homedir(), '.local', 'share');
  const appsDir = opts.targetDir ? path.resolve(opts.targetDir) : path.join(dataHome, 'applications');
  const iconsDir = opts.targetDir
    ? path.join(path.resolve(opts.targetDir), 'icons')
    : path.join(dataHome, 'icons', 'hicolor', '512x512', 'apps');

  fs.mkdirSync(appsDir, { recursive: true });
  fs.mkdirSync(iconsDir, { recursive: true });

  const iconDest = path.join(iconsDir, 'deepviewer.png');
  fs.copyFileSync(path.join(assetsDir, 'icon.png'), iconDest);

  const desktopFile = path.join(appsDir, 'deepviewer.desktop');
  const execLine = `"${opts.nodePath}" "${opts.cliEntryPath}" --daemon`;
  const desktopContent = [
    '[Desktop Entry]',
    'Version=1.0',
    'Type=Application',
    'Name=DeepViewer',
    'Comment=Local-first AI PR Code Review Workbench',
    `Exec=${execLine}`,
    `Icon=${opts.targetDir ? iconDest : 'deepviewer'}`,
    'Terminal=false',
    'Categories=Development;',
    'StartupNotify=true',
    '',
  ].join('\n');

  fs.writeFileSync(desktopFile, desktopContent, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(desktopFile, 0o755);

  if (!opts.skipSystemHooks) {
    try {
      execFileSync('update-desktop-database', [appsDir], { stdio: 'ignore', timeout: 5000 });
    } catch {
      // ignore if tool absent
    }
  }

  return {
    platform: 'linux',
    installedPaths: [desktopFile, iconDest],
    notes: [
      `Installed desktop entry: ${desktopFile}`,
      'You can now search for and launch DeepViewer from your system application launcher.',
    ],
  };
}

export function installDesktopApp(opts: InstallAppOptions = {}): InstallAppResult {
  const platform = opts.platform ?? process.platform;
  const nodePath = opts.nodePath ?? process.execPath;
  const cliEntryPath = opts.cliEntryPath ?? resolveCliEntryPath();
  if (!fs.existsSync(cliEntryPath)) {
    throw new Error(`Build artifact not found at ${cliEntryPath}. Please run pnpm build in the project root first.`);
  }
  const resolved = { ...opts, platform, nodePath, cliEntryPath };
  if (platform === 'darwin') return installMacApp(resolved);
  if (platform === 'win32') return installWindowsApp(resolved);
  if (platform === 'linux') return installLinuxApp(resolved);
  throw new Error(`Unsupported platform: ${platform}`);
}

export function uninstallDesktopApp(opts: InstallAppOptions = {}): UninstallAppResult {
  const platform = opts.platform ?? process.platform;
  const removedPaths: string[] = [];

  const removeIfExists = (target: string) => {
    if (!fs.existsSync(target)) return;
    fs.rmSync(target, { recursive: true, force: true });
    removedPaths.push(target);
  };

  if (platform === 'darwin') {
    const candidates = opts.targetDir
      ? [path.join(path.resolve(opts.targetDir), 'DeepViewer.app')]
      : ['/Applications/DeepViewer.app', path.join(os.homedir(), 'Applications', 'DeepViewer.app')];
    for (const c of candidates) removeIfExists(c);
  } else if (platform === 'win32') {
    const dataDir = opts.dataDir ?? ensureAppDataDir();
    if (opts.targetDir) {
      removeIfExists(path.join(opts.targetDir, 'DeepViewer.lnk'));
    } else {
      removeIfExists(path.join(os.homedir(), 'Desktop', 'DeepViewer.lnk'));
      const appData = process.env['APPDATA'];
      if (appData) {
        removeIfExists(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'DeepViewer.lnk'));
      }
    }
    removeIfExists(path.join(dataDir, 'launch-deepviewer.vbs'));
    removeIfExists(path.join(dataDir, 'deepviewer.ico'));
  } else if (platform === 'linux') {
    const dataHome = process.env['XDG_DATA_HOME'] || path.join(os.homedir(), '.local', 'share');
    const appsDir = opts.targetDir ? path.resolve(opts.targetDir) : path.join(dataHome, 'applications');
    const iconsDir = opts.targetDir
      ? path.join(path.resolve(opts.targetDir), 'icons')
      : path.join(dataHome, 'icons', 'hicolor', '512x512', 'apps');
    removeIfExists(path.join(appsDir, 'deepviewer.desktop'));
    removeIfExists(path.join(iconsDir, 'deepviewer.png'));
  }

  return { platform, removedPaths };
}
