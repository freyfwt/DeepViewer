import { z } from 'zod';
import { DiffSideSchema } from './diff.js';

export const CommentSeveritySchema = z.enum([
  'blocker',
  'bug',
  'suggestion',
  'nitpick',
  'question',
]);
export type CommentSeverity = z.infer<typeof CommentSeveritySchema>;

export const ReviewCommentSchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  filePath: z.string(),
  anchorType: z.enum(['line', 'file']), // 行级评论 或 降级后的文件级评论
  side: DiffSideSchema,
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  severity: CommentSeveritySchema,
  source: z.enum(['ai', 'manual']),
  title: z.string(),
  body: z.string(),
  selectedForPublish: z.boolean(), // 强制默认 false！
  isOutdated: z.boolean(),
  lineAdjustedNote: z.string().nullable(), // 若经行号纠偏器微调，记录说明
  publishedReviewId: z.string().nullable(),
  threadCount: z.number().int().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReviewComment = z.infer<typeof ReviewCommentSchema>;

export const RemotePrCommentSchema = z.object({
  id: z.number().int(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  filePath: z.string().nullable(),
  side: DiffSideSchema.nullable(),
  line: z.number().int().nullable(),
  body: z.string(),
  createdAt: z.string(),
  htmlUrl: z.string().url(),
});
export type RemotePrComment = z.infer<typeof RemotePrCommentSchema>;

export const CommentThreadMsgSchema = z.object({
  id: z.string(),
  commentId: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  suggestedRevision: z.object({ title: z.string(), body: z.string() }).nullable(),
  toolTraces: z.array(z.object({ tool: z.string(), summary: z.string() })),
  createdAt: z.string(),
});
export type CommentThreadMsg = z.infer<typeof CommentThreadMsgSchema>;

export const ContextDiscussionTargetTypeSchema = z.enum(['file_review', 'explanation']);
export type ContextDiscussionTargetType = z.infer<typeof ContextDiscussionTargetTypeSchema>;

/** 在导读 / 无问题检视讨论中，AI 若新发现可落地问题时输出的可选建议意见 */
export const SuggestedCommentSchema = z.object({
  side: DiffSideSchema,
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  severity: CommentSeveritySchema,
  title: z.string().min(1),
  body: z.string(),
});
export type SuggestedComment = z.infer<typeof SuggestedCommentSchema>;

export const ContextThreadMsgSchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  targetType: ContextDiscussionTargetTypeSchema,
  targetKey: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  suggestedComment: SuggestedCommentSchema.nullable(),
  toolTraces: z.array(z.object({ tool: z.string(), summary: z.string() })),
  createdAt: z.string(),
});
export type ContextThreadMsg = z.infer<typeof ContextThreadMsgSchema>;

export const PublishReviewInputSchema = z.object({
  event: z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES', 'PENDING_DRAFT']),
  summaryBody: z.string().optional(), // 允许为空字符串或不传！
  commentIds: z.array(z.string()), // 允许空数组（仅发总评），或仅发选中的行评论
});
export type PublishReviewInput = z.infer<typeof PublishReviewInputSchema>;

export const CreateManualCommentInputSchema = z.object({
  filePath: z.string().min(1),
  side: DiffSideSchema,
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  severity: CommentSeveritySchema,
  title: z.string().min(1),
  body: z.string().default(''),
});
export type CreateManualCommentInput = z.infer<typeof CreateManualCommentInputSchema>;

export const PatchCommentInputSchema = z.object({
  title: z.string().min(1).optional(),
  body: z.string().optional(),
  severity: CommentSeveritySchema.optional(),
  selectedForPublish: z.boolean().optional(),
});
export type PatchCommentInput = z.infer<typeof PatchCommentInputSchema>;
