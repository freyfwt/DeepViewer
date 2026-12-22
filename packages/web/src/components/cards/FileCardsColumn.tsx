import type { ReactNode } from 'react';
import { CheckCircle2, MessageSquare, RotateCcw, SearchCode, SkipForward } from 'lucide-react';
import type { ExplanationBlock, FileExplanation, FileReview, ReviewComment } from '@deepviewer/shared';
import { ExplanationCard } from './ExplanationCard.js';
import { ReviewCommentCard } from './ReviewCommentCard.js';
import {
  LiveFileReviewTraceCard,
  CompletedReviewTraceDisclosure,
} from './ReviewTracePanel.js';
import { cancelTask } from '../../lib/api.js';
import { useWorkbenchStore } from '../../stores/workbench.store.js';
import { formatDateTime, useI18n } from '../../i18n/index.js';

export interface FileCardsColumnProps {
  filePath: string;
  explanations: FileExplanation[];
  fileReview?: FileReview;
  comments: ReviewComment[];
  onUpdateComment: (comment: ReviewComment) => void;
  onDeleteComment: (commentId: string) => void;
  onReviewFile?: () => void;
}

/**
 * 右侧堆叠区排序规则：
 * 1. 顶置文件级导读卡片与文件级检视意见；
 * 2. 其余按锚定起始行号升序混排（同一行时导读在上，检视紧跟）；
 * 3. 按 viewFilter / severityFilter 实时过滤。
 */
export function FileCardsColumn({
  filePath,
  explanations,
  fileReview,
  comments,
  onUpdateComment,
  onDeleteComment,
  onReviewFile,
}: FileCardsColumnProps) {
  const { lang, tr } = useI18n();
  const viewFilter = useWorkbenchStore((s) => s.viewFilter);
  const severityFilter = useWorkbenchStore((s) => s.severityFilter);
  const activeAnchor = useWorkbenchStore((s) => s.activeAnchor);
  const setActiveAnchor = useWorkbenchStore((s) => s.setActiveAnchor);
  const setActiveDiscussionCommentId = useWorkbenchStore((s) => s.setActiveDiscussionCommentId);
  const setActiveContextDiscussion = useWorkbenchStore((s) => s.setActiveContextDiscussion);
  const runningReview = useWorkbenchStore((s) => s.runningTasks['review']);

  const fileExplanations: ExplanationBlock[] = explanations.flatMap((e) =>
    e.status === 'completed' ? e.blocks.filter((b) => b.granularity === 'file') : [],
  );
  const chunkExplanations: ExplanationBlock[] = explanations.flatMap((e) =>
    e.status === 'completed' ? e.blocks.filter((b) => b.granularity === 'chunk') : [],
  );
  const fileComments = comments.filter((c) => c.anchorType === 'file');
  const lineComments = comments.filter((c) => c.anchorType === 'line');

  interface Entry {
    key: string;
    sortLine: number;
    kind: 'explanation' | 'comment';
    render: () => ReactNode;
  }

  const showExplanations = viewFilter === 'all' || viewFilter === 'explanations';
  const showComments = viewFilter === 'all' || viewFilter === 'reviews';
  const showSelectedOnly = viewFilter === 'selected';

  const entries: Entry[] = [];

  const activateCard = (
    cardId: string,
    side: 'LEFT' | 'RIGHT',
    startLine: number | null,
    endLine: number | null,
  ) => {
    setActiveAnchor({ filePath, side, startLine, endLine, cardId });
  };

  if (showExplanations) {
    for (const block of fileExplanations) {
      const key = `exp-file-${block.id}`;
      entries.push({
        key,
        sortLine: -1,
        kind: 'explanation',
        render: () => (
          <ExplanationCard
            key={key}
            block={block}
            filePath={filePath}
            active={activeAnchor?.cardId === key}
            onActivate={() => activateCard(key, block.side, block.startLine, block.endLine)}
            onDiscuss={() =>
              setActiveContextDiscussion({
                targetType: 'explanation',
                targetKey: `${filePath}::${block.id}`,
                filePath,
                block,
              })
            }
          />
        ),
      });
    }
    for (const block of chunkExplanations) {
      const key = `exp-${block.id}`;
      entries.push({
        key,
        sortLine: block.startLine ?? 0,
        kind: 'explanation',
        render: () => (
          <ExplanationCard
            key={key}
            block={block}
            filePath={filePath}
            active={activeAnchor?.cardId === key}
            onActivate={() => activateCard(key, block.side, block.startLine, block.endLine)}
            onDiscuss={() =>
              setActiveContextDiscussion({
                targetType: 'explanation',
                targetKey: `${filePath}::${block.id}`,
                filePath,
                block,
              })
            }
          />
        ),
      });
    }
  }

  const allComments = [...fileComments, ...lineComments];
  for (const comment of allComments) {
    if (showSelectedOnly && !comment.selectedForPublish) continue;
    if (!showComments && !showSelectedOnly) continue;
    if (severityFilter !== 'all' && comment.severity !== severityFilter) continue;
    const key = `cmt-${comment.id}`;
    entries.push({
      key,
      sortLine: comment.anchorType === 'file' ? -1 : comment.startLine ?? 0,
      kind: 'comment',
      render: () => (
        <ReviewCommentCard
          key={key}
          comment={comment}
          active={activeAnchor?.cardId === key}
          onActivate={() => activateCard(key, comment.side, comment.startLine, comment.endLine)}
          onUpdate={onUpdateComment}
          onDelete={onDeleteComment}
          onDiscuss={(id) => setActiveDiscussionCommentId(id)}
        />
      ),
    });
  }

  // 排序：文件级（-1）置顶，其余按起始行升序；同行时导读在上、检视紧跟
  entries.sort((a, b) => {
    if (a.sortLine !== b.sortLine) return a.sortLine - b.sortLine;
    return a.kind === 'explanation' ? -1 : 1;
  });

  const reviewClean =
    fileReview?.status === 'completed' &&
    comments.length === 0 &&
    viewFilter !== 'explanations' &&
    viewFilter !== 'selected';

  const reviewSkipped =
    fileReview?.status === 'skipped' &&
    comments.length === 0 &&
    viewFilter !== 'explanations' &&
    viewFilter !== 'selected';

  const showReviewTrace =
    (fileReview?.status === 'completed' || fileReview?.status === 'failed') &&
    Boolean(fileReview.trace) &&
    viewFilter !== 'explanations' &&
    viewFilter !== 'selected';

  return (
    <div className="flex flex-col gap-2.5">
      {fileReview?.status === 'running' && (
        <LiveFileReviewTraceCard
          filePath={filePath}
          running={runningReview}
          onCancel={runningReview ? () => cancelTask(runningReview) : undefined}
        />
      )}
      {entries.map((entry) => entry.render())}
      {reviewClean && fileReview && (
        <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.05] px-4 py-4 text-xs text-emerald-300/90">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              {tr('AI reviewed this file — no concrete issues found', 'AI 已检视该文件，未发现确凿问题')}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  setActiveContextDiscussion({
                    targetType: 'file_review',
                    targetKey: filePath,
                    filePath,
                    fileReview,
                  })
                }
                className="flex shrink-0 items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-300 hover:bg-emerald-500/20 hover:text-white"
              >
                <MessageSquare className="h-3 w-3" /> {tr('Discuss with AI', '与 AI 讨论')}
              </button>
              {onReviewFile && (
                <button
                  onClick={onReviewFile}
                  className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-emerald-400/80 hover:bg-emerald-500/15 hover:text-emerald-200"
                >
                  <RotateCcw className="h-3 w-3" /> {tr('Re-review', '重检')}
                </button>
              )}
            </div>
          </div>
          <p className="mt-1 text-[11px] text-slate-500">
            {tr('Reviewed at {time}', '检视于 {time}', { time: formatDateTime(fileReview.updatedAt, lang) })}
            {fileReview.tier === 'fast'
              ? tr(' · Fast scan', ' · 极速扫描')
              : fileReview.tier === 'deep'
                ? tr(' · Deep review', ' · 深度检视')
                : ''}
            {fileReview.model ? tr(' · Model {model}', ' · 模型 {model}', { model: fileReview.model }) : ''}
          </p>
          {fileReview.trace && (
            <CompletedReviewTraceDisclosure trace={fileReview.trace} model={fileReview.model} />
          )}
        </div>
      )}
      {reviewSkipped && fileReview && (
        <div className="rounded-lg border border-slate-500/25 bg-slate-500/[0.06] px-4 py-3.5 text-xs text-slate-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium text-slate-300">
              <SkipForward className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              {tr('Skipped during review triage', '分诊阶段已跳过此文件')}
            </span>
            {onReviewFile && (
              <button
                type="button"
                onClick={onReviewFile}
                className="flex shrink-0 items-center gap-1 rounded border border-[#3b62d9]/40 bg-[#3b62d9]/15 px-2 py-0.5 text-[11px] text-[#93c5fd] hover:bg-[#3b62d9]/25 hover:text-white"
              >
                <SearchCode className="h-3 w-3" /> {tr('Deep review this file', '深度检视此文件')}
              </button>
            )}
          </div>
          {fileReview.triageReason && (
            <p className="mt-1.5 text-[11px] text-slate-400">{fileReview.triageReason}</p>
          )}
        </div>
      )}
      {!reviewClean && showReviewTrace && fileReview?.trace && (
        <CompletedReviewTraceDisclosure trace={fileReview.trace} model={fileReview.model} />
      )}
      {entries.length === 0 && !reviewClean && !reviewSkipped && fileReview?.status !== 'running' && (
        <div className="rounded-lg border border-dashed border-[#2a3247] px-4 py-6 text-center text-xs text-slate-600">
          {tr('No explanation or review cards yet', '暂无导读 / 检视卡片')}
        </div>
      )}
    </div>
  );
}
