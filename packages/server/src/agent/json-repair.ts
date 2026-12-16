import type { z } from 'zod';
import { AppError } from '../errors.js';

function tryBalancedExtract(text: string): unknown | undefined {
  // 1. 优先尝试 ```json ... ``` 代码块（从最后一个往前找）
  const fenceMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fenceMatches[i]?.[1];
    if (!candidate) continue;
    try {
      return JSON.parse(candidate.trim());
    } catch {
      // 尝试下一个代码块
    }
  }

  // 2. 尝试整段直接 JSON.parse
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // 退回平衡扫描
    }
  }

  // 3. 平衡扫描所有候选 { ... } 或 [ ... ]（若正文中先出现非 JSON 的 {foo}，继续向后找真正的 JSON）
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const start = text.indexOf(open, searchFrom);
      if (start === -1) break;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let matchedEnd = -1;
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
            matchedEnd = i;
            break;
          }
        }
      }
      if (matchedEnd !== -1) {
        const candidate = text.slice(start, matchedEnd + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          // 当前括号块不是合法 JSON，继续从下一个位置向后扫描
        }
      }
      searchFrom = start + 1;
    }
  }
  return undefined;
}

/**
 * 从模型输出中提取 JSON：
 * 先剥离推理模型的 <think>...</think> 思考块再提取；若外部无内容再回退扫描原文。
 */
export function extractJson(text: string): unknown | undefined {
  const withoutThink = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (withoutThink && withoutThink !== text.trim()) {
    const fromClean = tryBalancedExtract(withoutThink);
    if (fromClean !== undefined) return fromClean;
  }
  return tryBalancedExtract(text);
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
      return {
        errorDetail: 'No valid JSON found in output (missing ```json fence or balanced { } / [ ] structure)',
      };
    }
    parsed = extracted;
  } catch (err) {
    return { errorDetail: `JSON parse failed: ${(err as Error).message}` };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 8)
      .map((iss) => `${iss.path.join('.') || '(root)'}: ${iss.message}`)
      .join('; ');
    return { errorDetail: `Schema validation failed: ${issues}` };
  }
  return { data: result.data };
}

export function llmFormatError(detail: string): AppError {
  return new AppError(
    502,
    'LLM_API_ERROR',
    `Model output repeatedly failed format validation (retried once): ${detail}`,
  );
}
