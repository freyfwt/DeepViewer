import { z } from 'zod';
import { AppError } from '../errors.js';
import type { AgentProvider } from './types.js';
import type { AgentProviderKind } from '@deepviewer/shared';
import { builtinLlmAgentProvider } from './builtin.provider.js';
import { cliAgentProvider } from './cli.provider.js';

/** 按 providerConfig.kind 分发；http_agent 为 v0.2 预留占位 */
export function getAgentProvider(kind: AgentProviderKind): AgentProvider {
  switch (kind) {
    case 'builtin_llm':
      return builtinLlmAgentProvider;
    case 'cli_agent':
      return cliAgentProvider;
    case 'http_agent':
      throw new AppError(
        400,
        'NOT_IMPLEMENTED',
        `Agent type "${kind}" will be supported in v0.2. Please use builtin_llm or cli_agent for now.`,
      );
    default: {
      const exhaustive: never = kind;
      void exhaustive;
      throw new AppError(400, 'VALIDATION_ERROR', 'Unknown agent provider type');
    }
  }
}

export const PrSummaryOutputSchema = z.object({
  motivation: z.string(),
  keyChanges: z.array(z.string()),
  impact: z.string(),
  readingOrder: z.array(
    z.object({
      filePath: z.string(),
      category: z.enum(['core', 'adapter', 'config', 'test', 'docs']),
      reason: z.string(),
    }),
  ),
});
export type PrSummaryOutput = z.infer<typeof PrSummaryOutputSchema>;

export const FileExplainOutputSchema = z.object({
  granularityMode: z.enum(['file', 'chunk']),
  blocks: z.array(
    z.object({
      granularity: z.enum(['file', 'chunk']),
      side: z.enum(['RIGHT', 'LEFT']).default('RIGHT'),
      startLine: z.number().int().nullable().default(null),
      endLine: z.number().int().nullable().default(null),
      title: z.string(),
      content: z.string(),
      meaning: z.string(),
    }),
  ),
});
export type FileExplainOutput = z.infer<typeof FileExplainOutputSchema>;

export const BatchFileExplainOutputSchema = z.object({
  files: z.array(
    z.object({
      filePath: z.string(),
      title: z.string(),
      content: z.string(),
      meaning: z.string(),
    }),
  ),
});
export type BatchFileExplainOutput = z.infer<typeof BatchFileExplainOutputSchema>;

export const PrReviewOutputSchema = z.object({
  comments: z.array(
    z.object({
      filePath: z.string(),
      side: z.enum(['RIGHT', 'LEFT']).default('RIGHT'),
      startLine: z.number().int().nullable(),
      endLine: z.number().int().nullable(),
      severity: z.enum(['blocker', 'bug', 'suggestion', 'nitpick', 'question']),
      title: z.string(),
      body: z.string(),
    }),
  ),
});
export type PrReviewOutput = z.infer<typeof PrReviewOutputSchema>;

export const ReviewTriageOutputSchema = z.object({
  prIntent: z.string().default(''),
  crossCuttingRisks: z.array(z.string()).default([]),
  files: z.array(
    z.object({
      filePath: z.string(),
      tier: z.enum(['deep', 'fast', 'skip']),
      groupId: z.string().default('default'),
      reason: z.string().default(''),
    }),
  ),
});
export type ReviewTriageOutput = z.infer<typeof ReviewTriageOutputSchema>;
