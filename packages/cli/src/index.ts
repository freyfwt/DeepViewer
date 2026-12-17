#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { program } from 'commander';
import { startServer } from '@deepviewer/server';
import { openAppWindow } from './browser.js';
import {
  clearRuntimeInfo,
  findRunningServer,
  getServerLogPath,
  startMacLaunchdDaemon,
  stopRunningServer,
  waitForServer,
  writeRuntimeInfo,
} from './runtime.js';
import { installDesktopApp, uninstallDesktopApp } from './installer.js';
import { resolveAppVersion } from './version.js';

/** Find an available port: auto-increment if occupied, or pick a random port when preferred is 0 */
function findFreePort(preferred: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryListen = (port: number, attemptsLeft: number) => {
      const server = net.createServer();
      server.once('error', (err: NodeJS.ErrnoException) => {
        server.close();
        if (err.code === 'EADDRINUSE' && attemptsLeft > 0 && port !== 0) {
          tryListen(port + 1, attemptsLeft - 1);
        } else {
          reject(err);
        }
      });
      server.once('listening', () => {
        const address = server.address();
        const actualPort = typeof address === 'object' && address !== null ? address.port : port;
        server.close(() => resolve(actualPort));
      });
      server.listen(port, '127.0.0.1');
    };
    tryListen(preferred, 20);
  });
}

async function launchDaemonAndOpen(opts: {
  port: string;
  browser: boolean;
  open: boolean;
  dataDir?: string;
}): Promise<void> {
  const existing = await findRunningServer();
  if (existing) {
    console.log(`DeepViewer already running at ${existing.url}`);
    if (opts.open) openAppWindow(existing.url, { preferAppWindow: !opts.browser });
    return;
  }

  const cliEntry = fileURLToPath(import.meta.url);
  const logPath = getServerLogPath();
  const args = [cliEntry, '--no-open', '--port', opts.port];
  if (opts.dataDir) args.push('--data-dir', opts.dataDir);

  // On macOS, prefer launchctl bootstrap in a separate service domain so LaunchServices doesn't kill the child when .app exits
  const startedViaLaunchd = startMacLaunchdDaemon(process.execPath, args, logPath);
  if (!startedViaLaunchd) {
    const outFd = fs.openSync(logPath, 'a');
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: process.env,
      windowsHide: true,
    });
    child.unref();
    fs.closeSync(outFd);
  }

  const ready = await waitForServer(12_000);
  if (!ready) {
    console.error(`Timed out waiting for DeepViewer background service to start. See logs: ${logPath}`);
    process.exit(1);
  }
  console.log(`DeepViewer running in background at ${ready.url} (PID ${ready.pid})`);
  if (opts.open) openAppWindow(ready.url, { preferAppWindow: !opts.browser });
}

program
  .name('deepviewer')
  .description('DeepViewer — Local-first PR code comprehension and review workbench')
  .version(resolveAppVersion())
  .option('-p, --port <number>', 'Listening port (default 3456, auto-increments if occupied; 0 = random)', '3456')
  .option('--browser', 'Open in a regular tab of the system default browser instead of a standalone --app window', false)
  .option('--no-open', 'Start the local server only without opening a window')
  .option('--daemon', 'Start as a singleton background service and open the window immediately (used by desktop launchers)', false)
  .option('--data-dir <path>', 'Override application data directory (DEEPVIEWER_DATA_DIR)')
  .action(async (opts: { port: string; browser: boolean; open: boolean; daemon: boolean; dataDir?: string }) => {
    if (opts.dataDir) {
      process.env['DEEPVIEWER_DATA_DIR'] = opts.dataDir;
    }

    if (opts.daemon) {
      await launchDaemonAndOpen(opts);
      return;
    }

    // Unless --no-open is set, reuse an already running singleton server and open the window immediately
    if (opts.open) {
      const existing = await findRunningServer();
      if (existing) {
        console.log(`DeepViewer already running at ${existing.url}`);
        openAppWindow(existing.url, { preferAppWindow: !opts.browser });
        return;
      }
    }

    const requestedPort = Number(opts.port);
    let port: number;
    try {
      port = await findFreePort(requestedPort);
    } catch (err) {
      console.error('Failed to find an available port:', (err as Error).message);
      process.exit(1);
    }

    let shuttingDown = false;
    let closeFn: (() => Promise<void>) | null = null;
    const shutdown = async (reason: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\nReceived ${reason}, shutting down gracefully...`);
      try {
        clearRuntimeInfo(process.pid);
        await closeFn?.();
      } catch {
        // ignore
      }
      process.exit(0);
    };

    const server = await startServer({
      port,
      host: '127.0.0.1',
      onShutdownRequest: () => void shutdown('API shutdown'),
    });
    closeFn = server.close;

    writeRuntimeInfo({
      pid: process.pid,
      port: server.port,
      url: server.url,
      startedAt: new Date().toISOString(),
    });

    console.log(`DeepViewer running at ${server.url}`);
    console.log('Press Ctrl+C to stop.');

    if (opts.open) {
      openAppWindow(server.url, { preferAppWindow: !opts.browser });
    }

    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
  });

program
  .command('install-app')
  .description('Install a desktop app shortcut with icon for the current OS (macOS / Windows / Linux)')
  .option('--dir <path>', 'Custom installation directory')
  .action((opts: { dir?: string }) => {
    const result = installDesktopApp({ targetDir: opts.dir });
    for (const note of result.notes) console.log(`✓ ${note}`);
  });

program
  .command('uninstall-app')
  .description('Uninstall the desktop app shortcut (local data and cache are preserved)')
  .option('--dir <path>', 'Custom uninstall directory')
  .action((opts: { dir?: string }) => {
    const result = uninstallDesktopApp({ targetDir: opts.dir });
    if (result.removedPaths.length === 0) {
      console.log('No installed DeepViewer desktop app found.');
    } else {
      for (const p of result.removedPaths) console.log(`✓ Removed: ${p}`);
    }
  });

program
  .command('stop')
  .description('Stop the running DeepViewer background service')
  .option('--data-dir <path>', 'Override application data directory (DEEPVIEWER_DATA_DIR)')
  .action(async (opts: { dataDir?: string }) => {
    const dataDir = opts.dataDir ?? (program.opts() as { dataDir?: string }).dataDir;
    if (dataDir) process.env['DEEPVIEWER_DATA_DIR'] = dataDir;
    const res = await stopRunningServer();
    console.log(res.message);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
