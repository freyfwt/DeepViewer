import { serve } from '@hono/node-server';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';
import { createApp, createStaticFallback } from './app.js';
import { closeDb } from './db/client.js';
import { clearStaleRunningFileReviews } from './db/repositories/file-reviews.repo.js';
import { recoverStaleRunningExplanations } from './db/repositories/explanations.repo.js';
import { getAppDataDir, ensureAppDataDir } from './config/paths.js';
import { configureProxyFromEnv } from './config/proxy.js';
import { taskRegistry } from './services/task-registry.js';

export { getAppDataDir, ensureAppDataDir };
export {
  execProcess,
  execProcessSync,
  resolveProcessCommand,
  spawnDetachedGui,
  spawnProcess,
  type ExecProcessOptions,
  type ExecProcessResult,
  type ExecProcessSyncOptions,
  type ResolveCommandOptions,
  type ResolvedProcessCommand,
  type SpawnDetachedGuiOptions,
  type SpawnProcessOptions,
} from './platform/process.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  webDistDir?: string | null;
  onShutdownRequest?: () => void;
}

export interface RunningServer {
  port: number;
  url: string;
  app: Hono;
  close: () => Promise<void>;
}

/**
 * 启动本地 Hono 服务（默认严格监听 127.0.0.1）。
 * 既可直接运行（tsx watch src/index.ts），也导出给 @deepviewer/cli 编程调用。
 */
export async function startServer(opts: StartServerOptions = {}): Promise<RunningServer> {
  configureProxyFromEnv();
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? Number(process.env['PORT'] ?? 3456);

  // 服务重启后内存中已无任何活跃任务，先清理上次强杀/崩溃遗留的孤儿 running 状态
  const staleReviews = clearStaleRunningFileReviews();
  const staleExplanations = recoverStaleRunningExplanations();
  if (staleReviews > 0 || staleExplanations > 0) {
    console.warn(
      `[DeepViewer] Recovered stale running rows on startup: file_reviews=${staleReviews}, file_explanations=${staleExplanations}`,
    );
  }

  const app = createApp({ onShutdown: opts.onShutdownRequest });

  // 静态托管（CLI / 生产模式）
  const webDistDir =
    opts.webDistDir ??
    process.env['DEEPVIEWER_WEB_DIST'] ??
    resolveDefaultWebDist();
  if (webDistDir && fs.existsSync(path.resolve(webDistDir, 'index.html'))) {
    createStaticFallback(webDistDir)(app);
  }

  const server = serve({ fetch: app.fetch, port, hostname: host });

  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', (err) => reject(err));
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    app,
    close: async () => {
      taskRegistry.cancelAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDb();
    },
  };
}

function resolveDefaultWebDist(): string | null {
  // 相对 server 编译产物解析 packages/web/dist：
  // dist/index.js → ../web/dist（packages/web/dist）与 src 直接运行时的回退路径
  const moduleFile = fileURLToPath(import.meta.url);
  const moduleDir = path.dirname(moduleFile);
  const candidates = [
    path.resolve(moduleDir, '../../web/dist'),
    path.resolve(moduleDir, '../web/dist'),
    path.resolve(moduleDir, '../../../packages/web/dist'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

// 直接运行（tsx watch src/index.ts 或 node dist/index.js）时启动开发服务。
// 注意：必须与本模块自身路径比较，避免被 CLI 等其他入口 import 时误触发。
const thisModulePath = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(thisModulePath);

if (isDirectRun) {
  const port = Number(process.env['PORT'] ?? 3456);
  startServer({ port })
    .then((server) => {
      console.log(`DeepViewer dev server running at ${server.url}`);
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
