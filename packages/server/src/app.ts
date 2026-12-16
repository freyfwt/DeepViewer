import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { AppError } from './errors.js';
import { settingsRoutes } from './routes/settings.routes.js';
import { providersRoutes } from './routes/providers.routes.js';
import { reposRoutes } from './routes/repos.routes.js';
import { prsRoutes } from './routes/prs.routes.js';
import { aiRoutes } from './routes/ai.routes.js';
import { commentsRoutes } from './routes/comments.routes.js';

export interface CreateAppOptions {
  onShutdown?: () => void;
}

export function createApp(opts: CreateAppOptions = {}): Hono {
  const app = new Hono();

  // 统一错误响应格式
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(
        { error: { code: err.code, message: err.message, details: err.details ?? {} } },
        err.status as 400,
      );
    }
    if (err instanceof ZodError) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Request validation failed',
            details: err.issues,
          },
        },
        400,
      );
    }
    // Uncaught exception: log sanitized stack trace to stderr
    const message = err instanceof Error ? err.message : String(err);
    console.error('[DeepViewer] Internal error:', message, err instanceof Error ? err.stack?.split('\n').slice(0, 6).join('\n') : '');
    return c.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
          details: {},
        },
      },
      500,
    );
  });

  app.notFound((c) =>
    c.json(
      { error: { code: 'NOT_FOUND', message: 'Endpoint not found', details: {} } },
      404,
    ),
  );

  app.post('/api/shutdown', (c) => {
    if (opts.onShutdown) {
      setTimeout(() => opts.onShutdown?.(), 120);
      return c.json({ shuttingDown: true });
    }
    return c.json({ shuttingDown: false }, 400);
  });

  app.route('/', settingsRoutes);
  app.route('/', providersRoutes);
  app.route('/', reposRoutes);
  app.route('/', prsRoutes);
  app.route('/', aiRoutes);
  app.route('/', commentsRoutes);

  return app;
}

/** 生产/CLI 模式：托管 web/dist 静态资源，非 /api GET 回退 index.html */
export function createStaticFallback(webDistDir: string): (app: Hono) => void {
  const resolved = path.resolve(webDistDir);
  const indexHtml = path.join(resolved, 'index.html');

  return (app: Hono) => {
    app.use('*', async (c, next) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith('/api/')) return next();
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();

      // 防路径穿越
      const rel = path.normalize(reqPath).replace(/^([/\\]|\.\.)+/, '');
      const candidate = path.join(resolved, rel);
      if (candidate.startsWith(resolved) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate);
        const mime =
          ext === '.html' ? 'text/html; charset=utf-8'
          : ext === '.js' ? 'text/javascript; charset=utf-8'
          : ext === '.css' ? 'text/css; charset=utf-8'
          : ext === '.svg' ? 'image/svg+xml'
          : ext === '.json' ? 'application/json'
          : ext === '.webmanifest' ? 'application/manifest+json; charset=utf-8'
          : ext === '.png' ? 'image/png'
          : ext === '.ico' ? 'image/x-icon'
          : ext === '.map' ? 'application/json'
          : 'application/octet-stream';
        return c.body(fs.readFileSync(candidate), 200, { 'Content-Type': mime });
      }

      // SPA 回退
      if (fs.existsSync(indexHtml)) {
        return c.body(fs.readFileSync(indexHtml), 200, {
          'Content-Type': 'text/html; charset=utf-8',
        });
      }
      return next();
    });
  };
}
