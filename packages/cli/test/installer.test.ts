import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installDesktopApp, uninstallDesktopApp } from '../src/installer.js';
import {
  clearRuntimeInfo,
  findRunningServer,
  readRuntimeInfo,
  writeRuntimeInfo,
} from '../src/runtime.js';

let tmpDir: string;
let fakeCli: string;
const prevDataDir = process.env['DEEPVIEWER_DATA_DIR'];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-cli-test-'));
  fakeCli = path.join(tmpDir, 'index.js');
  fs.writeFileSync(fakeCli, '// stub cli\n', 'utf8');
  process.env['DEEPVIEWER_DATA_DIR'] = path.join(tmpDir, 'data');
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env['DEEPVIEWER_DATA_DIR'];
  else process.env['DEEPVIEWER_DATA_DIR'] = prevDataDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('cross-platform desktop app installer', () => {
  it('installs and uninstalls macOS .app bundle with icon and executable launcher', () => {
    const appsDir = path.join(tmpDir, 'Applications');
    const res = installDesktopApp({
      platform: 'darwin',
      targetDir: appsDir,
      nodePath: '/opt/homebrew/bin/node',
      cliEntryPath: fakeCli,
      skipSystemHooks: true,
    });

    const appPath = path.join(appsDir, 'DeepViewer.app');
    expect(res.installedPaths).toContain(appPath);
    expect(fs.existsSync(path.join(appPath, 'Contents', 'Info.plist'))).toBe(true);
    expect(fs.existsSync(path.join(appPath, 'Contents', 'Resources', 'AppIcon.icns'))).toBe(true);

    const launcherPath = path.join(appPath, 'Contents', 'MacOS', 'DeepViewer');
    const launcher = fs.readFileSync(launcherPath, 'utf8');
    expect(launcher).toContain('/opt/homebrew/bin/node');
    expect(launcher).toContain(fakeCli);
    expect(launcher).toContain('--daemon');
    expect((fs.statSync(launcherPath).mode & 0o111) !== 0).toBe(true);

    const removed = uninstallDesktopApp({ platform: 'darwin', targetDir: appsDir });
    expect(removed.removedPaths).toEqual([appPath]);
    expect(fs.existsSync(appPath)).toBe(false);
  });

  it('installs and uninstalls Windows hidden VBS launcher and ICO icon', () => {
    const dataDir = path.join(tmpDir, 'win-data');
    const targetDir = path.join(tmpDir, 'win-shortcuts');
    const res = installDesktopApp({
      platform: 'win32',
      targetDir,
      dataDir,
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      cliEntryPath: fakeCli,
      skipSystemHooks: true,
    });

    const vbsPath = path.join(dataDir, 'launch-deepviewer.vbs');
    const icoPath = path.join(dataDir, 'deepviewer.ico');
    expect(res.installedPaths).toContain(vbsPath);
    expect(res.installedPaths).toContain(icoPath);
    expect(fs.existsSync(icoPath)).toBe(true);

    const vbs = fs.readFileSync(vbsPath, 'utf8');
    expect(vbs).toContain('WScript.Shell');
    expect(vbs).toContain('--daemon');
    expect(vbs).toContain(', 0, False');

    const removed = uninstallDesktopApp({ platform: 'win32', targetDir, dataDir });
    expect(removed.removedPaths).toContain(vbsPath);
    expect(removed.removedPaths).toContain(icoPath);
  });

  it('installs and uninstalls Linux XDG .desktop entry and PNG icon', () => {
    const targetDir = path.join(tmpDir, 'linux-apps');
    const res = installDesktopApp({
      platform: 'linux',
      targetDir,
      nodePath: '/usr/bin/node',
      cliEntryPath: fakeCli,
      skipSystemHooks: true,
    });

    const desktopFile = path.join(targetDir, 'deepviewer.desktop');
    const iconDest = path.join(targetDir, 'icons', 'deepviewer.png');
    expect(res.installedPaths).toEqual([desktopFile, iconDest]);
    expect(fs.existsSync(iconDest)).toBe(true);

    const content = fs.readFileSync(desktopFile, 'utf8');
    expect(content).toContain('Name=DeepViewer');
    expect(content).toContain('--daemon');
    expect(content).toContain('Terminal=false');

    const removed = uninstallDesktopApp({ platform: 'linux', targetDir });
    expect(removed.removedPaths).toEqual([desktopFile, iconDest]);
  });
});

describe('CLI singleton runtime lockfile', () => {
  it('writes, reads, and cleans up stale runtime lockfile', async () => {
    writeRuntimeInfo({
      pid: 999999,
      port: 59999,
      url: 'http://127.0.0.1:59999',
      startedAt: new Date().toISOString(),
    });
    expect(readRuntimeInfo()?.port).toBe(59999);

    // 指向未监听端口时应自动判定陈旧并清理锁文件
    const running = await findRunningServer();
    expect(running).toBeNull();
    expect(readRuntimeInfo()).toBeNull();

    writeRuntimeInfo({
      pid: process.pid,
      port: 3456,
      url: 'http://127.0.0.1:3456',
      startedAt: new Date().toISOString(),
    });
    // expectedPid 不匹配时不误删
    clearRuntimeInfo(process.pid + 1);
    expect(readRuntimeInfo()?.pid).toBe(process.pid);
    clearRuntimeInfo(process.pid);
    expect(readRuntimeInfo()).toBeNull();
  });
});
