import fs from 'node:fs';
import path from 'node:path';
import { execProcessSync, spawnDetachedGui, spawnProcess } from '@deepviewer/server';

export interface OpenAppWindowOptions {
  preferAppWindow?: boolean;
}

/** Detect a Chromium-based browser executable path for the current platform */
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
    execProcessSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function openDefaultBrowser(url: string): void {
  const warnManual = () => {
    console.warn(`Please open this URL manually in your browser: ${url}`);
  };
  const platform = process.platform;
  try {
    if (platform === 'darwin') {
      spawnDetachedGui('open', [url], { onError: warnManual });
    } else if (platform === 'win32') {
      const child = spawnProcess('cmd.exe', ['/d', '/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        resolveWindowsShim: false,
      });
      child.on('error', warnManual);
      child.unref();
    } else {
      spawnDetachedGui('xdg-open', [url], { onError: warnManual });
    }
  } catch {
    warnManual();
  }
}

/**
 * Open the application window:
 * - If a Chromium-based browser is found and preferAppWindow is true, launch a standalone --app=<url> window without an address bar;
 * - Otherwise fall back gracefully to the system default browser.
 */
export function openAppWindow(url: string, opts: OpenAppWindowOptions = {}): void {
  const preferAppWindow = opts.preferAppWindow !== false;
  const binPath = preferAppWindow ? detectChromiumPath() : null;

  if (binPath) {
    let fellBack = false;
    const fallbackOnce = () => {
      if (fellBack) return;
      fellBack = true;
      openDefaultBrowser(url);
    };
    try {
      spawnDetachedGui(binPath, [`--app=${url}`, '--window-size=1440,960'], {
        onError: fallbackOnce,
      });
      return;
    } catch {
      fallbackOnce();
      return;
    }
  }

  openDefaultBrowser(url);
}
