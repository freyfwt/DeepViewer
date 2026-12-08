import { z } from 'zod';
import type { AppSettings, PromptsConfig, UpdateSettingsInput } from '@deepviewer/shared';
import {
  AppSettingsSchema,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_NON_BUSINESS_PATTERNS,
  DEFAULT_PROMPTS,
} from '@deepviewer/shared';
import { eq } from 'drizzle-orm';
import { getDb } from '../client.js';
import { appSettings } from '../schema.js';
import { encryptSecret, decryptSecret } from '../crypto.js';
import { mergePrompts, partialPrompts } from '../../errors.js';

const PAT_KEY = 'github_pat_enc';

function nowIso(): string {
  return new Date().toISOString();
}

function readAllRaw(): Record<string, unknown> {
  const rows = getDb().select().from(appSettings).all();
  const stored: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      stored[row.key] = JSON.parse(row.valueJson);
    } catch {
      // 忽略损坏的 JSON 值
    }
  }
  return stored;
}

function writeValue(key: string, value: unknown): void {
  getDb()
    .insert(appSettings)
    .values({
      key,
      valueJson: JSON.stringify(value),
      updatedAt: nowIso(),
    })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { valueJson: JSON.stringify(value), updatedAt: nowIso() },
    })
    .run();
}

function deleteValue(key: string): void {
  getDb().delete(appSettings).where(eq(appSettings.key, key)).run();
}

/** 读取完整设置（合并默认值；hasGithubPat 派生自是否存在加密 PAT） */
export function getSettings(): AppSettings {
  const stored = readAllRaw();
  const hasPat = Boolean(stored[PAT_KEY]);
  delete stored[PAT_KEY];
  const rawMerged: z.input<typeof AppSettingsSchema> = {
    cacheDir: null,
    ignorePatterns: DEFAULT_IGNORE_PATTERNS,
    nonBusinessPatterns: DEFAULT_NON_BUSINESS_PATTERNS,
    prompts: { ...DEFAULT_PROMPTS },
    ...stored,
  };
  rawMerged['prompts'] = mergePrompts(stored['prompts'] as Partial<PromptsConfig> | undefined);
  const merged = AppSettingsSchema.parse(rawMerged);
  return { ...merged, hasGithubPat: hasPat };
}

function setPartial(patch: Partial<AppSettings> & { prompts?: Partial<PromptsConfig> }): void {
  const current = getSettings();
  const next: AppSettings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === 'prompts') continue;
    (next as unknown as Record<string, unknown>)[key] = value;
  }
  if (patch.prompts) {
    next.prompts = partialPrompts(current.prompts, patch.prompts);
  }
  for (const key of [
    'cacheDir',
    'cacheRetentionDays',
    'githubAuthMode',
    'defaultSummaryLang',
    'defaultExplainProviderId',
    'defaultReviewProviderId',
    'ignorePatterns',
    'nonBusinessPatterns',
    'prompts',
  ] as const) {
    writeValue(key, next[key]);
  }
}

/** 更新设置；githubPat 仅写入时传入，空字符串表示清除 */
export function updateSettings(patch: UpdateSettingsInput & { githubPat?: string }): AppSettings {
  const { githubPat, ...rest } = patch;
  setPartial(rest as Partial<AppSettings> & { prompts?: Partial<PromptsConfig> });
  if (githubPat !== undefined) {
    if (githubPat === '') {
      deleteValue(PAT_KEY);
    } else {
      writeValue(PAT_KEY, encryptSecret(githubPat));
    }
  }
  return getSettings();
}

/** 读取解密后的明文 PAT（仅服务端内部使用，绝不回传前端） */
export function getGithubPat(): string | null {
  const stored = readAllRaw();
  const enc = stored[PAT_KEY];
  if (typeof enc !== 'string' || !enc) return null;
  try {
    return decryptSecret(enc);
  } catch {
    return null;
  }
}

/** 一键恢复默认提示词；keys 不传时恢复全部 */
export function resetPrompts(keys?: string[]): AppSettings {
  const current = getSettings();
  const defaults: PromptsConfig = { ...DEFAULT_PROMPTS };
  const next: PromptsConfig = { ...current.prompts };
  const targets = keys && keys.length > 0 ? keys : Object.keys(defaults);
  for (const key of targets) {
    if (key in defaults) {
      (next as unknown as Record<string, string>)[key] =
        defaults[key as keyof PromptsConfig];
    }
  }
  writeValue('prompts', next);
  return getSettings();
}

/** 删除 Provider 后，若其被设为默认导读/检视模型则置 null */
export function clearDefaultProvider(providerId: string): void {
  const current = getSettings();
  let changed = false;
  if (current.defaultExplainProviderId === providerId) {
    writeValue('defaultExplainProviderId', null);
    changed = true;
  }
  if (current.defaultReviewProviderId === providerId) {
    writeValue('defaultReviewProviderId', null);
    changed = true;
  }
  void changed;
}
