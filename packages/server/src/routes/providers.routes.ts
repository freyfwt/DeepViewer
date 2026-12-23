import { Hono } from 'hono';
import { UpsertProviderInputBaseSchema, UpsertProviderInputSchema } from '@deepviewer/shared';
import {
  listProviders,
  getProviderConfig,
  createProvider,
  updateProvider,
  deleteProvider,
  resolveProviderWithKey,
} from '../db/repositories/providers.repo.js';
import { validationError, notFoundError } from '../errors.js';
import { createLlmClientFor } from '../agent/builtin.provider.js';
import { detectInstalledClis } from '../agent/cli/detect.js';
import { testCliProvider } from '../agent/cli/cli-executor.js';

export const providersRoutes = new Hono();

providersRoutes.get('/api/providers', (c) => {
  return c.json(listProviders());
});

providersRoutes.get('/api/providers/cli/detect', async (c) => {
  const detected = await detectInstalledClis();
  return c.json({ clis: detected });
});

providersRoutes.post('/api/providers', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = UpsertProviderInputSchema.safeParse(body);
  if (!parsed.success) {
    throw validationError('Invalid provider configuration', parsed.error.issues);
  }
  const input = parsed.data;
  if (input.kind !== 'cli_agent' && (!input.apiKey || !input.apiKey.trim())) {
    throw validationError('apiKey is required when creating a provider (pass "ollama" for local Ollama)');
  }
  const config = createProvider({ ...input, apiKey: input.apiKey });
  return c.json(config, 201);
});

providersRoutes.put('/api/providers/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const parsed = UpsertProviderInputBaseSchema.partial().safeParse(body);
  if (!parsed.success) {
    throw validationError('Invalid provider configuration', parsed.error.issues);
  }
  const existing = getProviderConfig(id);
  if (!existing) throw notFoundError('Provider not found');

  const merged = UpsertProviderInputSchema.safeParse({
    name: parsed.data.name ?? existing.name,
    kind: parsed.data.kind ?? existing.kind,
    protocol: parsed.data.protocol ?? existing.protocol,
    baseUrl: parsed.data.baseUrl ?? existing.baseUrl,
    model: parsed.data.model ?? existing.model,
    temperature: parsed.data.temperature ?? existing.temperature,
    maxToolSteps: parsed.data.maxToolSteps ?? existing.maxToolSteps,
    maxTokens: parsed.data.maxTokens ?? existing.maxTokens,
    reasoningEffort:
      parsed.data.reasoningEffort !== undefined ? parsed.data.reasoningEffort : existing.reasoningEffort,
    extraHeaders: parsed.data.extraHeaders ?? existing.extraHeaders,
    cliConfig: parsed.data.cliConfig !== undefined ? parsed.data.cliConfig : existing.cliConfig,
  });
  if (!merged.success) {
    throw validationError('Invalid provider configuration', merged.error.issues);
  }
  return c.json(updateProvider(id, parsed.data));
});

providersRoutes.delete('/api/providers/:id', (c) => {
  const id = c.req.param('id');
  const existing = getProviderConfig(id);
  if (!existing) throw notFoundError('Provider not found');
  deleteProvider(id);
  return c.json({ deleted: true });
});

providersRoutes.post('/api/providers/:id/test', async (c) => {
  const id = c.req.param('id');
  const resolved = resolveProviderWithKey(id);
  if (!resolved) throw notFoundError('Provider not found');
  const started = Date.now();
  const controller = new AbortController();
  const timeoutMs = resolved.config.kind === 'cli_agent' ? 50_000 : 30_000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (resolved.config.kind === 'cli_agent') {
      const info = await testCliProvider(
        { ...resolved.config, apiKey: resolved.apiKey },
        controller.signal,
      );
      return c.json({ ok: true, latencyMs: Date.now() - started, message: info.binaryPath });
    }
    const client = createLlmClientFor(resolved.config.protocol);
    await client.complete({
      baseUrl: resolved.config.baseUrl,
      apiKey: resolved.apiKey || 'ollama',
      model: resolved.config.model,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      temperature: 0,
      maxTokens: 16,
      extraHeaders: resolved.config.extraHeaders,
      signal: controller.signal,
    });
    return c.json({ ok: true, latencyMs: Date.now() - started });
  } catch (err) {
    return c.json({
      ok: false,
      latencyMs: Date.now() - started,
      message: (err as Error).message ?? 'Connection failed',
    });
  } finally {
    clearTimeout(timeout);
  }
});
