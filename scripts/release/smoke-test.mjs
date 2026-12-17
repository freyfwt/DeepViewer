import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

function findFilesByName(dir, filename, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findFilesByName(full, filename, results);
    } else if (entry.name === filename) {
      results.push(full);
    }
  }
  return results;
}

/** Verify macOS Mach-O binaries do not link against Homebrew or /usr/local dylibs */
export function verifyMacDylibPortability(nodeBin, appDir) {
  const binaries = [nodeBin, ...findFilesByName(appDir, 'better_sqlite3.node')];
  for (const bin of binaries) {
    const out = execFileSync('otool', ['-L', bin], { encoding: 'utf8' });
    const badLines = out
      .split('\n')
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('/opt/homebrew/') || l.startsWith('/usr/local/') || l.startsWith('/opt/local/'));
    if (badLines.length > 0) {
      throw new Error(`Non-portable dylib dependency in ${bin}:\n${badLines.join('\n')}`);
    }
  }
  console.log(`✓ Verified macOS dylib portability (${binaries.length} binaries checked)`);
}

/** Launch bundled Node runtime and verify health, SPA HTML, SQLite settings API, and graceful shutdown */
export async function runBundleSmokeTest({ nodeBin, cliEntry, webDistDir }) {
  if (!fs.existsSync(nodeBin)) throw new Error(`Bundled node not found: ${nodeBin}`);
  if (!fs.existsSync(cliEntry)) throw new Error(`Bundled CLI entry not found: ${cliEntry}`);
  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
    throw new Error(`Bundled web-dist/index.html not found: ${webDistDir}`);
  }

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-bundle-smoke-'));
  const logs = [];
  let child = null;

  try {
    child = spawn(nodeBin, [cliEntry, '--no-open', '--port', '0'], {
      env: {
        ...process.env,
        DEEPVIEWER_DATA_DIR: tmpDataDir,
        DEEPVIEWER_WEB_DIST: webDistDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', (d) => logs.push(String(d)));
    child.stderr.on('data', (d) => logs.push(String(d)));

    const runtimeFile = path.join(tmpDataDir, 'server.json');
    const deadline = Date.now() + 15_000;
    let runtime = null;

    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Bundled server exited early (code=${child.exitCode}):\n${logs.join('')}`);
      }
      if (fs.existsSync(runtimeFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
          if (parsed && typeof parsed.url === 'string') {
            const healthRes = await fetch(`${parsed.url}/api/health`);
            if (healthRes.ok) {
              const body = await healthRes.json();
              if (body && body.ok === true) {
                runtime = parsed;
                break;
              }
            }
          }
        } catch {
          // Retry until ready
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (!runtime) {
      throw new Error(`Timed out waiting for bundled server:\n${logs.join('')}`);
    }

    // Verify SPA static assets served from DEEPVIEWER_WEB_DIST
    const htmlRes = await fetch(`${runtime.url}/`);
    if (!htmlRes.ok) throw new Error(`GET / returned ${htmlRes.status}`);
    const html = await htmlRes.text();
    if (!html.toLowerCase().includes('<html') || !html.includes('root')) {
      throw new Error('GET / did not return expected SPA index.html');
    }

    // Verify SQLite (better-sqlite3) database initialization & query path
    const settingsRes = await fetch(`${runtime.url}/api/settings`);
    if (!settingsRes.ok) {
      throw new Error(`GET /api/settings returned ${settingsRes.status}: ${await settingsRes.text()}`);
    }

    // Verify graceful shutdown
    const shutRes = await fetch(`${runtime.url}/api/shutdown`, { method: 'POST' });
    if (!shutRes.ok) throw new Error(`POST /api/shutdown returned ${shutRes.status}`);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for server shutdown')), 5000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code === 0 || code === null) resolve();
        else reject(new Error(`Bundled server exited with non-zero code ${code}`));
      });
    });

    console.log(`✓ Smoke test passed (${runtime.url}: /api/health, /, /api/settings, /api/shutdown)`);
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}
