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
    const script = `tell application (path to frontmost application as text) to POSIX path of (choose folder with prompt "Select DeepViewer managed Git cache directory" default location POSIX file "${escapedStart}")`;
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script], 180_000);
      const selected = stdout.trim().replace(/\/+$/, '');
      return selected || null;
    } catch (err) {
      const stderr = String((err as { stderr?: string }).stderr ?? '');
      // macOS returns -128 when user cancels
      if (stderr.includes('-128') || stderr.toLowerCase().includes('cancel')) {
        return null;
      }
      throw new AppError(500, 'INTERNAL_ERROR', `Unable to open system folder picker: ${stderr.trim() || (err as Error).message}`);
    }
  }

  if (platform === 'win32') {
    const escapedStart = startDir.replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = "Select DeepViewer managed Git cache directory"',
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
      throw new AppError(500, 'INTERNAL_ERROR', `Unable to open folder picker: ${(err as Error).message}`);
    }
  }

  if (platform === 'linux') {
    try {
      const { stdout } = await execFileAsync(
        'zenity',
        ['--file-selection', '--directory', '--title=Select DeepViewer managed Git cache directory', `--filename=${startDir}/`],
        180_000,
      );
      return stdout.trim() || null;
    } catch (err) {
      const code = (err as { code?: number | string }).code;
      if (code === 1) return null; // Cancelled by user
      try {
        const { stdout } = await execFileAsync('kdialog', ['--getexistingdirectory', startDir], 180_000);
        return stdout.trim() || null;
      } catch {
        throw new AppError(500, 'INTERNAL_ERROR', 'Neither zenity nor kdialog was detected; please enter the directory path manually');
      }
    }
  }

  throw new AppError(400, 'VALIDATION_ERROR', `Folder picker dialog is not supported on platform (${platform})`);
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
        ? `Permission denied creating or writing directory: ${dir} (click "Authorize with system prompt" or choose a folder under your home directory)`
        : `Cache directory is not usable: ${dir} (${(err as Error).message})`,
      {
        dir,
        permissionDenied: isPerm,
        canElevate: isPerm && process.platform === 'darwin',
      },
    );
  }
}

/** macOS only: prompt for administrator privileges to create the directory and assign ownership back to the current user */
export async function elevateCreateDirectoryMac(rawDir: string): Promise<EnsureDirResult> {
  if (process.platform !== 'darwin') {
    throw new AppError(400, 'VALIDATION_ERROR', 'Elevated directory creation dialog is only supported on macOS; please choose a writable directory manually');
  }
  const dir = path.resolve(expandHomeDir(rawDir));
  const existedBefore = fs.existsSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  if (uid === null || gid === null) {
    throw new AppError(500, 'INTERNAL_ERROR', 'Unable to determine current user UID/GID');
  }

  const shellCmd = `mkdir -p ${escapeSingleQuotedShell(dir)} && chown ${uid}:${gid} ${escapeSingleQuotedShell(dir)}`;
  const appleScript = `do shell script "${escapeAppleScriptString(shellCmd)}" with prompt "DeepViewer needs permission to create and write the managed cache directory: ${escapeAppleScriptString(dir)}" with administrator privileges`;

  try {
    await execFileAsync('osascript', ['-e', appleScript], 120_000);
  } catch (err) {
    const stderr = String((err as { stderr?: string }).stderr ?? '');
    if (stderr.includes('-128') || stderr.toLowerCase().includes('cancel')) {
      throw new AppError(400, 'VALIDATION_ERROR', 'System authorization was cancelled');
    }
    throw new AppError(403, 'VALIDATION_ERROR', `Failed to create directory with system authorization: ${stderr.trim() || (err as Error).message}`);
  }

  // 提权创建后再次验证当前用户确实可写
  return { ...ensureWritableDirectory(dir), created: !existedBefore };
}
