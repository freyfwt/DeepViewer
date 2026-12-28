import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { CliAgentEngine, DetectedCliInfo, DetectedCliModel } from '@deepviewer/shared';

const execFileAsync = promisify(execFile);

/** Build an augmented PATH so GUI-launched apps (.app) still find Homebrew / ~/.gemini/bin / ~/.local/bin */
export function buildCliEnvPath(extraDir?: string): string {
  const home = os.homedir();
  const sep = process.platform === 'win32' ? ';' : ':';
  const extras =
    process.platform === 'win32'
      ? [
          extraDir,
          path.join(home, '.gemini', 'bin'),
          path.join(home, 'AppData', 'Roaming', 'npm'),
          path.join(home, '.local', 'bin'),
        ]
      : [
          extraDir,
          path.join(home, '.gemini', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.join(home, '.local', 'bin'),
          path.join(home, '.npm-global', 'bin'),
        ];
  const current = process.env['PATH'] ?? '';
  const merged = [...extras.filter((d): d is string => Boolean(d)), ...current.split(sep).filter(Boolean)];
  return Array.from(new Set(merged)).join(sep);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateNames(engine: CliAgentEngine): string[] {
  const base = engine === 'codex' ? 'codex' : 'agy';
  if (process.platform === 'win32') {
    return [`${base}.exe`, `${base}.cmd`, `${base}.bat`, base];
  }
  return [base];
}

function findBundledCodexFallback(): string | null {
  if (process.platform !== 'darwin') return null;
  const home = os.homedir();
  const directCandidates = [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
  ];
  for (const candidate of directCandidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  // Fallback: OpenAI ChatGPT/Codex extension bundled binary inside VS Code / Cursor
  const extRoots = [
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.cursor', 'extensions'),
  ];
  const archDir = process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64';
  const extCandidates: string[] = [];
  for (const root of extRoots) {
    try {
      const entries = fs.readdirSync(root);
      for (const entry of entries) {
        if (!entry.startsWith('openai.chatgpt-')) continue;
        const bin = path.join(root, entry, 'bin', archDir, 'codex');
        if (isExecutableFile(bin)) extCandidates.push(bin);
      }
    } catch {
      // ignore absent extension dir
    }
  }
  if (extCandidates.length > 0) {
    extCandidates.sort().reverse();
    return extCandidates[0]!;
  }
  return null;
}

// Windows cannot spawn npm's .cmd shim directly. Keep arguments out of cmd.exe.
export function cliCommand(binary: string, args: string[]): [string, string[]] {
  if (process.platform === 'win32' && path.basename(binary).toLowerCase() === 'codex.cmd') {
    const entry = path.join(path.dirname(binary), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (isExecutableFile(entry)) return [process.execPath, [entry, ...args]];
  }
  return [binary, args];
}

export function resolveCliBinary(engine: CliAgentEngine, configuredPath?: string | null): string | null {
  if (configuredPath && configuredPath.trim()) {
    const expanded = configuredPath.trim().startsWith('~/')
      ? path.join(os.homedir(), configuredPath.trim().slice(2))
      : configuredPath.trim();
    return isExecutableFile(expanded) ? expanded : null;
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = buildCliEnvPath().split(sep).filter(Boolean);
  const names = candidateNames(engine);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  if (engine === 'codex') {
    return findBundledCodexFallback();
  }
  return null;
}

/** Strip ANSI escape sequences and spinner carriage-return fragments from CLI output */
export function stripAnsiAndControl(raw: string): string {
  // Keep only the text after the last \r on each line
  return raw
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1] ?? '';
    })
    .join('\n')
    .trim();
}

export function parseAgyModelsOutput(raw: string): DetectedCliModel[] {
  const cleaned = stripAnsiAndControl(raw);
  const models: DetectedCliModel[] = [];
  const seen = new Set<string>();
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Fetching') || trimmed.startsWith('Usage')) continue;
    const match = trimmed.match(/^([a-zA-Z0-9._:/-]+)\s+(.+)$/);
    if (!match) continue;
    const id = match[1]!.trim();
    const label = match[2]!.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

async function probeVersion(binaryPath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(...cliCommand(binaryPath, ['--version']), {
      timeout: 5_000,
      windowsHide: true,
      env: { ...process.env, PATH: buildCliEnvPath(path.dirname(binaryPath)) },
    });
    const text = stripAnsiAndControl(stdout || stderr);
    const firstLine = text.split('\n').find((l) => l.trim().length > 0);
    return firstLine ? firstLine.slice(0, 120) : null;
  } catch {
    return null;
  }
}

async function probeAgyModels(binaryPath: string): Promise<DetectedCliModel[]> {
  try {
    const { stdout } = await execFileAsync(...cliCommand(binaryPath, ['models']), {
      timeout: 12_000,
      windowsHide: true,
      env: { ...process.env, PATH: buildCliEnvPath(path.dirname(binaryPath)) },
    });
    return parseAgyModelsOutput(stdout);
  } catch {
    return [];
  }
}

export function parseCodexModelsCache(raw: string): DetectedCliModel[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['models'])
        ? ((parsed as Record<string, unknown>)['models'] as unknown[])
        : [];
    const normalized: Array<{ id: string; label: string; priority: number }> = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const visibility = typeof rec['visibility'] === 'string' ? rec['visibility'] : 'list';
      if (visibility === 'hide' || rec['hidden'] === true) continue;
      const id =
        (typeof rec['slug'] === 'string' && rec['slug'].trim()) ||
        (typeof rec['model'] === 'string' && rec['model'].trim()) ||
        (typeof rec['id'] === 'string' && rec['id'].trim()) ||
        '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label =
        (typeof rec['display_name'] === 'string' && rec['display_name'].trim()) ||
        (typeof rec['displayName'] === 'string' && rec['displayName'].trim()) ||
        id;
      const priority = typeof rec['priority'] === 'number' && Number.isFinite(rec['priority']) ? rec['priority'] : 999;
      normalized.push({ id, label, priority });
    }
    normalized.sort((a, b) => a.priority - b.priority);
    return normalized.map(({ id, label }) => ({ id, label }));
  } catch {
    return [];
  }
}

function readCodexModelsFromCache(): DetectedCliModel[] {
  const codexHome = process.env['CODEX_HOME']?.trim() || path.join(os.homedir(), '.codex');
  const cachePath = path.join(codexHome, 'models_cache.json');
  try {
    if (!fs.existsSync(cachePath)) return [];
    return parseCodexModelsCache(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return [];
  }
}

async function probeCodexModelsViaAppServer(binaryPath: string): Promise<DetectedCliModel[]> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (models: DetectedCliModel[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(models);
    };

    const child = spawn(...cliCommand(binaryPath, ['app-server', '--stdio']), {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, PATH: buildCliEnvPath(path.dirname(binaryPath)), NO_COLOR: '1' },
    });

    const timer = setTimeout(() => finish([]), 8_000);
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as { id?: number; result?: { data?: unknown[] } };
          if (msg.id === 1) {
            child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
            child.stdin.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
          } else if (msg.id === 2) {
            const data = Array.isArray(msg.result?.data) ? msg.result!.data : [];
            finish(parseCodexModelsCache(JSON.stringify(data)));
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    child.once('error', () => finish([]));
    child.once('close', () => finish([]));
    try {
      child.stdin.write(
        `${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'deepviewer', version: '0.2.0' } } })}\n`,
      );
    } catch {
      finish([]);
    }
  });
}

async function probeCodexModels(binaryPath: string): Promise<DetectedCliModel[]> {
  const cached = readCodexModelsFromCache();
  if (cached.length > 0) return cached;
  return probeCodexModelsViaAppServer(binaryPath);
}

export async function detectSingleCli(
  engine: CliAgentEngine,
  configuredPath?: string | null,
): Promise<DetectedCliInfo> {
  const binaryPath = resolveCliBinary(engine, configuredPath);
  if (!binaryPath) {
    return { engine, installed: false, binaryPath: null, version: null, models: [] };
  }
  const [version, models] = await Promise.all([
    probeVersion(binaryPath),
    engine === 'antigravity' ? probeAgyModels(binaryPath) : probeCodexModels(binaryPath),
  ]);
  return { engine, installed: true, binaryPath, version, models };
}

let inFlightDetect: Promise<DetectedCliInfo[]> | null = null;

export async function detectInstalledClis(): Promise<DetectedCliInfo[]> {
  if (!inFlightDetect) {
    inFlightDetect = Promise.all([detectSingleCli('codex'), detectSingleCli('antigravity')]).finally(() => {
      inFlightDetect = null;
    });
  }
  return inFlightDetect;
}
