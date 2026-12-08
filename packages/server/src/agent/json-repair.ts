import type { z } from 'zod';
import { AppError } from '../errors.js';

/**
 * 从模型输出中提取 JSON：
 * 1. 优先提取最后一个 ```json ... ``` 代码块；
 * 2. 否则寻找最外层 { ... } 或 [ ... ] 子串并 JSON.parse。
 */
export function extractJson(text: string): unknown | undefined {
  // 1. 代码块优先（取最后一个）
  const fenceMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fenceMatches[i]?.[1];
    if (!candidate) continue;
    try {
      return JSON.parse(candidate.trim());
    } catch {
      // 尝试下一个
    }
  }

  // 2. 平衡扫描最外层 { ... } 或 [ ... ]
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    const start = text.indexOf(open);
    if (start === -1) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            return JSON.parse(candidate);
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

export interface ParseWithRepairResult<T> {
  data?: T;
  errorDetail?: string;
}

/**
 * 解析并用 Zod Schema 校验；失败时返回可读的错误详情（用于驱动 1 次自动修复重试）。
 */
export function parseWithSchema<T>(
  text: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): ParseWithRepairResult<T> {
  let parsed: unknown;
  try {
    const extracted = extractJson(text);
    if (extracted === undefined) {
      return { errorDetail: '未能在输出中找到合法 JSON（缺少 ```json 代码块或平衡的 { } / [ ] 结构）' };
    }
    parsed = extracted;
  } catch (err) {
    return { errorDetail: `JSON 解析失败：${(err as Error).message}` };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 8)
      .map((iss) => `${iss.path.join('.') || '(root)'}: ${iss.message}`)
      .join('; ');
    return { errorDetail: `Zod 校验失败：${issues}` };
  }
  return { data: result.data };
}

export function llmFormatError(detail: string): AppError {
  return new AppError(
    502,
    'LLM_API_ERROR',
    `模型输出持续未通过格式校验（已重试 1 次）：${detail}`,
  );
}
