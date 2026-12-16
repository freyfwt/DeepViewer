import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface OpenAppWindowOptions {
  preferAppWindow?: boolean;
}

/** 按平台探测 Chromium 系浏览器可执行路径 */
export function detectChromiumPath(): string | null {
  const platform = process.platform;

  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    return candidates.find((p) => fs.existsSync(p)) ?? null;
  }

  if (platform === 'win32') {
    const programFiles = process.env['PROGRAMFILES'] ?? 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = process.env['LOCALAPPDATA'] ?? '';
    const candidates = [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    return candidates.find((p) => p && fs.existsSync(p)) ?? null;
  }

  if (platform === 'linux') {
    const names = ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser'];
    for (const name of names) {
      if (whichSync(name)) return name;
    }
    return null;
  }

  return null;
}

function whichSync(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * 打开应用窗口：
 * - 找到 Chromium 系浏览器且 preferAppWindow：以 --app=<url> 拉起无地址栏独立窗口；
 * - 否则优雅降级到系统默认浏览器。
 */
export function openAppWindow(url: string, opts: OpenAppWindowOptions = {}): void {
  const preferAppWindow = opts.preferAppWindow !== false;
  const binPath = preferAppWindow ? detectChromiumPath() : null;

  if (binPath) {
    try {
      spawn(binPath, [`--app=${url}`, '--window-size=1440,960'], {
        detached: true,
        stdio: 'ignore',
      }).unref();
      return;
    } catch {
      // 拉起失败 → 降级默认浏览器
    }
  }

  const platform = process.platform;
  try {
    if (platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    console.warn(`请手动在浏览器打开：${url}`);
  }
}
