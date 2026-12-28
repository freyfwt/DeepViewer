import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  escapeWindowsCmdArg,
  execProcess,
  execProcessSync,
  resolveProcessCommand,
  spawnProcess,
} from '../src/platform/process.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');

function listProductionSourceFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...listProductionSourceFiles(full));
    } else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('resolveProcessCommand (Windows shim resolution)', () => {
  it('leaves non-Windows commands untouched', () => {
    const resolved = resolveProcessCommand('/usr/local/bin/codex.cmd', ['--version'], {
      platform: 'darwin',
    });
    expect(resolved).toEqual({
      command: '/usr/local/bin/codex.cmd',
      args: ['--version'],
    });
  });

  it('leaves regular Windows .exe and PATH binaries untouched', () => {
    const resolved = resolveProcessCommand('C:\\Users\\me\\.gemini\\bin\\agy.exe', ['models'], {
      platform: 'win32',
    });
    expect(resolved).toEqual({
      command: 'C:\\Users\\me\\.gemini\\bin\\agy.exe',
      args: ['models'],
    });
  });

  it('unwraps standard npm .cmd shims directly to node without cmd.exe', () => {
    const shimPath = 'C:\\Users\\me\\AppData\\Roaming\\npm\\mytool.cmd';
    const entryPath = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\mytool\\bin\\cli.js';
    const shimBody = [
      '@ECHO off',
      'GOTO start',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\mytool\\bin\\cli.js" %*',
    ].join('\r\n');

    const resolved = resolveProcessCommand(shimPath, ['--flag', 'hello & world'], {
      platform: 'win32',
      nodeExecPath: 'C:\\DeepViewer\\runtime\\node.exe',
      fileExists: (p) => p === entryPath,
      readFile: (p) => (p === shimPath ? shimBody : ''),
    });

    expect(resolved).toEqual({
      command: 'C:\\DeepViewer\\runtime\\node.exe',
      args: [entryPath, '--flag', 'hello & world'],
    });
  });

  it('unwraps pnpm .cmd shims preserving extra node flags and sibling node.exe', () => {
    const shimPath = 'C:\\Users\\me\\AppData\\Local\\pnpm\\agy.cmd';
    const siblingNode = 'C:\\Users\\me\\AppData\\Local\\pnpm\\node.exe';
    const entryPath =
      'C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\agy@1.0.0\\node_modules\\agy\\bin\\agy.mjs';
    const shimBody =
      '"%~dp0\\node.exe" --no-warnings "%~dp0\\global\\5\\node_modules\\.pnpm\\agy@1.0.0\\node_modules\\agy\\bin\\agy.mjs" %*';

    const resolved = resolveProcessCommand(shimPath, ['models'], {
      platform: 'win32',
      nodeExecPath: 'C:\\Fallback\\node.exe',
      fileExists: (p) => p === entryPath || p === siblingNode,
      readFile: (p) => (p === shimPath ? shimBody : ''),
    });

    expect(resolved).toEqual({
      command: siblingNode,
      args: ['--no-warnings', entryPath, 'models'],
    });
  });

  it('unwraps %~dp0 shims that omit a redundant separator after %~dp0', () => {
    const shimPath = 'C:\\Users\\me\\bin\\tool.cmd';
    const entryPath = 'C:\\Users\\me\\bin\\node_modules\\tool\\cli.cjs';
    const shimBody = '@echo off\r\nnode "%~dp0node_modules\\tool\\cli.cjs" %*\r\n';

    const resolved = resolveProcessCommand(shimPath, ['--help'], {
      platform: 'win32',
      nodeExecPath: 'C:\\DeepViewer\\runtime\\node.exe',
      fileExists: (p) => p === entryPath,
      readFile: (p) => (p === shimPath ? shimBody : ''),
    });

    expect(resolved).toEqual({
      command: 'C:\\DeepViewer\\runtime\\node.exe',
      args: [entryPath, '--help'],
    });
  });

  it('supports synthetic codex.cmd fallback to @openai/codex entry', () => {
    const shimPath = 'C:\\tmp\\codex.cmd';
    const entryPath = 'C:\\tmp\\node_modules\\@openai\\codex\\bin\\codex.js';

    const resolved = resolveProcessCommand(shimPath, ['exec', '--json'], {
      platform: 'win32',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      fileExists: (p) => p === entryPath,
      readFile: () => '@exit /b 1',
    });

    expect(resolved).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: [entryPath, 'exec', '--json'],
    });
  });

  it('falls back to cmd.exe /d /s /c with safe quoting for non-Node .cmd/.bat wrappers', () => {
    const batPath = 'C:\\Program Files\\Custom CLI\\tool.bat';
    const resolved = resolveProcessCommand(batPath, ['--version', 'a & b | %PATH%'], {
      platform: 'win32',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
      fileExists: () => false,
      readFile: () => '@echo off\r\n"%~dp0\\real.exe" %*\r\n',
    });

    expect(resolved.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolved.windowsVerbatimArguments).toBe(true);
    expect(resolved.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(resolved.args[3]).toContain('"C:\\Program Files\\Custom CLI\\tool.bat"');
    expect(resolved.args[3]).toContain('--version');
    expect(resolved.args[3]).toContain('^&');
    expect(resolved.args[3]).toContain('^|');
    expect(resolved.args[3]).toContain('^%PATH^%');
  });

  it('rejects control characters when escaping for cmd.exe', () => {
    expect(() => escapeWindowsCmdArg('line1\nline2')).toThrow(/control characters/i);
    expect(() => escapeWindowsCmdArg('line1\rline2')).toThrow(/control characters/i);
    expect(() => escapeWindowsCmdArg('null\0byte')).toThrow(/control characters/i);
  });
});

describe('unified process execution primitives', () => {
  it('execProcess buffers stdout and stderr cleanly', async () => {
    const { stdout, stderr } = await execProcess(process.execPath, [
      '-e',
      'process.stdout.write("out-ok"); process.stderr.write("err-ok");',
    ]);
    expect(stdout).toBe('out-ok');
    expect(stderr).toBe('err-ok');
  });

  it('execProcessSync returns UTF-8 stdout and empty string when stdio is ignored', () => {
    const out = execProcessSync(process.execPath, ['-e', 'process.stdout.write("sync-ok")']);
    expect(out).toBe('sync-ok');

    const ignored = execProcessSync(process.execPath, ['-e', 'process.stdout.write("hidden")'], {
      stdio: 'ignore',
    });
    expect(ignored).toBe('');
  });

  it('spawnProcess streams stdin/stdout cleanly', async () => {
    const child = spawnProcess(
      process.execPath,
      ['-e', 'process.stdin.on("data", (d) => process.stdout.write("echo:" + d.toString()));'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    child.stdin.end('ping');
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    expect(code).toBe(0);
    expect(output).toBe('echo:ping');
  });
});

describe('Windows no-popup architectural guardrails', () => {
  it('forbids direct node:child_process imports outside packages/server/src/platform/process.ts', () => {
    const allowedFile = path.resolve(REPO_ROOT, 'packages/server/src/platform/process.ts');
    const packagesDir = path.join(REPO_ROOT, 'packages');
    const violations: string[] = [];

    const directImportRe =
      /(?:from\s+['"](?:node:)?child_process['"]|import\s*\(\s*['"](?:node:)?child_process['"]\s*\)|require\s*\(\s*['"](?:node:)?child_process['"]\s*\))/;

    for (const pkgName of fs.readdirSync(packagesDir)) {
      const srcDir = path.join(packagesDir, pkgName, 'src');
      for (const file of listProductionSourceFiles(srcDir)) {
        if (path.resolve(file) === allowedFile) continue;
        const content = fs.readFileSync(file, 'utf8');
        if (directImportRe.test(content)) {
          violations.push(path.relative(REPO_ROOT, file));
        }
      }
    }

    expect(
      violations,
      'Production files must not import child_process directly; use spawnProcess/execProcess/execProcessSync/spawnDetachedGui from platform/process.ts (or @deepviewer/server) so Windows console windows stay hidden.',
    ).toEqual([]);
  });

  it('keeps CreateNoWindow = true in the Windows native launcher', () => {
    const csPath = path.join(REPO_ROOT, 'packages/cli/assets/windows-app.cs');
    const source = fs.readFileSync(csPath, 'utf8');
    expect(source).toContain('psi.UseShellExecute = false;');
    expect(source).toContain('psi.CreateNoWindow = true;');
  });
});
