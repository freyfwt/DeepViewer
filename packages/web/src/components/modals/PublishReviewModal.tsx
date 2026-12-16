import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import type { PublishReviewInput, ReviewComment } from '@deepviewer/shared';
import { apiPost } from '../../lib/api.js';
import { cn, Modal } from '../ui/base.js';
import { useI18n } from '../../i18n/index.js';

type EventType = PublishReviewInput['event'];

const EVENT_OPTIONS: Array<{ value: EventType; label: string; descEn: string; descZh: string }> = [
  { value: 'COMMENT', label: 'Comment', descEn: 'General comment', descZh: '普通评论' },
  { value: 'APPROVE', label: 'Approve', descEn: 'Approve changes', descZh: '批准' },
  { value: 'REQUEST_CHANGES', label: 'Request Changes', descEn: 'Request fixes', descZh: '要求修改' },
  {
    value: 'PENDING_DRAFT',
    label: 'Pending Draft',
    descEn: 'Save as GitHub draft to confirm later',
    descZh: '存为 GitHub 草稿，稍后网页确认',
  },
];

/**
 * 发布 Review 确认弹窗：
 * 选择 Review 类型、编辑总结、勾选本次发布的意见清单；
 * REQUEST_CHANGES 需要总结或意见至少一项非空。
 */
export function PublishReviewModal({
  repoId,
  prNumber,
  comments,
  draftSummary,
  draftEventType,
  onClose,
  onPublished,
}: {
  repoId: string;
  prNumber: number;
  comments: ReviewComment[];
  draftSummary: string;
  draftEventType?: EventType;
  onClose: () => void;
  onPublished: () => void;
}) {
  const { tr } = useI18n();
  const selectable = useMemo(
    () => comments.filter((c) => c.selectedForPublish && !c.isOutdated && !c.publishedReviewId),
    [comments],
  );
  const [chosenIds, setChosenIds] = useState<Set<string>>(new Set(selectable.map((c) => c.id)));
  const [event, setEvent] = useState<EventType>(draftEventType ?? 'COMMENT');
  const [summaryBody, setSummaryBody] = useState(draftSummary);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);

  const blockedCount = comments.filter((c) => c.selectedForPublish && (c.isOutdated || c.publishedReviewId)).length;

  const publish = useMutation({
    mutationFn: () => {
      const payload: PublishReviewInput = {
        event,
        summaryBody: summaryBody || undefined,
        commentIds: [...chosenIds],
      };
      return apiPost<{ reviewId: string; htmlUrl: string; publishedCount: number }>(
        `/api/prs/${repoId}/${prNumber}/publish-review`,
        payload,
      );
    },
    onSuccess: (result) => {
      setPublishedUrl(result.htmlUrl);
      onPublished();
    },
  });

  const requestChangesBlocked =
    event === 'REQUEST_CHANGES' && !summaryBody.trim() && chosenIds.size === 0;

  return (
    <Modal title={tr('Publish Review Comments to GitHub', '发布检视意见到 GitHub')} onClose={onClose} width="600px">
      {publishedUrl ? (
        <div className="py-4 text-center">
          <p className="mb-3 text-sm text-emerald-400">
            {tr('✓ Review submitted to GitHub', '✓ Review 已提交到 GitHub')}
          </p>
          <a
            href={publishedUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md bg-[#1f2b45] px-4 py-2 text-sm text-[#8db2ff] hover:bg-[#26345a]"
          >
            {tr('Open GitHub Review', '打开 GitHub Review')} <ExternalLink className="h-4 w-4" />
          </a>
          <div className="mt-4">
            <button onClick={onClose} className="text-xs text-slate-500 hover:text-slate-300">
              {tr('Close', '关闭')}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Review 类型 */}
          <div className="mb-4">
            <p className="mb-2 text-xs font-medium text-slate-400">{tr('Review Verdict', 'Review 类型')}</p>
            <div className="grid grid-cols-2 gap-2">
              {EVENT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  onClick={() => setEvent(opt.value)}
                  className={cn(
                    'rounded-md border px-3 py-2 text-left text-[13px]',
                    event === opt.value
                      ? 'border-[#3b62d9] bg-[#1a2338] text-white'
                      : 'border-[#2a3247] text-slate-400 hover:border-[#3d4a6b]',
                  )}
                >
                  <span className="font-medium">{opt.label}</span>
                  <span className="ml-1.5 text-[11px] opacity-70">{tr(opt.descEn, opt.descZh)}</span>
                </button>
              ))}
            </div>
          </div>

          {/* 总结预览/编辑 */}
          <div className="mb-4">
            <p className="mb-2 text-xs font-medium text-slate-400">
              {tr(
                'Review Summary (optional · GitHub allows publishing inline comments without a summary)',
                '顶层总结（可选 · GitHub 允许不填总结直接发布行内评论）',
              )}
            </p>
            <textarea
              value={summaryBody}
              onChange={(e) => setSummaryBody(e.target.value)}
              rows={4}
              placeholder={tr('Leave blank to publish inline comments only…', '留空则仅发布行内评论…')}
              className="mono w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
            />
          </div>

          {/* 勾选意见清单 */}
          <div className="mb-4">
            <p className="mb-2 text-xs font-medium text-slate-400">
              {tr('Comments to Publish ({n})', '本次将发布的意见（{n} 条）', { n: chosenIds.size })}
              {blockedCount > 0 && (
                <span className="ml-1 text-amber-400">
                  {tr(
                    ' · {n} selected outdated/published comment(s) will be skipped',
                    '另有 {n} 条已勾选但过期/已发布的意见将被跳过',
                    { n: blockedCount },
                  )}
                </span>
              )}
            </p>
            <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-[#2a3247] bg-[#0f1420] p-2">
              {selectable.map((c) => (
                <label
                  key={c.id}
                  className="flex items-center gap-2 rounded px-2 py-1.5 text-[13px] hover:bg-[#141a28]"
                >
                  <input
                    type="checkbox"
                    checked={chosenIds.has(c.id)}
                    onChange={(e) => {
                      const next = new Set(chosenIds);
                      if (e.target.checked) next.add(c.id);
                      else next.delete(c.id);
                      setChosenIds(next);
                    }}
                    className="accent-[#3b62d9]"
                  />
                  <span className="mono shrink-0 text-[11px] text-slate-500">
                    {c.filePath}
                    {c.anchorType === 'line' ? `:${c.startLine}` : ''}
                  </span>
                  <span className="truncate text-slate-300">{c.title}</span>
                </label>
              ))}
              {selectable.length === 0 && (
                <p className="py-4 text-center text-xs text-slate-600">
                  {tr('No publishable selected comments', '没有可选的已勾选意见')}
                </p>
              )}
            </div>
          </div>

          {requestChangesBlocked && (
            <p className="mb-3 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {tr(
                'Request Changes requires either a summary or at least one selected comment.',
                'Request Changes 必须填写总结或至少勾选一条意见',
              )}
            </p>
          )}
          {publish.isError && (
            <p className="mb-3 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {(publish.error as Error).message}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <button onClick={onClose} className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-slate-200">
              {tr('Cancel', '取消')}
            </button>
            <button
              onClick={() => publish.mutate()}
              disabled={publish.isPending || requestChangesBlocked}
              className="flex items-center gap-1.5 rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
            >
              {publish.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {tr('Publish to GitHub', '确认发布到 GitHub')}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
