import { z } from 'zod';
import { DiffSideSchema } from './diff.js';
import { SummaryLangSchema } from './settings.js';

export const ReadingOrderItemSchema = z.object({
  filePath: z.string(),
  category: z.enum(['core', 'adapter', 'config', 'test', 'docs']),
  reason: z.string(),
});
export type ReadingOrderItem = z.infer<typeof ReadingOrderItemSchema>;

export const PrSummarySchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  lang: SummaryLangSchema,
  motivation: z.string(), // PR 动机
  keyChanges: z.array(z.string()), // 核心修改点（列表）
  impact: z.string(), // 影响范围与风险提示
  readingOrder: z.array(ReadingOrderItemSchema),
  createdAt: z.string(),
});
export type PrSummary = z.infer<typeof PrSummarySchema>;

export const ExplanationBlockSchema = z.object({
  id: z.string(),
  granularity: z.enum(['file', 'chunk']),
  side: DiffSideSchema, // file 级默认 'RIGHT'
  startLine: z.number().int().nullable(), // file 级为 null
  endLine: z.number().int().nullable(),
  title: z.string(),
  content: z.string(), // Markdown：做了什么
  meaning: z.string(), // Markdown：为什么这么改 / 业务意义
});
export type ExplanationBlock = z.infer<typeof ExplanationBlockSchema>;

export const FileExplanationStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'skipped',
]);
export type FileExplanationStatus = z.infer<typeof FileExplanationStatusSchema>;

export const FileExplanationSchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  filePath: z.string(),
  fileBlobSha: z.string(),
  fileHunkHash: z.string(),
  granularityMode: z.enum(['file', 'chunk']),
  blocks: z.array(ExplanationBlockSchema),
  status: FileExplanationStatusSchema,
  errorMessage: z.string().nullable(),
  updatedAt: z.string(),
});
export type FileExplanation = z.infer<typeof FileExplanationSchema>;

export const ReviewTierSchema = z.enum(['deep', 'fast', 'skip']);
export type ReviewTier = z.infer<typeof ReviewTierSchema>;

export const FileReviewStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'skipped']);
export type FileReviewStatus = z.infer<typeof FileReviewStatusSchema>;

/** 检视完成后落库的查证过程摘要（供卡片内折叠回看） */
export const FileReviewTraceSchema = z.object({
  steps: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  toolCalls: z.array(z.string()),
  thinkingPreview: z.string().optional(),
});
export type FileReviewTrace = z.infer<typeof FileReviewTraceSchema>;

export const FileReviewSchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  filePath: z.string(),
  fileBlobSha: z.string(),
  fileHunkHash: z.string(),
  status: FileReviewStatusSchema,
  commentCount: z.number().int(),
  model: z.string().nullable(),
  errorMessage: z.string().nullable(),
  trace: FileReviewTraceSchema.nullable().optional(),
  tier: ReviewTierSchema.nullable().optional(),
  triageReason: z.string().nullable().optional(),
  updatedAt: z.string(),
});
export type FileReview = z.infer<typeof FileReviewSchema>;
