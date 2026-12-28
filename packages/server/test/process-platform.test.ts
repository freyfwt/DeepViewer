import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand,
  execProcess,
  execProcessSync,
  resolveProcessCommand,
  spawnDetachedGui,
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

  it('unwraps pure pass-through native .exe .cmd shims directly without cmd.exe', () => {
    const shimPath = 'C:\\Users\\me\\AppData\\Roaming\\npm\\native-cli.cmd';
    const targetExe = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\native-cli\\bin\\native-cli.exe';
    const shimBody = [
      '@ECHO off',
      'SETLOCAL',
      'SET dp0=%~dp0',
      '"%dp0%\\node_modules\\native-cli\\bin\\native-cli.exe" %*',
    ].join('\r\n');

    const resolved = resolveProcessCommand(shimPath, ['--prompt=hello\nworld'], {
      platform: 'win32',
      fileExists: (p) => p === targetExe,
      readFile: (p) => (p === shimPath ? shimBody : ''),
    });

    expect(resolved).toEqual({
      command: targetExe,
      args: ['--prompt=hello\nworld'],
    });
  });

  it('does NOT bypass .cmd wrapper when it mutates custom environment variables', () => {
    const shimPath = 'C:\\Program Files\\IDE\\bin\\ide.cmd';
    const targetExe = 'C:\\Program Files\\IDE\\IDE.exe';
    const shimBody = [
      '@echo off',
      'setlocal',
      'set ELECTRON_RUN_AS_NODE=1',
      '"%~dp0..\\IDE.exe" %*',
    ].join('\r\n');

    const resolved = resolveProcessCommand(shimPath, ['--version'], {
      platform: 'win32',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
      fileExists: (p) => p === targetExe,
      readFile: (p) => (p === shimPath ? shimBody : ''),
    });

    expect(resolved.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolved.windowsVerbatimArguments).toBe(true);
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

  it('falls back to cmd.exe /d /s /c with BatBadBut double-escaping, = quoting, and command % escaping', () => {
    const batPath = 'C:\\Program Files\\dir%TEMP%pct\\tool.bat';
    const payload = 'foo" & echo COMMAND_INJECTED & rem "';
    const resolved = resolveProcessCommand(batPath, ['--version', '--key=val', payload], {
      platform: 'win32',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
      fileExists: () => false,
      readFile: () => '@echo off\r\n"%~dp0\\real.exe" %*\r\n',
    });

    expect(resolved.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolved.windowsVerbatimArguments).toBe(true);
    expect(resolved.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);

    const cmdLine = resolved.args[3]!;
    // Command path must caret-escape spaces and % so cmd.exe never expands %TEMP%
    expect(cmdLine).toContain('C:\\Program^ Files\\dir^%TEMP^%pct\\tool.bat');
    expect(cmdLine).toContain(' --version ');
    // `=` is a Windows batch delimiter so `--key=val` must be quoted & double-escaped
    expect(cmdLine).toContain('^^^"--key=val^^^"');
    // BatBadBut payload must be double-escaped (^^^" and ^^^&) to survive both cmd.exe passes
    expect(cmdLine).toContain('^^^"foo\\^^^" ^^^& echo COMMAND_INJECTED ^^^& rem \\^^^"^^^"');
  });

  it('escapes Windows cmd.exe command paths and rejects control characters', () => {
    expect(escapeWindowsCmdCommand('C:\\dir%TEMP%pct\\run (1).bat')).toBe(
      'C:\\dir^%TEMP^%pct\\run^ ^(1^).bat',
    );
    expect(() => escapeWindowsCmdCommand('C:\\bad\npath.bat')).toThrow(/control characters/i);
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

  it('execProcess rejects asynchronously instead of throwing synchronously on resolution error', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let promise: Promise<unknown> | undefined;
    try {
      // Must NOT throw synchronously — must return a rejected Promise
      promise = execProcess('C:\\nonexistent\\tool.bat', ['bad\nnewline']);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, 'platform', originalDescriptor);
      }
    }
    await expect(promise).rejects.toThrow(/control characters/i);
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

  it('spawnDetachedGui invokes onError instead of crashing on async ENOENT', async () => {
    const missingBin = path.join(os.tmpdir(), `deepviewer-missing-gui-${Date.now()}`);
    const err = await new Promise<Error>((resolve) => {
      spawnDetachedGui(missingBin, ['--version'], {
        onError: (e) => resolve(e),
      });
    });
    expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
  });

  it.runIf(process.platform === 'win32')(
    'Windows E2E: .bat fallback prevents BatBadBut command injection and preserves special args/paths',
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-win-bat-'));
      const trickyDir = path.join(tmpRoot, 'dir %TEMP% pct');
      fs.mkdirSync(trickyDir, { recursive: true });
      const dumpJs = path.join(tmpRoot, 'dump.js');
      const batPath = path.join(trickyDir, 'tool.bat');
      const escapeBatchLiteral = (value: string) => value.replace(/%/g, '%%');
      fs.writeFileSync(dumpJs, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
      fs.writeFileSync(
        batPath,
        `@echo off\r\n"${escapeBatchLiteral(process.execPath)}" "${escapeBatchLiteral(dumpJs)}" %*\r\n`,
        'utf8',
      );

      const trickyArgs = [
        'foo" & echo COMMAND_INJECTED & rem "',
        '--key=val',
        '%TEMP%',
        'a & b | c ^ d',
        'path\\with\\"quote\\',
        '',
      ];

      try {
        const { stdout } = await execProcess(batPath, trickyArgs, { timeoutMs: 10_000 });
        expect(stdout).not.toContain('COMMAND_INJECTED\r');
        expect(stdout).not.toContain('COMMAND_INJECTED\n');
        expect(JSON.parse(stdout)).toEqual(trickyArgs);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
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
