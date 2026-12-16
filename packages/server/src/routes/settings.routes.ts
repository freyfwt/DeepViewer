import { Hono } from 'hono';
import { UpdateSettingsInputSchema } from '@deepviewer/shared';
import { getSettings, updateSettings, resetPrompts } from '../db/repositories/settings.repo.js';
import { validationError } from '../errors.js';
import { resolveGithubTokenWithFallback } from '../host/github-auth.js';
import { githubProvider } from '../host/provider-instance.js';
import { detectGhCliToken } from '../host/github-auth.js';
import { getCacheStats, pruneCache, requireCacheDir } from '../git/cache-manager.js';
import {
  elevateCreateDirectoryMac,
  ensureWritableDirectory,
  getRecommendedCacheDir,
  pickDirectoryDialog,
} from '../services/system-fs.service.js';

export const settingsRoutes = new Hono();

const VERSION = '0.1.0';

settingsRoutes.get('/api/health', (c) => c.json({ ok: true, version: VERSION }));

settingsRoutes.get('/api/settings', (c) => {
  return c.json(getSettings());
});

settingsRoutes.put('/api/settings', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = UpdateSettingsInputSchema.safeParse(body);
  if (!parsed.success) {
    throw validationError('Invalid settings payload', parsed.error.issues);
  }
  const patch = parsed.data;

  // cacheDir 变更：自动展开 ~、自动递归创建不存在的目录并检测写权限
  if (patch.cacheDir !== undefined && patch.cacheDir !== null && patch.cacheDir.trim() !== '') {
    const { dir } = ensureWritableDirectory(patch.cacheDir);
    patch.cacheDir = dir;
  }

  const updated = updateSettings(patch as Parameters<typeof updateSettings>[0]);
  return c.json(updated);
});

settingsRoutes.get('/api/system/recommended-cache-dir', (c) => {
  return c.json({ path: getRecommendedCacheDir() });
});

settingsRoutes.post('/api/system/pick-directory', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { initialDir?: string | null };
  const selected = await pickDirectoryDialog(body.initialDir);
  return c.json({ cancelled: selected === null, path: selected });
});

settingsRoutes.post('/api/system/authorize-cache-dir', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { path?: string } | null;
  if (!body?.path || !body.path.trim()) {
    throw validationError('path must not be empty');
  }
  const { dir, created } = await elevateCreateDirectoryMac(body.path);
  const settings = updateSettings({ cacheDir: dir });
  return c.json({ settings, created });
});

settingsRoutes.post('/api/settings/reset-prompts', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { keys?: string[] };
  return c.json(resetPrompts(body.keys));
});

settingsRoutes.get('/api/github/auth-status', async (c) => {
  const settings = getSettings();
  const resolved = await resolveGithubTokenWithFallback(settings.githubAuthMode);
  const status = await githubProvider.getAuthStatus();
  const ghCliAvailable = (await detectGhCliToken()) !== null;
  return c.json({
    ...status,
    mode: resolved.mode,
    authenticated: resolved.token !== null && status.authenticated !== false,
    ghCliAvailable,
  });
});

settingsRoutes.get('/api/cache/stats', async (c) => {
  const settings = getSettings();
  return c.json(await getCacheStats(requireCacheDir(settings.cacheDir)));
});

settingsRoutes.post('/api/cache/prune', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    olderThanDays?: number;
    targetWorktreePath?: string;
  };
  const settings = getSettings();
  return c.json(await pruneCache(requireCacheDir(settings.cacheDir), body));
});
