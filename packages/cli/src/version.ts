import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let cachedVersion: string | null = null;

/** Read package version dynamically from @deepviewer/cli package.json */
export function resolveAppVersion(): string {
  if (cachedVersion) return cachedVersion;
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(dir, '../package.json'),
    path.resolve(dir, '../../package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        cachedVersion = parsed.version.trim();
        return cachedVersion;
      }
    } catch {
      // Try next candidate
    }
  }
  cachedVersion = '0.2.0';
  return cachedVersion;
}
