import { useEffect, useState } from 'react';
import { Checkbox } from './Checkbox.js';
import type { ReviewComment } from '@deepviewer/shared';
import { Markdown, SEVERITY_META, cn } from '../ui/base.js';
import { apiPatch } from '../../lib/api.js';
import { severityLabel, useI18n } from '../../i18n/index.js';
import { MessageSquare, Pencil, Trash2, Info, FileWarning } from 'lucide-react';

export interface ReviewCommentCardProps {
  comment: ReviewComment;
  active: boolean;
  onActivate: () => void;
  onUpdate: (comment: ReviewComment) => void;
  onDelete: (id: string) => void;
  onDiscuss: (id: string) => void;
}

export function ReviewCommentCard({
  comment,
  active,
  onActivate,
  onUpdate,
  onDelete,
  onDiscuss,
}: ReviewCommentCardProps) {
  const { lang, tr } = useI18n();
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(comment.title);
  const [editBody, setEditBody] = useState(comment.body);
  const [saving, setSaving] = useState(false);

  // 外部（如 AI 讨论抽屉一键更新）修改意见时，同步刷新卡片内编辑态缓存
  useEffect(() => {
    setEditTitle(comment.title);
    setEditBody(comment.body);
  }, [comment.title, comment.body, comment.updatedAt]);

  const severity = SEVERITY_META[comment.severity];
  const checkboxDisabled = comment.isOutdated || comment.publishedReviewId !== null;

  const save = async () => {
    setSaving(true);
    try {
      const updated = await apiPatch<ReviewComment>(`/api/comments/${comment.id}`, {
        title: editTitle,
        body: editBody,
      });
      onUpdate(updated);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={onActivate}
      className={cn(
        'cursor-pointer rounded-lg border bg-[#141a28] transition-colors',
        active ? 'border-[#f0b429] shadow-[0_0_0_1px_#f0b429]' : 'border-[#2a3247] hover:border-[#3d4a6b]',
        comment.isOutdated && 'opacity-60',
      )}
    >
      {/* 顶部栏 */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[#2a3247] px-3 py-2">
        <label onClick={(e) => e.stopPropagation()}>
          <Checkbox
            checked={comment.selectedForPublish}
            disabled={checkboxDisabled}
            title={
              comment.isOutdated
                ? tr('Outdated comments cannot be published', '已过期意见不可发布')
                : comment.publishedReviewId
                  ? tr('Already published', '已发布意见')
                  : tr('Select to include in publish (unchecked by default)', '勾选纳入本次发布（默认不勾选）')
            }
            onChange={async (checked) => {
              const updated = await apiPatch<ReviewComment>(`/api/comments/${comment.id}`, {
                selectedForPublish: checked,
              });
              onUpdate(updated);
            }}
          />
        </label>
        <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium', severity?.className)}>
          {severityLabel(comment.severity, lang)}
        </span>
        <span className="mono rounded bg-[#1f2b45] px-1.5 py-0.5 text-[11px] text-[#8db2ff]">
          {comment.anchorType === 'file' ? (
            <span className="flex items-center gap-1">
              <FileWarning className="h-3 w-3" /> {tr('File-level', '文件级')}
            </span>
          ) : (
            `${comment.side}:${comment.startLine}-${comment.endLine}`
          )}
        </span>
        {comment.lineAdjustedNote && (
          <span
            title={comment.lineAdjustedNote}
            className="cursor-help text-amber-400"
          >
            <Info className="h-3.5 w-3.5" />
          </span>
        )}
        <span className="rounded bg-slate-500/15 px-1.5 py-0.5 text-[11px] text-slate-400">
          {comment.source === 'ai' ? 'AI' : tr('Manual', '手动')}
        </span>
        {comment.isOutdated && (
          <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[11px] text-red-400">
            {tr('Outdated', '已过期')}
          </span>
        )}
        {comment.publishedReviewId && (
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-400">
            {tr('Published', '已发布')}
          </span>
        )}
      </div>

      {/* 正文区 */}
      <div className="px-3 py-2.5">
        {editing ? (
          <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
            <input
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1.5 text-[13px] text-slate-200"
            />
            <textarea
              value={editBody}
              onChange={(e) => setEditBody(e.target.value)}
              rows={6}
              className="mono w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1.5 text-[12.5px] text-slate-200"
            />
            <div className="flex gap-2">
              <button
                onClick={() => void save()}
                disabled={saving || !editTitle.trim()}
                className="rounded-md bg-[#3b62d9] px-3 py-1 text-xs text-white hover:bg-[#4a72e8] disabled:opacity-50"
              >
                {tr('Save', '保存')}
              </button>
              <button
                onClick={() => setEditing(false)}
                className="rounded-md px-3 py-1 text-xs text-slate-400 hover:text-slate-200"
              >
                {tr('Cancel', '取消')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="mb-1 text-[13px] font-medium text-slate-100">{comment.title}</p>
            <Markdown>{comment.body}</Markdown>
            <p className="mono mt-1.5 text-[11px] text-slate-600">
              {comment.filePath}
              {comment.anchorType === 'line' ? `:${comment.startLine}-${comment.endLine}` : ''}
            </p>
          </>
        )}
      </div>

      {/* 底部操作栏 */}
      <div
        className="flex items-center gap-1 border-t border-[#2a3247] px-2 py-1.5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={() => onDiscuss(comment.id)}
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[#8db2ff] hover:bg-[#1b2334]"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          {tr('Discuss with AI', '与 AI 讨论')}
          {comment.threadCount > 0 ? ` (${comment.threadCount})` : ''}
        </button>
        <button
          onClick={() => {
            setEditTitle(comment.title);
            setEditBody(comment.body);
            setEditing(true);
          }}
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-400 hover:bg-[#1b2334] hover:text-slate-200"
        >
          <Pencil className="h-3.5 w-3.5" /> {tr('Edit', '编辑')}
        </button>
        <button
          onClick={() => onDelete(comment.id)}
          className="ml-auto flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-500 hover:bg-[#1b2334] hover:text-red-400"
        >
          <Trash2 className="h-3.5 w-3.5" /> {tr('Delete', '删除')}
        </button>
      </div>
    </div>
  );
}
