import type { FileExplanation, FileReview } from './analysis.js';
import type { PrSummary } from './analysis.js';
import type { ReviewComment, CommentThreadMsg, ContextThreadMsg } from './comment.js';

/** 运行中任务轨迹条（用于前端实时时间线与刷新恢复） */
export interface TaskTraceEntry {
  kind: 'step' | 'tool' | 'info';
  label: string;
  tool?: string;
  filePaths?: string[];
  at: number;
}

// 所有 SSE 流统一事件联合类型
export type SseEvent =
  | { type: 'task_started'; taskId: string; kind: string }
  | {
      type: 'progress';
      taskId: string;
      stage: string;
      current: number;
      total: number;
      message: string;
      filePaths?: string[];
    }
  | { type: 'tool_call'; taskId: string; tool: string; summary: string; filePaths?: string[] }
  | {
      type: 'reasoning_delta';
      taskId: string;
      delta: string;
      step?: number;
      filePaths?: string[];
      reset?: boolean;
    }
  | { type: 'text_delta'; taskId: string; delta: string }
  | { type: 'file_explanation'; taskId: string; explanation: FileExplanation }
  | { type: 'file_review'; taskId: string; review: FileReview }
  | { type: 'review_comment'; taskId: string; comment: ReviewComment }
  | { type: 'pr_summary'; taskId: string; summary: PrSummary }
  | { type: 'discussion_message'; taskId: string; message: CommentThreadMsg }
  | { type: 'context_discussion_message'; taskId: string; message: ContextThreadMsg }
  | {
      type: 'review_summary';
      taskId: string;
      summaryBody: string;
      recommendedEvent?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
      replyContent?: string;
      suggestedRevision?: {
        summaryBody: string;
        eventType?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
      } | null;
    }
  | { type: 'done'; taskId: string; stats?: { inputTokens?: number; outputTokens?: number } }
  | { type: 'error'; taskId: string; code: string; message: string };
