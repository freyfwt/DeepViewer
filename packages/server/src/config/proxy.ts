import { execFileSync } from 'node:child_process';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

let configured = false;

interface ResolvedProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
  source: 'env' | 'windows-system';
}

function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9.-]+:\d+$/i.test(trimmed)) return `http://${trimmed}`;
  return undefined;
}

function parseWindowsProxyServer(raw: string): { httpProxy?: string; httpsProxy?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (!trimmed.includes('=')) {
    const url = normalizeProxyUrl(trimmed);
    return { httpProxy: url, httpsProxy: url };
  }
  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  for (const part of trimmed.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const proto = part.slice(0, idx).trim().toLowerCase();
    const val = normalizeProxyUrl(part.slice(idx + 1));
    if (!val) continue;
    if (proto === 'http') httpProxy = val;
    else if (proto === 'https') httpsProxy = val;
  }
  return { httpProxy, httpsProxy: httpsProxy ?? httpProxy };
}

function convertWindowsProxyOverride(raw: string | undefined): string[] {
  if (!raw) return [];
  const entries: string[] = [];
  for (const item of raw.split(';')) {
    const trimmed = item.trim();
    if (!trimmed || trimmed === '*') continue;
    if (trimmed.toLowerCase() === '<local>') {
      entries.push('localhost', '127.0.0.1', '::1');
      continue;
    }
    if (trimmed.startsWith('*.')) {
      const rest = trimmed.slice(2);
      // 仅转换纯域名后缀（*.example.com -> .example.com），避免带中间通配符的条目干扰
      if (rest && !rest.includes('*')) {
        entries.push(`.${rest}`);
      }
      continue;
    }
    if (!trimmed.includes('*')) {
      entries.push(trimmed);
    }
  }
  return entries;
}

function readWindowsSystemProxy(): ResolvedProxyConfig | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true },
    );
    const enableMatch = out.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
    if (!enableMatch) return null;
    const enabled = Number.parseInt(enableMatch[1]!, enableMatch[1]!.startsWith('0x') ? 16 : 10);
    if (enabled !== 1) return null;

    const serverMatch = out.match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/im);
    if (!serverMatch) return null;
    const { httpProxy, httpsProxy } = parseWindowsProxyServer(serverMatch[1]!);
    if (!httpProxy && !httpsProxy) return null;

    const overrideMatch = out.match(/^\s*ProxyOverride\s+REG_SZ\s+(.+)$/im);
    const overrideEntries = convertWindowsProxyOverride(overrideMatch?.[1]);
    const noProxySet = new Set([...overrideEntries, 'localhost', '127.0.0.1', '::1']);

    return {
      httpProxy,
      httpsProxy,
      noProxy: Array.from(noProxySet).join(','),
      source: 'windows-system',
    };
  } catch {
    return null;
  }
}

function resolveProxyConfig(): ResolvedProxyConfig | null {
  const envHttp = normalizeProxyUrl(process.env['HTTP_PROXY'] ?? process.env['http_proxy']);
  const envHttps = normalizeProxyUrl(
    process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? envHttp,
  );
  if (envHttp || envHttps) {
    const existingNoProxy = (process.env['NO_PROXY'] ?? process.env['no_proxy'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const noProxySet = new Set([...existingNoProxy, 'localhost', '127.0.0.1', '::1']);
    return {
      httpProxy: envHttp,
      httpsProxy: envHttps,
      noProxy: Array.from(noProxySet).join(','),
      source: 'env',
    };
  }
  return readWindowsSystemProxy();
}

/**
 * 为 Node.js 全局 fetch（含 @octokit/rest 与 LLM 请求）及子进程（git / gh）启用代理支持：
 * 1. 优先读取 HTTP_PROXY / HTTPS_PROXY / NO_PROXY 环境变量；
 * 2. 若未设置，在 Windows 下自动回退读取系统代理（Internet Settings 注册表），
 *    避免双击桌面图标启动时因缺少终端代理环境变量而直连超时。
 */
export function configureProxyFromEnv(): boolean {
  if (configured) return false;

  const resolved = resolveProxyConfig();
  if (!resolved) return false;

  // 同步回填环境变量，使 git clone / git fetch 等子进程也自动走系统代理
  if (resolved.httpProxy && !process.env['HTTP_PROXY'] && !process.env['http_proxy']) {
    process.env['HTTP_PROXY'] = resolved.httpProxy;
  }
  if (resolved.httpsProxy && !process.env['HTTPS_PROXY'] && !process.env['https_proxy']) {
    process.env['HTTPS_PROXY'] = resolved.httpsProxy;
  }
  if (resolved.noProxy && !process.env['NO_PROXY'] && !process.env['no_proxy']) {
    process.env['NO_PROXY'] = resolved.noProxy;
  }

  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: resolved.httpProxy,
      httpsProxy: resolved.httpsProxy,
      noProxy: resolved.noProxy,
    }),
  );
  configured = true;
  console.log(
    `[DeepViewer] Proxy enabled (${resolved.source}): ${resolved.httpsProxy ?? resolved.httpProxy}`,
  );
  return true;
}
