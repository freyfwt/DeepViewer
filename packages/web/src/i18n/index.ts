import { useCallback } from 'react';
import type { CommentSeverity, UiLang } from '@deepviewer/shared';
import { useWorkbenchStore } from '../stores/workbench.store';

export type { UiLang };

export type InterpolateParams = Record<string, string | number>;

function interpolate(template: string, params?: InterpolateParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{${key}}`,
  );
}

/** Non-hook helper for stores, utilities, and callbacks outside React render */
export function getUiLang(): UiLang {
  return useWorkbenchStore.getState().uiLang;
}

/** Pick localized text with optional `{param}` interpolation (English is primary/default) */
export function tLang(lang: UiLang, en: string, zh: string, params?: InterpolateParams): string {
  return interpolate(lang === 'zh' ? zh : en, params);
}

/** Translate using the current store language outside React components */
export function trGlobal(en: string, zh: string, params?: InterpolateParams): string {
  return tLang(getUiLang(), en, zh, params);
}

export function severityLabel(severity: CommentSeverity, lang: UiLang = getUiLang()): string {
  if (lang === 'zh') {
    const map: Record<CommentSeverity, string> = {
      blocker: '阻塞',
      bug: '缺陷',
      suggestion: '建议',
      nitpick: '微调',
      question: '疑问',
    };
    return map[severity] ?? severity;
  }
  const map: Record<CommentSeverity, string> = {
    blocker: 'Blocker',
    bug: 'Bug',
    suggestion: 'Suggestion',
    nitpick: 'Nitpick',
    question: 'Question',
  };
  return map[severity] ?? severity;
}

export function formatDateTime(iso: string | null | undefined, lang: UiLang = getUiLang()): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  } catch {
    return iso;
  }
}

export function useI18n() {
  const lang = useWorkbenchStore((s) => s.uiLang);
  const setLang = useWorkbenchStore((s) => s.setUiLang);

  const tr = useCallback(
    (en: string, zh: string, params?: InterpolateParams) => tLang(lang, en, zh, params),
    [lang],
  );

  return { lang, setLang, tr, isZh: lang === 'zh', isEn: lang === 'en' };
}
