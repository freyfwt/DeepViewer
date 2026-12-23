import { nanoid } from 'nanoid';
import { desc, eq } from 'drizzle-orm';
import type { AgentProviderConfig, UpsertProviderInput } from '@deepviewer/shared';
import { AgentProviderConfigSchema } from '@deepviewer/shared';
import { getDb } from '../client.js';
import { agentProviders } from '../schema.js';
import { encryptSecret, decryptSecret } from '../crypto.js';
import { notFoundError } from '../../errors.js';
import { clearDefaultProvider, getSettings, updateSettings } from './settings.repo.js';

interface ProviderRow {
  id: string;
  name: string;
  kind: string;
  protocol: string;
  baseUrl: string;
  model: string;
  apiKeyEnc: string | null;
  temperature: number;
  maxToolSteps: number;
  maxTokens: number;
  reasoningEffort: string | null;
  extraHeadersJson: string;
  cliConfigJson: string | null;
  createdAt: string;
  updatedAt: string;
}

function toConfig(row: ProviderRow): AgentProviderConfig {
  let extraHeaders: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(row.extraHeadersJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      extraHeaders = parsed as Record<string, string>;
    }
  } catch {
    // 保持空对象
  }
  let cliConfig: unknown = null;
  if (row.cliConfigJson) {
    try {
      cliConfig = JSON.parse(row.cliConfigJson);
    } catch {
      cliConfig = null;
    }
  }
  return AgentProviderConfigSchema.parse({
    id: row.id,
    name: row.name,
    kind: row.kind,
    protocol: row.protocol,
    baseUrl: row.baseUrl,
    model: row.model,
    hasApiKey: Boolean(row.apiKeyEnc),
    temperature: row.temperature,
    maxToolSteps: row.maxToolSteps,
    maxTokens: row.maxTokens,
    reasoningEffort: row.reasoningEffort ?? null,
    extraHeaders,
    cliConfig,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function listProviders(): AgentProviderConfig[] {
  const rows = getDb()
    .select()
    .from(agentProviders)
    .orderBy(desc(agentProviders.createdAt))
    .all() as ProviderRow[];
  return rows.map(toConfig);
}

export function getProviderConfig(id: string): AgentProviderConfig | null {
  const row = getDb().select().from(agentProviders).where(eq(agentProviders.id, id)).get() as
    | ProviderRow
    | undefined;
  return row ? toConfig(row) : null;
}

/** 供 Agent 引擎使用：配置 + 解密后的明文 apiKey */
export function resolveProviderWithKey(id: string): {
  config: AgentProviderConfig;
  apiKey: string;
} | null {
  const row = getDb().select().from(agentProviders).where(eq(agentProviders.id, id)).get() as
    | ProviderRow
    | undefined;
  if (!row) return null;
  return {
    config: toConfig(row),
    apiKey: row.apiKeyEnc ? decryptSecret(row.apiKeyEnc) : '',
  };
}

export function createProvider(input: UpsertProviderInput & { apiKey?: string }): AgentProviderConfig {
  const now = new Date().toISOString();
  const id = nanoid();
  getDb()
    .insert(agentProviders)
    .values({
      id,
      name: input.name,
      kind: input.kind ?? 'builtin_llm',
      protocol: input.protocol ?? 'openai',
      baseUrl: input.baseUrl ?? '',
      model: input.model ?? '',
      apiKeyEnc: input.apiKey ? encryptSecret(input.apiKey) : null,
      temperature: input.temperature ?? 0.2,
      maxToolSteps: input.maxToolSteps ?? 25,
      maxTokens: input.maxTokens ?? 65536,
      reasoningEffort: input.reasoningEffort ?? null,
      extraHeadersJson: JSON.stringify(input.extraHeaders ?? {}),
      cliConfigJson: input.cliConfig ? JSON.stringify(input.cliConfig) : null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const config = getProviderConfig(id);
  if (!config) throw new Error('Failed to create provider');
  // 若当前未设置默认导读/检视模型，自动将新建的 Provider 设为默认，避免配完模型仍提示未配置
  const settings = getSettings();
  const patch: { defaultExplainProviderId?: string; defaultReviewProviderId?: string } = {};
  if (!settings.defaultExplainProviderId) patch.defaultExplainProviderId = id;
  if (!settings.defaultReviewProviderId) patch.defaultReviewProviderId = id;
  if (Object.keys(patch).length > 0) updateSettings(patch);
  return config;
}

export function updateProvider(
  id: string,
  patch: Partial<UpsertProviderInput> & { apiKey?: string },
): AgentProviderConfig {
  const existing = getDb().select().from(agentProviders).where(eq(agentProviders.id, id)).get() as
    | ProviderRow
    | undefined;
  if (!existing) throw notFoundError('Provider not found');

  const apiKeyEnc =
    patch.apiKey !== undefined && patch.apiKey !== '' ? encryptSecret(patch.apiKey) : existing.apiKeyEnc;

  getDb()
    .update(agentProviders)
    .set({
      name: patch.name ?? existing.name,
      kind: patch.kind ?? existing.kind,
      protocol: patch.protocol ?? existing.protocol,
      baseUrl: patch.baseUrl ?? existing.baseUrl,
      model: patch.model ?? existing.model,
      apiKeyEnc,
      temperature: patch.temperature ?? existing.temperature,
      maxToolSteps: patch.maxToolSteps ?? existing.maxToolSteps,
      maxTokens: patch.maxTokens ?? existing.maxTokens,
      reasoningEffort: patch.reasoningEffort !== undefined ? patch.reasoningEffort : existing.reasoningEffort,
      extraHeadersJson: patch.extraHeaders ? JSON.stringify(patch.extraHeaders) : existing.extraHeadersJson,
      cliConfigJson:
        patch.cliConfig !== undefined
          ? patch.cliConfig
            ? JSON.stringify(patch.cliConfig)
            : null
          : existing.cliConfigJson,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(agentProviders.id, id))
    .run();
  const config = getProviderConfig(id);
  if (!config) throw new Error('Failed to update provider');
  return config;
}

export function deleteProvider(id: string): void {
  getDb().delete(agentProviders).where(eq(agentProviders.id, id)).run();
  // 若为默认导读/检视模型，同步置 null
  clearDefaultProvider(id);
}
