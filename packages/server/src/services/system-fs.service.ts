import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { AppError } from '../errors.js';

export function expandHomeDir(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function getRecommendedCacheDir(): string {
  return path.join(os.homedir(), 'DeepViewerCache');
}

function execFileAsync(
  cmd: string,
  args: string[],
  timeoutMs = 120_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeSingleQuotedShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 调起系统原生文件夹选择对话框（macOS Finder / Windows FolderBrowserDialog / Linux zenity）。
 * 用户取消时返回 null。
 */
export async function pickDirectoryDialog(initialDir?: string | null): Promise<string | null> {
  const platform = process.platform;
  const startDir =
    initialDir && fs.existsSync(expandHomeDir(initialDir))
      ? expandHomeDir(initialDir)
      : os.homedir();

  if (platform === 'darwin') {
    const escapedStart = escapeAppleScriptString(startDir);
    const script = `tell application (path to frontmost application as text) to POSIX path of (choose folder with prompt "选择 DeepViewer 托管 Git 缓存目录" default location POSIX file "${escapedStart}")`;
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script], 180_000);
      const selected = stdout.trim().replace(/\/+$/, '');
      return selected || null;
    } catch (err) {
      const stderr = String((err as { stderr?: string }).stderr ?? '');
      // macOS 用户点击取消返回 -128
      if (stderr.includes('-128') || stderr.toLowerCase().includes('cancel')) {
        return null;
      }
      throw new AppError(500, 'INTERNAL_ERROR', `无法打开系统文件夹选择器：${stderr.trim() || (err as Error).message}`);
    }
  }

  if (platform === 'win32') {
    const escapedStart = startDir.replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = "选择 DeepViewer 托管 Git 缓存目录"',
      `$d.SelectedPath = '${escapedStart}'`,
      '$d.ShowNewFolderButton = $true',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        180_000,
      );
      const selected = stdout.trim();
      return selected || null;
    } catch (err) {
      throw new AppError(500, 'INTERNAL_ERROR', `无法打开文件夹选择器：${(err as Error).message}`);
    }
  }

  if (platform === 'linux') {
    try {
      const { stdout } = await execFileAsync(
        'zenity',
        ['--file-selection', '--directory', '--title=选择 DeepViewer 托管 Git 缓存目录', `--filename=${startDir}/`],
        180_000,
      );
      return stdout.trim() || null;
    } catch (err) {
      const code = (err as { code?: number | string }).code;
      if (code === 1) return null; // 用户取消
      try {
        const { stdout } = await execFileAsync('kdialog', ['--getexistingdirectory', startDir], 180_000);
        return stdout.trim() || null;
      } catch {
        throw new AppError(500, 'INTERNAL_ERROR', '未检测到 zenity 或 kdialog，请直接手动输入目录路径');
      }
    }
  }

  throw new AppError(400, 'VALIDATION_ERROR', `当前平台 (${platform}) 暂不支持文件夹选择弹窗`);
}

export interface EnsureDirResult {
  dir: string;
  created: boolean;
}

/** 自动创建不存在的目录并校验写权限；遇权限不足时抛出含 canElevate 信息的错误 */
export function ensureWritableDirectory(rawDir: string): EnsureDirResult {
  const dir = path.resolve(expandHomeDir(rawDir));
  const existedBefore = fs.existsSync(dir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.deepviewer-write-probe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
    return { dir, created: !existedBefore };
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException).code;
    const isPerm = errCode === 'EACCES' || errCode === 'EPERM' || errCode === 'EROFS';
    throw new AppError(
      isPerm ? 403 : 400,
      'VALIDATION_ERROR',
      isPerm
        ? `没有权限创建或写入目录：${dir}（可点击“申请系统授权创建”或改选用户目录下的文件夹）`
        : `缓存目录不可用：${dir}（${(err as Error).message}）`,
      {
        dir,
        permissionDenied: isPerm,
        canElevate: isPerm && process.platform === 'darwin',
      },
    );
  }
}

/** macOS 专用：弹出原生管理员授权框创建目录并把所有权交还当前用户 */
export async function elevateCreateDirectoryMac(rawDir: string): Promise<EnsureDirResult> {
  if (process.platform !== 'darwin') {
    throw new AppError(400, 'VALIDATION_ERROR', '仅 macOS 支持图形化提权创建目录，请手动选择有写权限的目录');
  }
  const dir = path.resolve(expandHomeDir(rawDir));
  const existedBefore = fs.existsSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  if (uid === null || gid === null) {
    throw new AppError(500, 'INTERNAL_ERROR', '无法获取当前用户 UID/GID');
  }

  const shellCmd = `mkdir -p ${escapeSingleQuotedShell(dir)} && chown ${uid}:${gid} ${escapeSingleQuotedShell(dir)}`;
  const appleScript = `do shell script "${escapeAppleScriptString(shellCmd)}" with prompt "DeepViewer 需要授权创建并写入托管缓存目录：${escapeAppleScriptString(dir)}" with administrator privileges`;

  try {
    await execFileAsync('osascript', ['-e', appleScript], 120_000);
  } catch (err) {
    const stderr = String((err as { stderr?: string }).stderr ?? '');
    if (stderr.includes('-128') || stderr.toLowerCase().includes('cancel')) {
      throw new AppError(400, 'VALIDATION_ERROR', '已取消系统授权');
    }
    throw new AppError(403, 'VALIDATION_ERROR', `系统授权创建目录失败：${stderr.trim() || (err as Error).message}`);
  }

  // 提权创建后再次验证当前用户确实可写
  return { ...ensureWritableDirectory(dir), created: !existedBefore };
}
