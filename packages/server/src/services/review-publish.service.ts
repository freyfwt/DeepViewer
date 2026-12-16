import type { z } from 'zod';
import type { PublishReviewInputSchema } from '@deepviewer/shared';
import type { WatchedRepo } from '@deepviewer/shared';
import path from 'node:path';
import { getRepo } from '../db/repositories/repos.repo.js';
import { requirePrByNumber } from '../db/repositories/prs.repo.js';
import { getCommentById, markPublished, markDraftPublished } from '../db/repositories/comments.repo.js';
import { githubProvider } from '../host/provider-instance.js';
import { validateAndClampAnchor } from '../git/line-validator.js';
import { parseGitDiff } from '../git/diff-parser.js';
import { getSettings } from '../db/repositories/settings.repo.js';
import { AppError, notFoundError, validationError } from '../errors.js';
import { runCommand } from '../git/exec.js';
import { requireCacheDir, getBareRepoDir } from '../git/cache-manager.js';

type PublishInput = z.infer<typeof PublishReviewInputSchema>;

export interface PublishResult {
  reviewId: string;
  htmlUrl: string;
  publishedCount: number;
}

/**
 * 发布 Review 到 GitHub：
 * - 校验所选意见均未过期、未发布；
 * - 每条行内评论发布前必须再次经过 validateAndClampAnchor；
 * - 成功后回写 published_review_id 与 review_drafts.published_at。
 */
export async function publishPrReview(
  repoId: string,
  prNumber: number,
  input: PublishInput,
): Promise<PublishResult> {
  const repo = getRepo(repoId);
  if (!repo) throw notFoundError('Repository not found');
  const prRow = requirePrByNumber(repoId, prNumber);

  const settings = getSettings();
  if (!prRow.worktreeHeadSha) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Local worktree is not ready yet; please sync the PR first');
  }

  const comments = [];
  for (const id of input.commentIds) {
    const comment = getCommentById(id);
    if (!comment) throw notFoundError(`Review comment ${id} not found`);
    if (comment.prId !== prRow.id) throw validationError('Review comment does not belong to this PR');
    if (comment.isOutdated) {
      throw validationError(`Comment "${comment.title}" is outdated (line anchor is invalid in the latest diff) and cannot be published`);
    }
    if (comment.publishedReviewId) {
      throw validationError(`Comment "${comment.title}" has already been published and cannot be published again`);
    }
    comments.push(comment);
  }

  // REQUEST_CHANGES pre-check: at least summaryBody or one inline comment is required
  if (input.event === 'REQUEST_CHANGES' && !(input.summaryBody ?? '').trim() && comments.length === 0) {
    throw validationError('Request Changes requires a summary body or at least one inline comment');
  }

  // 行号最终纠偏：重新解析当前 Diff
  const mergeBaseSha = await computeMergeBase2(repo, prRow.baseSha, prRow.headSha);
  const diffFiles = await parseGitDiff(
    bareDirFor(repo, settings.cacheDir),
    mergeBaseSha,
    prRow.headSha,
    {
      ignorePatterns: settings.ignorePatterns,
      nonBusinessPatterns: settings.nonBusinessPatterns,
    },
  );

  const ghComments = [];
  for (const comment of comments) {
    const anchor = validateAndClampAnchor(diffFiles, {
      filePath: comment.filePath,
      side: comment.side,
      startLine: comment.startLine,
      endLine: comment.endLine,
    });
    if (anchor.anchorType === 'line' && anchor.endLine !== null) {
      ghComments.push({
        path: comment.filePath,
        body: formatCommentBody(comment.title, comment.body),
        side: anchor.side,
        line: anchor.endLine,
        ...(anchor.startLine !== null && anchor.startLine < anchor.endLine
          ? { startLine: anchor.startLine, startSide: anchor.side }
          : {}),
        subjectType: 'line' as const,
      });
    } else {
      // 文件级（含降级）评论
      ghComments.push({
        path: comment.filePath,
        body: formatCommentBody(comment.title, comment.body),
        side: 'RIGHT' as const,
        subjectType: 'file' as const,
      });
    }
  }

  const result = await githubProvider.publishReview({
    owner: repo.owner,
    repo: repo.repo,
    prNumber,
    commitId: prRow.headSha,
    event: input.event,
    body: input.summaryBody,
    comments: ghComments,
  });

  const publishedIds = comments.map((c) => c.id);
  markPublished(publishedIds, result.reviewId);
  markDraftPublished(prRow.id, prRow.headSha, input.event, result.reviewId);

  return {
    reviewId: result.reviewId,
    htmlUrl: result.htmlUrl,
    publishedCount: publishedIds.length,
  };
}

function formatCommentBody(title: string, body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return `**${title}**`;
  if (trimmed.startsWith('#') || trimmed.startsWith('**')) return trimmed;
  return `**${title}**\n\n${trimmed}`;
}

async function computeMergeBase2(
  repo: WatchedRepo,
  baseSha: string,
  headSha: string,
): Promise<string> {
  const bare = bareDirFor(repo, getSettings().cacheDir);
  try {
    const res = await runCommand('git', ['-C', bare, 'merge-base', baseSha, headSha], {
      timeoutMs: 30_000,
    });
    return res.stdout.trim() || baseSha;
  } catch {
    return baseSha;
  }
}

function bareDirFor(repo: WatchedRepo, cacheDir: string | null): string {
  return getBareRepoDir(requireCacheDir(cacheDir), repo.host, repo.owner, repo.repo);
}
