import fs from 'node:fs';
import path from 'node:path';
import { ensureAppDataDir, getAppDataDir } from '@deepviewer/server';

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
  clearRuntimeInfo(info.pid);
  return { stopped: true, message: `已停止 DeepViewer 后台服务（PID ${info.pid}）。` };
}
