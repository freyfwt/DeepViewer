import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { CommentSeverity, UiLang } from '@deepviewer/shared';
import { severityLabel } from '../../i18n/index.js';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={`md-body text-[13px] ${className ?? ''}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}

export const SEVERITY_META: Record<string, { label: string; className: string }> = {
  blocker: { label: 'Blocker', className: 'bg-red-500/20 text-red-400' },
  bug: { label: 'Bug', className: 'bg-orange-500/20 text-orange-400' },
  suggestion: { label: 'Suggestion', className: 'bg-[#3b62d9]/25 text-[#8db2ff]' },
  nitpick: { label: 'Nitpick', className: 'bg-slate-500/20 text-slate-400' },
  question: { label: 'Question', className: 'bg-purple-500/20 text-purple-400' },
};

export function getSeverityMeta(severity: string, lang?: UiLang): { label: string; className: string } {
  const base = SEVERITY_META[severity];
  return {
    label: severityLabel(severity as CommentSeverity, lang),
    className: base?.className ?? 'bg-slate-500/20 text-slate-400',
  };
}

export const FILE_STATUS_META: Record<string, { label: string; className: string }> = {
  added: { label: 'A', className: 'text-emerald-500' },
  modified: { label: 'M', className: 'text-amber-500' },
  deleted: { label: 'D', className: 'text-red-500' },
  renamed: { label: 'R', className: 'text-purple-400' },
};

/** shadcn-style modal wrapper */
export function Modal({
  title,
  onClose,
  children,
  width = '560px',
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  width?: string;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div
        className="max-h-[85vh] overflow-y-auto rounded-lg border border-[#2a3247] bg-[#141926] p-5 shadow-xl"
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 text-[15px] font-semibold">{title}</h3>
        {children}
      </div>
    </div>
  );
}
