import { z } from 'zod';

export const GitHostSchema = z.enum(['github']); // v0.1 仅 github
export type GitHost = z.infer<typeof GitHostSchema>;

export const WatchedRepoSchema = z.object({
  id: z.string(),
  host: GitHostSchema,
  owner: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  isPrivate: z.boolean(),
  lastSyncedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type WatchedRepo = z.infer<typeof WatchedRepoSchema>;

export const PrLocalStatusSchema = z.object({
  hasSummary: z.boolean(),
  hasExplanation: z.boolean(),
  hasReview: z.boolean().default(false),
  pendingCommentCount: z.number().int(),
  selectedCommentCount: z.number().int(),
  cachedHeadSha: z.string().nullable(),
  hasNewCommits: z.boolean(), // cachedHeadSha !== null && cachedHeadSha !== headSha
});
export type PrLocalStatus = z.infer<typeof PrLocalStatusSchema>;

export const PrListItemSchema = z.object({
  prNumber: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed', 'merged']),
  isDraft: z.boolean(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  headRef: z.string(),
  baseRef: z.string(),
  headSha: z.string(),
  baseSha: z.string(),
  url: z.string().url(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // 本地状态叠加字段（来自 SQLite）
  localStatus: PrLocalStatusSchema,
});
export type PrListItem = z.infer<typeof PrListItemSchema>;

export const PrDetailMetaSchema = PrListItemSchema.extend({
  id: z.string(), // 本地 DB pr_id
  repoId: z.string(),
  body: z.string(),
  commitsCount: z.number().int(),
  changedFilesCount: z.number().int(),
  additions: z.number().int(),
  deletions: z.number().int(),
  worktreeReady: z.boolean(),
  worktreeHeadSha: z.string().nullable(),
});
export type PrDetailMeta = z.infer<typeof PrDetailMetaSchema>;

export const AnalyzedPrItemSchema = PrListItemSchema.extend({
  id: z.string(),
  repoId: z.string(),
  repoOwner: z.string(),
  repoName: z.string(),
  summaryCount: z.number().int(),
  explanationCount: z.number().int(),
  reviewedFileCount: z.number().int().default(0),
  commentCount: z.number().int(),
  lastAnalyzedAt: z.string(),
});
export type AnalyzedPrItem = z.infer<typeof AnalyzedPrItemSchema>;
