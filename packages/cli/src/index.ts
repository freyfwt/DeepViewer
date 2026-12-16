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

/** 探测可用端口：被占用时自动递增，port=0 时随机 */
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

  // macOS 优先用 launchctl bootstrap 放入独立服务域，防止 .app 退出后被 LaunchServices 回收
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
    console.error(`DeepViewer 后台服务启动超时，请查看日志：${logPath}`);
    process.exit(1);
  }
  console.log(`DeepViewer running in background at ${ready.url} (PID ${ready.pid})`);
  if (opts.open) openAppWindow(ready.url, { preferAppWindow: !opts.browser });
}

program
  .name('deepviewer')
  .description('DeepViewer — 本地优先的 PR 代码理解与检视工作台')
  .version('0.1.0')
  .option('-p, --port <number>', '指定监听端口（默认 3456，被占用自动递增；0 = 随机）', '3456')
  .option('--browser', '强制使用系统默认浏览器普通标签页打开（不走 --app 独立窗口）', false)
  .option('--no-open', '仅启动本地服务，不自动弹窗口')
  .option('--daemon', '以单例后台模式启动并立即打开窗口（桌面图标默认使用）', false)
  .option('--data-dir <path>', '覆盖应用数据目录（DEEPVIEWER_DATA_DIR）')
  .action(async (opts: { port: string; browser: boolean; open: boolean; daemon: boolean; dataDir?: string }) => {
    if (opts.dataDir) {
      process.env['DEEPVIEWER_DATA_DIR'] = opts.dataDir;
    }

    if (opts.daemon) {
      await launchDaemonAndOpen(opts);
      return;
    }

    // 非 --no-open 场景下，如果后台单例已在运行则直接复用并秒开窗口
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
      console.error('端口探测失败：', (err as Error).message);
      process.exit(1);
    }

    let shuttingDown = false;
    let closeFn: (() => Promise<void>) | null = null;
    const shutdown = async (reason: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\n收到 ${reason}，正在优雅退出...`);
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
    console.log('按 Ctrl+C 退出。');

    if (opts.open) {
      openAppWindow(server.url, { preferAppWindow: !opts.browser });
    }

    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
  });

program
  .command('install-app')
  .description('在当前系统安装带图标的桌面应用快捷入口（支持 macOS / Windows / Linux）')
  .option('--dir <path>', '自定义安装目录')
  .action((opts: { dir?: string }) => {
    const result = installDesktopApp({ targetDir: opts.dir });
    for (const note of result.notes) console.log(`✓ ${note}`);
  });

program
  .command('uninstall-app')
  .description('卸载已安装的桌面应用快捷入口（不影响本地数据与缓存）')
  .option('--dir <path>', '自定义卸载目录')
  .action((opts: { dir?: string }) => {
    const result = uninstallDesktopApp({ targetDir: opts.dir });
    if (result.removedPaths.length === 0) {
      console.log('未发现已安装的 DeepViewer 桌面应用。');
    } else {
      for (const p of result.removedPaths) console.log(`✓ 已移除：${p}`);
    }
  });

program
  .command('stop')
  .description('停止正在后台运行的 DeepViewer 服务')
  .option('--data-dir <path>', '覆盖应用数据目录（DEEPVIEWER_DATA_DIR）')
  .action(async (opts: { dataDir?: string }) => {
    const dataDir = opts.dataDir ?? (program.opts() as { dataDir?: string }).dataDir;
    if (dataDir) process.env['DEEPVIEWER_DATA_DIR'] = dataDir;
    const res = await stopRunningServer();
    console.log(res.message);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('启动失败：', err);
  process.exit(1);
});
