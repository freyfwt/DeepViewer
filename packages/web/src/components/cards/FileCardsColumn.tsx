import type { ReactNode } from 'react';
import type { ExplanationBlock, FileExplanation, ReviewComment } from '@deepviewer/shared';
import { ExplanationCard } from './ExplanationCard.js';
import { ReviewCommentCard } from './ReviewCommentCard.js';
import { useWorkbenchStore } from '../../stores/workbench.store.js';

export interface FileCardsColumnProps {
  filePath: string;
  explanations: FileExplanation[];
  comments: ReviewComment[];
  onUpdateComment: (comment: ReviewComment) => void;
  onDeleteComment: (commentId: string) => void;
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
  comments,
  onUpdateComment,
  onDeleteComment,
}: FileCardsColumnProps) {
  const viewFilter = useWorkbenchStore((s) => s.viewFilter);
  const severityFilter = useWorkbenchStore((s) => s.severityFilter);
  const activeAnchor = useWorkbenchStore((s) => s.activeAnchor);
  const setActiveAnchor = useWorkbenchStore((s) => s.setActiveAnchor);
  const setActiveDiscussionCommentId = useWorkbenchStore((s) => s.setActiveDiscussionCommentId);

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

  return (
    <div className="flex flex-col gap-2.5">
      {entries.map((entry) => entry.render())}
      {entries.length === 0 && (
        <div className="rounded-lg border border-dashed border-[#2a3247] px-4 py-6 text-center text-xs text-slate-600">
          暂无导读 / 检视卡片
        </div>
      )}
    </div>
  );
}
