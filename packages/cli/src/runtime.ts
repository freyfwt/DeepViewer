import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureAppDataDir, getAppDataDir } from '@deepviewer/server';

const MAC_LAUNCHD_LABEL = 'com.deepviewer.server';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 清理 macOS launchd 中残留的服务注册 */
export function bootoutMacDaemon(): void {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return;
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${MAC_LAUNCHD_LABEL}`], {
      stdio: 'ignore',
      timeout: 3000,
    });
  } catch {
    // 未注册或已退出，忽略
  }
}

/**
 * macOS 专用：通过 launchctl bootstrap 在独立服务域启动后台 Node 服务。
 * 避免 .app 启动脚本退出时被 macOS LaunchServices 自动发 SIGTERM 回收子进程。
 */
export function startMacLaunchdDaemon(
  nodePath: string,
  args: string[],
  logPath: string,
): boolean {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return false;
  try {
    const dataDir = ensureAppDataDir();
    const plistPath = path.join(dataDir, `${MAC_LAUNCHD_LABEL}.plist`);
    const envPath =
      process.env['PATH'] ??
      `${path.dirname(nodePath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
    const programArgsXml = [nodePath, ...args]
      .map((a) => `    <string>${escapeXml(a)}</string>`)
      .join('\n');
    const envEntries: Array<[string, string]> = [
      ['PATH', envPath],
      ['HOME', process.env['HOME'] ?? os.homedir()],
    ];
    if (process.env['DEEPVIEWER_DATA_DIR']) {
      envEntries.push(['DEEPVIEWER_DATA_DIR', process.env['DEEPVIEWER_DATA_DIR']]);
    }
    const envXml = envEntries
      .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
      .join('\n');

    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plist, 'utf8');
    bootoutMacDaemon();
    execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistPath], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

export interface RuntimeInfo {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
}

export function getRuntimeFilePath(): string {
  return path.join(getAppDataDir(), 'server.json');
}

export function getServerLogPath(): string {
  return path.join(ensureAppDataDir(), 'server.log');
}

export function readRuntimeInfo(): RuntimeInfo | null {
  const filePath = getRuntimeFilePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<RuntimeInfo>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.port === 'number' &&
      typeof parsed.url === 'string'
    ) {
      return {
        pid: parsed.pid,
        port: parsed.port,
        url: parsed.url,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      };
    }
  } catch {
    // 忽略损坏文件
  }
  return null;
}

export function writeRuntimeInfo(info: RuntimeInfo): void {
  ensureAppDataDir();
  fs.writeFileSync(getRuntimeFilePath(), JSON.stringify(info, null, 2), 'utf8');
}

export function clearRuntimeInfo(expectedPid?: number): void {
  const filePath = getRuntimeFilePath();
  if (!fs.existsSync(filePath)) return;
  if (expectedPid !== undefined) {
    const current = readRuntimeInfo();
    if (current && current.pid !== expectedPid) return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

export async function probeServerHealth(url: string, timeoutMs = 1200): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/api/health`, { signal: controller.signal });
    if (!res.ok) return false;
    const json = (await res.json()) as { ok?: boolean };
    return json.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 查找正在运行的单例服务；若锁文件已陈旧则自动清理 */
export async function findRunningServer(): Promise<RuntimeInfo | null> {
  const info = readRuntimeInfo();
  if (!info) return null;
  const alive = await probeServerHealth(info.url);
  if (alive) return info;
  clearRuntimeInfo(info.pid);
  return null;
}

export async function waitForServer(timeoutMs = 10_000): Promise<RuntimeInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = readRuntimeInfo();
    if (info && (await probeServerHealth(info.url, 800))) {
      return info;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

export async function stopRunningServer(): Promise<{ stopped: boolean; message: string }> {
  const info = readRuntimeInfo();
  if (!info) {
    return { stopped: false, message: 'DeepViewer 后台服务当前未运行。' };
  }
  const alive = await probeServerHealth(info.url);
  if (alive) {
    try {
      await fetch(`${info.url}/api/shutdown`, { method: 'POST' });
    } catch {
      // 兜底用信号终止
    }
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (!(await probeServerHealth(info.url, 400))) break;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  try {
    process.kill(info.pid, 0);
    process.kill(info.pid, 'SIGTERM');
  } catch {
    // 进程已退出
  }
  bootoutMacDaemon();
  clearRuntimeInfo(info.pid);
  return { stopped: true, message: `已停止 DeepViewer 后台服务（PID ${info.pid}）。` };
}
