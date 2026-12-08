import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

/**
 * 应用配置与 SQLite 数据目录：
 * 1. 优先 DEEPVIEWER_DATA_DIR（CLI --data-dir / 测试注入）。
 * 2. 否则按平台默认（macOS: ~/Library/Application Support/DeepViewer）。
 */
export function getAppDataDir(): string {
  const override = process.env.DEEPVIEWER_DATA_DIR;
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'DeepViewer');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'DeepViewer');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'deepviewer');
}

export function ensureAppDataDir(): string {
  const dir = getAppDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 建议的默认托管缓存目录（供设置页 UI 填充） */
export function suggestCacheDir(): string {
  return path.join(os.homedir(), 'DeepViewerCache');
}
