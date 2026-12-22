import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  Database,
  Github,
  Bot,
  FileCog,
  Loader2,
  Plus,
  Pencil,
  Trash2,
  RotateCcw,
  CheckCircle2,
  XCircle,
  FolderOpen,
  ShieldAlert,
  Sparkles,
  Languages,
} from 'lucide-react';
import type {
  AiOutputLang,
  AppSettings,
  AgentProviderConfig,
  LlmProtocol,
  ReasoningEffort,
  ReviewMode,
  ThinkingLang,
  UiLang,
  UpsertProviderInput,
  UpdateSettingsInput,
} from '@deepviewer/shared';
import {
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_NON_BUSINESS_PATTERNS,
  DEFAULT_PROMPTS,
  getDefaultPrompts,
} from '@deepviewer/shared';
import { api, ApiError, apiPost, apiPut, apiDelete } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';
import { useI18n } from '../i18n/index.js';

type TabKey = 'github' | 'cache' | 'providers' | 'prompts';
type ToastFn = (type: 'success' | 'error', text: string) => void;

const TABS: Array<{ key: TabKey; en: string; zh: string; icon: typeof Database }> = [
  { key: 'github', en: 'GitHub Auth', zh: 'GitHub 认证', icon: Github },
  { key: 'cache', en: 'General & Cache', zh: '通用与缓存目录', icon: Database },
  { key: 'providers', en: 'AI Models & Agent', zh: 'AI 模型与 Agent', icon: Bot },
  { key: 'prompts', en: 'Prompts & Filters', zh: '提示词与过滤规则', icon: FileCog },
];

export function SettingsPage() {
  const { tr } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = searchParams.get('tab') as TabKey | null;
  const validTab = TABS.some((t) => t.key === initialTab) ? initialTab! : 'github';
  const [tab, setTab] = useState<TabKey>(validTab);
  const [toast, setToast] = useState<{ id: number; type: 'success' | 'error'; text: string } | null>(null);

  const showToast: ToastFn = (type, text) => {
    setToast({ id: Date.now() + Math.random(), type, text });
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (initialTab && TABS.some((t) => t.key === initialTab) && initialTab !== tab) {
      setTab(initialTab);
    }
  }, [initialTab, tab]);

  const selectTab = (next: TabKey) => {
    setTab(next);
    setSearchParams({ tab: next }, { replace: true });
  };
  return (
    <div className="relative h-full overflow-y-auto">
      {toast && (
        <div
          key={toast.id}
          className={`fixed right-6 top-16 z-50 flex max-w-md items-center gap-2 rounded-lg border px-4 py-2.5 text-[13px] shadow-2xl ${
            toast.type === 'success'
              ? 'border-emerald-500/40 bg-[#10251c] text-emerald-300'
              : 'border-red-500/40 bg-[#2a1216] text-red-300'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          ) : (
            <XCircle className="h-4 w-4 shrink-0 text-red-400" />
          )}
          <span className="break-all">{toast.text}</span>
        </div>
      )}
      <div className="mx-auto max-w-3xl px-6 py-6">
        <h1 className="mb-4 text-lg font-semibold">{tr('Settings', '设置')}</h1>
        <div className="mb-5 flex gap-1 border-b border-[#1e2536]">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => selectTab(t.key)}
              className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] ${
                tab === t.key
                  ? 'border-[#3b62d9] text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <t.icon className="h-4 w-4" /> {tr(t.en, t.zh)}
            </button>
          ))}
        </div>
        {tab === 'github' && <GithubTab onToast={showToast} />}
        {tab === 'cache' && <CacheTab onToast={showToast} />}
        {tab === 'providers' && <ProvidersTab onToast={showToast} />}
        {tab === 'prompts' && <PromptsTab onToast={showToast} onEditLanguages={() => selectTab('cache')} />}
      </div>
    </div>
  );
}

function useSettingsMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: UpdateSettingsInput) => apiPut<AppSettings>('/api/settings', patch),
    onSuccess: (settings) => {
      queryClient.setQueryData(qk.settings, settings);
    },
  });
}

// ---------- Tab 1: GitHub Auth ----------

function GithubTab({ onToast }: { onToast: ToastFn }) {
  const { tr } = useI18n();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: qk.settings, queryFn: () => api<AppSettings>('/api/settings') });
  const authQuery = useQuery({
    queryKey: qk.authStatus,
    queryFn: () =>
      api<{
        authenticated: boolean;
        mode: string;
        username?: string;
        ghCliAvailable: boolean;
      }>('/api/github/auth-status'),
  });
  const save = useSettingsMutation();
  const [pat, setPat] = useState('');

  const settings = settingsQuery.data;
  const auth = authQuery.data;

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <h2 className="mb-1 text-sm font-medium">{tr('Connection Status', '连接状态')}</h2>
        <p className="mb-4 text-xs text-slate-500">
          {auth?.authenticated
            ? tr('Authenticated ({mode}) · Signed in as: {username}', '已认证（{mode}）· 登录用户：{username}', {
                mode: auth.mode === 'pat' ? 'PAT' : 'gh CLI',
                username: auth.username ?? tr('Unknown', '未知'),
              })
            : tr('Not authenticated · gh CLI: {status}', '尚未认证 · gh CLI 可用性：{status}', {
                status: auth?.ghCliAvailable ? tr('Detected', '已检测到') : tr('Not installed', '未安装'),
              })}
        </p>
        <div className="flex gap-2">
          <button
            onClick={() =>
              void queryClient
                .refetchQueries({ queryKey: qk.authStatus })
                .then(() => onToast('success', tr('GitHub connection status refreshed', '已刷新 GitHub 连接状态')))
            }
            className="rounded-md border border-[#2a3247] px-3 py-1.5 text-[13px] text-slate-300 hover:border-[#3d4a6b]"
          >
            {tr('Re-check', '重新检测')}
          </button>
          {auth?.ghCliAvailable && (
            <button
              onClick={() => {
                save.mutate(
                  { githubAuthMode: 'gh_cli' },
                  {
                    onSuccess: () => {
                      void queryClient.invalidateQueries({ queryKey: qk.authStatus });
                      onToast(
                        'success',
                        tr('Switched to local gh CLI authentication', '已切换为复用本机 gh CLI 登录态'),
                      );
                    },
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="rounded-md bg-[#1f2b45] px-3 py-1.5 text-[13px] text-[#8db2ff] hover:bg-[#26345a]"
            >
              {tr('Use local gh CLI', '一键复用 gh CLI')}
            </button>
          )}
        </div>
      </div>

      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <h2 className="mb-1 text-sm font-medium">
          {tr('Personal Access Token (Fine-grained PAT)', '个人访问令牌 (Fine-grained PAT)')}
        </h2>
        <p className="mb-3 text-xs text-slate-500">
          {tr(
            'Your token is encrypted and stored only in local SQLite, never uploaded. Saving automatically switches auth mode to PAT.',
            'Token 仅加密存于本机 SQLite，永不上传；保存后自动切换认证模式为 PAT。',
          )}
        </p>
        <input
          type="password"
          value={pat}
          onChange={(e) => setPat(e.target.value)}
          placeholder={
            settings?.hasGithubPat
              ? tr('Saved (leave blank to keep existing token)', '已保存（留空则不覆盖旧值）')
              : tr('github_pat_… or ghp_…', 'github_pat_… 或 ghp_…')
          }
          className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm outline-none focus:border-[#4a6dd6]"
        />
        <div className="mt-3 flex items-center gap-3">
          <button
            onClick={() => {
              save.mutate(
                pat.trim() ? { githubPat: pat.trim(), githubAuthMode: 'pat' } : { githubAuthMode: 'pat' },
                {
                  onSuccess: () => {
                    setPat('');
                    void queryClient.invalidateQueries({ queryKey: qk.authStatus });
                    onToast('success', tr('GitHub PAT authentication saved', 'GitHub PAT 认证配置已保存'));
                  },
                  onError: (err) =>
                    onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                },
              );
            }}
            disabled={save.isPending}
            className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : tr('Save', '保存')}
          </button>
          {settings?.hasGithubPat && (
            <button
              onClick={() => {
                save.mutate(
                  { githubPat: '', githubAuthMode: 'none' },
                  {
                    onSuccess: () => {
                      void queryClient.invalidateQueries({ queryKey: qk.authStatus });
                      onToast('success', tr('Saved PAT cleared', '已清除保存的 PAT'));
                    },
                    onError: (err) =>
                      onToast('error', tr('Clear failed: {message}', '清除失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="text-[13px] text-red-400 hover:text-red-300"
            >
              {tr('Clear saved PAT', '清除已保存的 PAT')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- Tab 2: General & Managed Cache Directory ----------

interface CacheStats {
  cacheDir: string;
  totalBytes: number;
  repoCount: number;
  worktrees: Array<{ path: string; bytes: number; lastAccess: string | null; prNumber: number | null }>;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function CacheTab({ onToast }: { onToast: ToastFn }) {
  const { lang, setLang, tr } = useI18n();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: qk.settings, queryFn: () => api<AppSettings>('/api/settings') });
  const statsQuery = useQuery({
    queryKey: qk.cacheStats,
    queryFn: () => api<CacheStats>('/api/cache/stats'),
    retry: false,
  });
  const save = useSettingsMutation();
  const [dir, setDir] = useState('');
  const [retention, setRetention] = useState<string>('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [dirError, setDirError] = useState<{ message: string; canElevate?: boolean; targetDir?: string } | null>(null);

  useEffect(() => {
    if (settingsQuery.data && !dir) {
      setDir(settingsQuery.data.cacheDir ?? '');
      setRetention(String(settingsQuery.data.cacheRetentionDays));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsQuery.data]);

  const saveCacheDir = (nextPath: string | null) => {
    setStatusMsg(null);
    setDirError(null);
    save.mutate(
      { cacheDir: nextPath },
      {
        onSuccess: (updated) => {
          setDir(updated.cacheDir ?? '');
          const msg = updated.cacheDir
            ? tr('Cache directory saved: {dir}', '缓存目录已保存：{dir}', { dir: updated.cacheDir })
            : tr('Cache directory cleared', '已清空缓存目录');
          setStatusMsg(msg);
          onToast('success', msg);
          void queryClient.invalidateQueries({ queryKey: qk.cacheStats });
        },
        onError: (err) => {
          const apiErr = err instanceof ApiError ? err : null;
          const details = (apiErr?.details ?? {}) as { canElevate?: boolean; dir?: string };
          setDirError({
            message: err.message,
            canElevate: Boolean(details.canElevate),
            targetDir: details.dir ?? (nextPath ?? undefined),
          });
          onToast('error', err.message);
        },
      },
    );
  };

  const pickFolder = useMutation({
    mutationFn: () =>
      apiPost<{ cancelled: boolean; path: string | null }>('/api/system/pick-directory', {
        initialDir: dir.trim() || settingsQuery.data?.cacheDir || null,
      }),
    onSuccess: (res) => {
      if (!res.cancelled && res.path) {
        setDir(res.path);
        saveCacheDir(res.path);
      }
    },
    onError: (err: Error) => {
      setDirError({ message: err.message });
      onToast('error', err.message);
    },
  });

  const authorizeDir = useMutation({
    mutationFn: (targetPath: string) =>
      apiPost<{ settings: AppSettings; created: boolean }>('/api/system/authorize-cache-dir', {
        path: targetPath,
      }),
    onSuccess: ({ settings: updated }) => {
      queryClient.setQueryData(qk.settings, updated);
      setDir(updated.cacheDir ?? '');
      setDirError(null);
      const msg = tr('Authorized, created, and saved: {dir}', '已通过系统授权创建并保存：{dir}', {
        dir: updated.cacheDir ?? '',
      });
      setStatusMsg(msg);
      onToast('success', msg);
      void queryClient.invalidateQueries({ queryKey: qk.cacheStats });
    },
    onError: (err: Error) => {
      setDirError({ message: err.message });
      onToast('error', err.message);
    },
  });

  const prune = useMutation({
    mutationFn: (opts: { olderThanDays?: number; targetWorktreePath?: string }) =>
      apiPost<{ removedCount: number; freedBytes: number }>('/api/cache/prune', opts),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: qk.cacheStats });
      onToast(
        'success',
        tr('Cleaned {count} worktree(s), freed {size}', '已清理 {count} 个 Worktree，释放 {size}', {
          count: res.removedCount,
          size: fmtBytes(res.freedBytes),
        }),
      );
    },
    onError: (err: Error) =>
      onToast('error', tr('Cleanup failed: {message}', '清理失败：{message}', { message: err.message })),
  });

  const settings = settingsQuery.data;
  const stats = statsQuery.data;

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <div className="mb-1 flex items-center gap-2">
          <Languages className="h-4 w-4 text-[#8db2ff]" />
          <h2 className="text-sm font-medium">{tr('General & Language', '通用与语言')}</h2>
        </div>
        <p className="mb-4 text-xs text-slate-500">
          {tr(
            'Configure interface language and AI prompt-composed language policies independently. At runtime, DeepViewer automatically composes your task prompt with strict Thinking, Answer, and Review Comment language directives.',
            '独立配置界面语言与 AI 提示词语言策略。运行时系统会自动将任务提示词与「思考 / 回答 / 检视意见」语言指令动态拼接后发送给模型。',
          )}
        </p>
        <div className="grid grid-cols-2 gap-4">
          <label className="text-xs text-slate-400">
            {tr('Interface Language', '界面语言')}
            <select
              value={settings?.uiLang ?? lang}
              onChange={(e) => {
                const next = e.target.value as UiLang;
                setLang(next);
                save.mutate(
                  { uiLang: next },
                  {
                    onSuccess: (updated) => {
                      queryClient.setQueryData(qk.settings, updated);
                      void queryClient.invalidateQueries({ queryKey: qk.settings });
                      onToast(
                        'success',
                        next === 'zh' ? '界面语言已切换为简体中文' : 'Interface language switched to English',
                      );
                    },
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
            >
              <option value="en">English (Default)</option>
              <option value="zh">简体中文</option>
            </select>
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'App UI, progress traces, and default prompt display',
                '控制应用界面、进度轨迹与未修改默认提示词的展示语言',
              )}
            </span>
          </label>
          <label className="text-xs text-slate-400">
            {tr('AI Thinking Language', 'AI 思考语言')}
            <select
              value={settings?.aiLanguages?.thinkingLang ?? 'en'}
              onChange={(e) => {
                const next = e.target.value as ThinkingLang;
                save.mutate(
                  { aiLanguages: { thinkingLang: next } },
                  {
                    onSuccess: () =>
                      onToast('success', tr('AI thinking language saved', 'AI 思考语言已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
            >
              <option value="en">English (Default)</option>
              <option value="zh">简体中文</option>
              <option value="auto">{tr('Follow Output Language', '跟随输出语言')}</option>
            </select>
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'Language used in internal reasoning / thinking stream (model-dependent)',
                '引导模型在内部推理与思考流中使用的语言（视具体模型遵循度而定）',
              )}
            </span>
          </label>
          <label className="text-xs text-slate-400">
            {tr('AI Answer & Walkthrough Language', 'AI 回答与导读语言')}
            <select
              value={settings?.aiLanguages?.answerLang ?? settings?.defaultSummaryLang ?? 'en'}
              onChange={(e) => {
                const next = e.target.value as AiOutputLang;
                save.mutate(
                  { aiLanguages: { answerLang: next }, defaultSummaryLang: next },
                  {
                    onSuccess: () =>
                      onToast('success', tr('Answer & walkthrough language saved', '回答与导读语言已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
            >
              <option value="en">English (Default)</option>
              <option value="zh">简体中文</option>
            </select>
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'Code Walkthroughs, AI Discussion replies, and default PR Summary language',
                '控制代码导读、AI 讨论抽屉回复与 PR 概览默认摘要语言',
              )}
            </span>
          </label>
          <label className="text-xs text-slate-400">
            {tr('Review Comment Language', '检视意见语言')}
            <select
              value={settings?.aiLanguages?.reviewLang ?? 'en'}
              onChange={(e) => {
                const next = e.target.value as AiOutputLang;
                save.mutate(
                  { aiLanguages: { reviewLang: next } },
                  {
                    onSuccess: () =>
                      onToast('success', tr('Review comment language saved', '检视意见语言已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] text-slate-200 outline-none focus:border-[#4a6dd6]"
            >
              <option value="en">English (Default)</option>
              <option value="zh">简体中文</option>
            </select>
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'Code Review comments, Review Summary body, and GitHub-ready suggested drafts',
                '控制代码检视意见、Review 总评正文及讨论生成的 GitHub 修订草稿语言',
              )}
            </span>
          </label>
        </div>
      </div>

      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-sm font-medium">{tr('Managed Cache Directory', '缓存根目录')}</h2>
          <button
            onClick={() => saveCacheDir('~/DeepViewerCache')}
            disabled={save.isPending || pickFolder.isPending}
            className="flex items-center gap-1 rounded-md bg-[#1f2b45] px-2.5 py-1 text-xs text-[#8db2ff] hover:bg-[#26345a] disabled:opacity-50"
          >
            <Sparkles className="h-3 w-3" />{' '}
            {tr('Use Recommended (~/DeepViewerCache)', '一键使用推荐目录 (~/DeepViewerCache)')}
          </button>
        </div>
        <p className="mb-3 text-xs text-slate-500">
          {tr(
            'All PR analyses run against real Git checkouts (Bare Partial Clone + Worktree). Browse to select a folder or enter a new path to create it automatically.',
            '所有 PR 分析均在真实代码树上执行（Bare Partial Clone + Worktree）。可直接浏览选择文件夹，或输入新路径后自动创建。',
          )}
        </p>
        <div className="flex gap-2">
          <input
            value={dir}
            onChange={(e) => {
              setDir(e.target.value);
              if (dirError) setDirError(null);
            }}
            placeholder="~/DeepViewerCache"
            className="mono flex-1 rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm outline-none focus:border-[#4a6dd6]"
          />
          <button
            onClick={() => pickFolder.mutate()}
            disabled={pickFolder.isPending || save.isPending}
            className="flex items-center gap-1.5 rounded-md border border-[#2a3247] bg-[#161c2a] px-3 py-2 text-sm text-slate-200 hover:border-[#3d4a6b] disabled:opacity-50"
          >
            {pickFolder.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderOpen className="h-4 w-4" />}
            {tr('Browse', '浏览选择')}
          </button>
          <button
            onClick={() => saveCacheDir(dir.trim() || null)}
            disabled={save.isPending || pickFolder.isPending}
            className="rounded-md bg-[#3b62d9] px-4 py-2 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? tr('Saving...', '保存中...') : tr('Save', '保存')}
          </button>
        </div>
        <div className="mt-3 flex items-center gap-2 text-xs text-slate-500">
          <span>{tr('Auto-prune after:', '自动回收天数：')}</span>
          <input
            type="number"
            min={1}
            max={365}
            value={retention}
            onChange={(e) => setRetention(e.target.value)}
            className="w-16 rounded border border-[#2a3247] bg-[#0f1420] px-2 py-1 text-center"
          />
          <span>{tr('days without access', '天未访问的 Worktree 可被清理')}</span>
          <button
            onClick={() => {
              const days = Number(retention) || 14;
              save.mutate(
                { cacheRetentionDays: days },
                {
                  onSuccess: () =>
                    onToast(
                      'success',
                      tr('Auto-prune retention saved ({days} days)', '自动回收天数已保存（{days} 天）', { days }),
                    ),
                  onError: (err) =>
                    onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                },
              );
            }}
            disabled={save.isPending}
            className="text-[#6ea8fe] hover:underline disabled:opacity-50"
          >
            {tr('Save', '保存')}
          </button>
        </div>
        {dirError && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
            <div className="flex items-start gap-2">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <div className="flex-1">
                <p>{dirError.message}</p>
                {dirError.canElevate && dirError.targetDir && (
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      onClick={() => authorizeDir.mutate(dirError.targetDir!)}
                      disabled={authorizeDir.isPending}
                      className="rounded bg-amber-500/20 px-2.5 py-1 text-amber-200 hover:bg-amber-500/30 disabled:opacity-50"
                    >
                      {authorizeDir.isPending
                        ? tr('Waiting for system authorization...', '等待系统授权...')
                        : tr('Request system authorization & create', '申请系统授权并自动创建')}
                    </button>
                    <button
                      onClick={() => saveCacheDir('~/DeepViewerCache')}
                      className="rounded bg-[#1f2b45] px-2.5 py-1 text-[#8db2ff] hover:bg-[#26345a]"
                    >
                      {tr('Use recommended directory', '改用推荐目录')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        {statusMsg && <p className="mt-2 text-xs text-emerald-400">{statusMsg}</p>}
        {settings?.cacheDir && !statusMsg && (
          <p className="mt-2 text-xs text-emerald-500">
            {tr('Active: {dir}', '当前生效：{dir}', { dir: settings.cacheDir })}
          </p>
        )}
      </div>

      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-medium">{tr('Disk Usage', '磁盘占用')}</h2>
          <div className="flex gap-2">
            <button
              onClick={() => void queryClient.invalidateQueries({ queryKey: qk.cacheStats })}
              className="text-xs text-slate-400 hover:text-slate-200"
            >
              {tr('Refresh', '刷新')}
            </button>
            <button
              onClick={() =>
                prune.mutate({ olderThanDays: Number(retention) || settings?.cacheRetentionDays || 14 })
              }
              className="text-xs text-red-400 hover:text-red-300"
            >
              {tr('Prune Expired Cache', '清理过期缓存')}
            </button>
          </div>
        </div>
        {stats ? (
          <>
            <p className="text-sm text-slate-300">
              {tr('Total', '总占用')} <span className="mono">{fmtBytes(stats.totalBytes)}</span> ·{' '}
              {tr('Repos', '仓库数')} <span className="mono">{stats.repoCount}</span> ·{' '}
              {tr('Worktrees', 'Worktree 数')} <span className="mono">{stats.worktrees.length}</span>
            </p>
            <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto">
              {stats.worktrees.map((wt) => (
                <div
                  key={wt.path}
                  className="flex items-center justify-between rounded bg-[#0f1420] px-3 py-2 text-xs"
                >
                  <span className="mono truncate text-slate-400">{wt.path}</span>
                  <div className="ml-3 flex shrink-0 items-center gap-2">
                    <span className="text-slate-500">{fmtBytes(wt.bytes)}</span>
                    <span className="text-slate-600">
                      {wt.lastAccess ? new Date(wt.lastAccess).toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US') : '—'}
                    </span>
                    <button
                      onClick={() => prune.mutate({ targetWorktreePath: wt.path })}
                      className="text-red-400 hover:text-red-300"
                    >
                      {tr('Delete', '删除')}
                    </button>
                  </div>
                </div>
              ))}
              {stats.worktrees.length === 0 && (
                <p className="text-xs text-slate-600">{tr('No cached worktrees yet', '暂无 Worktree 缓存')}</p>
              )}
            </div>
          </>
        ) : (
          <p className="text-xs text-slate-500">
            {statsQuery.error
              ? tr('Please configure a Managed Cache Directory first', '请先配置缓存目录')
              : tr('Loading...', '加载中...')}
          </p>
        )}
      </div>
    </div>
  );
}

// ---------- Tab 3: AI Models & Agent ----------

const PROTOCOL_LABELS: Record<LlmProtocol, { option: string; badge: string }> = {
  openai: { option: 'OpenAI Chat Completions (/chat/completions)', badge: 'Chat Completions' },
  openai_responses: { option: 'OpenAI Responses (/responses)', badge: 'Responses API' },
  anthropic: { option: 'Anthropic Messages (/v1/messages)', badge: 'Anthropic Messages' },
};

function ProvidersTab({ onToast }: { onToast: ToastFn }) {
  const { tr } = useI18n();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: qk.settings, queryFn: () => api<AppSettings>('/api/settings') });
  const providersQuery = useQuery({
    queryKey: qk.providers,
    queryFn: () => api<AgentProviderConfig[]>('/api/providers'),
  });
  const save = useSettingsMutation();
  const [editing, setEditing] = useState<AgentProviderConfig | null>(null);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; message?: string; latencyMs: number }>>({});

  const remove = useMutation({
    mutationFn: (id: string) => apiDelete(`/api/providers/${id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.providers });
      onToast('success', tr('Provider deleted', '已删除 Provider'));
    },
    onError: (err: Error) =>
      onToast('error', tr('Delete failed: {message}', '删除失败：{message}', { message: err.message })),
  });

  const test = useMutation({
    mutationFn: (id: string) =>
      apiPost<{ ok: boolean; latencyMs: number; message?: string }>(`/api/providers/${id}/test`),
    onSuccess: (result, id) => setTestResult((prev) => ({ ...prev, [id]: result })),
  });

  const settings = settingsQuery.data;
  const providers = providersQuery.data ?? [];

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-medium">{tr('Default Model Assignment', '默认模型分配')}</h2>
          <button
            onClick={() => setCreating(true)}
            className="flex items-center gap-1 rounded-md bg-[#3b62d9] px-3 py-1.5 text-[13px] text-white hover:bg-[#4a72e8]"
          >
            <Plus className="h-3.5 w-3.5" /> {tr('Add Provider', '新增 Provider')}
          </button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-slate-400">
            {tr('Default Walkthrough & Summary Model', '默认导读与摘要模型')}
            <select
              value={settings?.defaultExplainProviderId ?? ''}
              onChange={(e) =>
                save.mutate(
                  { defaultExplainProviderId: e.target.value || null },
                  {
                    onSuccess: () =>
                      onToast('success', tr('Default walkthrough & summary model saved', '默认导读与摘要模型已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                )
              }
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1.5 text-[13px] text-slate-200"
            >
              <option value="">{tr('Not assigned', '未指定')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.model})
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-slate-400">
            {tr('Default Review & Discussion Model', '默认检视与讨论模型')}
            <select
              value={settings?.defaultReviewProviderId ?? ''}
              onChange={(e) =>
                save.mutate(
                  { defaultReviewProviderId: e.target.value || null },
                  {
                    onSuccess: () =>
                      onToast('success', tr('Default review & discussion model saved', '默认检视与讨论模型已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                )
              }
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1.5 text-[13px] text-slate-200"
            >
              <option value="">{tr('Not assigned', '未指定')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.model})
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <h2 className="mb-1 text-sm font-medium">{tr('Code Review Strategy', '全量检视加速策略')}</h2>
        <p className="mb-4 text-xs text-slate-500">
          {tr(
            'Tune default review mode, parallel batch concurrency, and repository guideline loading (REVIEW.md / AGENTS.md) for faster large-PR reviews.',
            '配置大 PR 的默认检视模式、并发批次数以及仓内审阅规范（REVIEW.md / AGENTS.md）自动加载。',
          )}
        </p>
        <div className="grid grid-cols-2 gap-4">
          <label className="text-xs text-slate-400">
            {tr('Default Review Mode', '默认检视模式')}
            <select
              value={settings?.defaultReviewMode ?? 'smart'}
              onChange={(e) => {
                const next = e.target.value as ReviewMode;
                save.mutate(
                  { defaultReviewMode: next },
                  {
                    onSuccess: () =>
                      onToast('success', tr('Default review mode saved', '默认检视模式已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] text-slate-200"
            >
              <option value="smart">{tr('Smart Tiered (Recommended)', '智能分层（推荐）')}</option>
              <option value="focused">{tr('Focused (Fast P0/P1 scan for large PRs)', '聚焦检视（大 PR 极速抓高危）')}</option>
              <option value="thorough">{tr('Thorough (Cover every file)', '彻底全量（不跳过任何文件）')}</option>
            </select>
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'Smart skips triage on small PRs (<8 files) and auto-tiers large PRs into deep/fast/skip.',
                '智能模式对小 PR（<8 文件）零开销直审，对大 PR 自动分诊为深审/极速/跳过。',
              )}
            </span>
          </label>
          <label className="text-xs text-slate-400">
            {tr('Parallel Review Concurrency (1–10)', '检视并发批次数（1–10）')}
            <input
              type="number"
              min={1}
              max={10}
              value={settings?.reviewConcurrency ?? 5}
              onChange={(e) => {
                const val = Math.min(10, Math.max(1, Number(e.target.value) || 5));
                save.mutate(
                  { reviewConcurrency: val },
                  {
                    onSuccess: () =>
                      onToast('success', tr('Review concurrency saved', '检视并发数已保存')),
                    onError: (err) =>
                      onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                  },
                );
              }}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-1.5 text-[13px] text-slate-200"
            />
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'Default 5. Lower to 3 if your LLM gateway rate-limits frequently.',
                '默认 5；若上游 API 容易触发 429 限流可调低至 3。',
              )}
            </span>
          </label>
        </div>
        <label className="mt-4 flex cursor-pointer items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={settings?.enableRepoGuidelines ?? true}
            onChange={(e) => {
              save.mutate(
                { enableRepoGuidelines: e.target.checked },
                {
                  onSuccess: () =>
                    onToast('success', tr('Repository guidelines setting saved', '仓内规范加载设置已保存')),
                  onError: (err) =>
                    onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                },
              );
            }}
            className="h-3.5 w-3.5 rounded border-[#2a3247] bg-[#0f1420] accent-[#3b62d9]"
          />
          <span>
            {tr(
              'Auto-load repository guidelines (REVIEW.md / AGENTS.md / CLAUDE.md, up to 4,000 chars)',
              '自动读取仓库审阅规范（REVIEW.md / AGENTS.md / CLAUDE.md，最多 4,000 字符）',
            )}
          </span>
        </label>
      </div>

      <div className="space-y-2">
        {providers.map((p) => {
          const result = testResult[p.id];
          return (
            <div
              key={p.id}
              className="flex items-center justify-between rounded-lg border border-[#1e2536] bg-[#121826] px-4 py-3"
            >
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm text-slate-200">
                  {p.name}
                  <span className="rounded bg-[#1f2b45] px-1.5 py-0.5 text-[11px] text-[#8db2ff]">
                    {PROTOCOL_LABELS[p.protocol]?.badge ?? p.protocol}
                  </span>
                  {!p.hasApiKey && (
                    <span className="text-[11px] text-amber-400">{tr('No API Key', '未配置 Key')}</span>
                  )}
                </p>
                <p className="mono mt-0.5 truncate text-xs text-slate-500">
                  {p.baseUrl} · {p.model} · temp {p.temperature} · maxToolSteps {p.maxToolSteps}
                </p>
                {result && (
                  <p className={`mt-0.5 text-xs ${result.ok ? 'text-emerald-500' : 'text-red-400'}`}>
                    {result.ok
                      ? tr('✓ Connected ({ms}ms)', '✓ 连通（{ms}ms）', { ms: result.latencyMs })
                      : `✗ ${result.message ?? tr('Failed', '失败')}`}
                  </p>
                )}
              </div>
              <div className="ml-3 flex shrink-0 items-center gap-1">
                <button
                  title={tr('Test connectivity', '测试连通性')}
                  onClick={() => test.mutate(p.id)}
                  className="rounded p-1.5 text-slate-400 hover:bg-[#1b2334] hover:text-emerald-400"
                >
                  {test.isPending && test.variables === p.id ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" />
                  )}
                </button>
                <button
                  title={tr('Edit', '编辑')}
                  onClick={() => setEditing(p)}
                  className="rounded p-1.5 text-slate-400 hover:bg-[#1b2334] hover:text-slate-200"
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  title={tr('Delete', '删除')}
                  onClick={() => remove.mutate(p.id)}
                  className="rounded p-1.5 text-slate-400 hover:bg-[#1b2334] hover:text-red-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          );
        })}
        {providers.length === 0 && (
          <p className="rounded-lg border border-dashed border-[#2a3247] py-8 text-center text-sm text-slate-500">
            {tr('No AI model providers configured yet', '尚未配置任何模型 Provider')}
          </p>
        )}
      </div>

      {(creating || editing) && (
        <ProviderEditorModal
          provider={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function ProviderEditorModal({ provider, onClose }: { provider: AgentProviderConfig | null; onClose: () => void }) {
  const { tr } = useI18n();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    name: provider?.name ?? '',
    protocol: provider?.protocol ?? 'openai',
    baseUrl: provider?.baseUrl ?? 'https://api.openai.com/v1',
    model: provider?.model ?? '',
    apiKey: '',
    temperature: provider?.temperature ?? 0.2,
    maxToolSteps: provider?.maxToolSteps ?? 25,
    maxTokens: provider?.maxTokens ?? 65536,
    reasoningEffort: (provider?.reasoningEffort ?? '') as ReasoningEffort | '',
  });
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async () => {
      const payload: Partial<UpsertProviderInput> = {
        name: form.name,
        protocol: form.protocol as LlmProtocol,
        baseUrl: form.baseUrl,
        model: form.model,
        temperature: form.temperature,
        maxToolSteps: form.maxToolSteps,
        maxTokens: form.maxTokens,
        reasoningEffort: form.reasoningEffort ? (form.reasoningEffort as ReasoningEffort) : null,
      };
      if (form.apiKey.trim()) payload['apiKey'] = form.apiKey.trim();
      if (provider) {
        return apiPut<AgentProviderConfig>(`/api/providers/${provider.id}`, payload);
      }
      return apiPost<AgentProviderConfig>('/api/providers', payload);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.providers });
      void queryClient.invalidateQueries({ queryKey: qk.settings });
      onClose();
    },
    onError: (err: Error) => setError(err.message),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div
        className="w-[520px] rounded-lg border border-[#2a3247] bg-[#141926] p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 text-[15px] font-semibold">
          {provider ? tr('Edit Provider', '编辑 Provider') : tr('Add Provider', '新增 Provider')}
        </h3>
        <div className="space-y-3 text-[13px]">
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-slate-400">
              {tr('Name', '名称')}
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400">
              {tr('Protocol', '协议')}
              <select
                value={form.protocol}
                onChange={(e) => setForm({ ...form, protocol: e.target.value as LlmProtocol })}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-2 text-sm text-slate-200"
              >
                <option value="openai">{PROTOCOL_LABELS.openai.option}</option>
                <option value="openai_responses">{PROTOCOL_LABELS.openai_responses.option}</option>
                <option value="anthropic">{PROTOCOL_LABELS.anthropic.option}</option>
              </select>
            </label>
          </div>
          <label className="block text-xs text-slate-400">
            Base URL
            <input
              value={form.baseUrl}
              onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
              placeholder="https://api.openai.com/v1"
              className="mono mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-slate-400">
              {tr('Model', '模型')}
              <input
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                placeholder="gpt-4o / claude-sonnet-4 / qwen3"
                className="mono mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400">
              API Key{' '}
              {provider && (
                <span className="text-slate-600">{tr('(leave blank to keep existing)', '（留空保留旧值）')}</span>
              )}
              <input
                type="password"
                value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                placeholder={
                  provider?.hasApiKey
                    ? tr('Saved', '已保存')
                    : tr('sk-… (use "ollama" for local Ollama)', 'sk-…（本地 Ollama 可填 ollama）')
                }
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <label className="text-xs text-slate-400">
              {tr('Temperature', '温度')}
              <input
                type="number"
                step="0.1"
                min={0}
                max={2}
                value={form.temperature}
                onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400">
              {tr('Max Tool Steps', '最大工具步数')}
              <input
                type="number"
                min={1}
                max={60}
                value={form.maxToolSteps}
                onChange={(e) => setForm({ ...form, maxToolSteps: Number(e.target.value) })}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400">
              maxTokens
              <input
                type="number"
                min={512}
                max={1048576}
                value={form.maxTokens}
                onChange={(e) => setForm({ ...form, maxTokens: Number(e.target.value) })}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
          </div>
          <label className="block text-xs text-slate-400">
            {tr('Reasoning Effort (Optional)', '推理强度（可选）')}
            <select
              value={form.reasoningEffort}
              onChange={(e) => setForm({ ...form, reasoningEffort: e.target.value as ReasoningEffort | '' })}
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-2 text-sm text-slate-200"
            >
              <option value="">{tr('Default (omit parameter for maximum gateway compatibility)', '默认（不发送该字段，兼容所有网关）')}</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
            <span className="mt-1 block text-[11px] text-slate-600">
              {tr(
                'When set, triage / fast scan / salvage steps automatically downgrade to low to speed up large PR reviews.',
                '开启后，全局分诊 / 极速扫描 / 兜底收口会自动降档到 low 以大幅加速大 PR 检视。',
              )}
            </span>
          </label>
        </div>
        {error && <p className="mt-3 text-xs text-red-400">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-slate-200">
            {tr('Cancel', '取消')}
          </button>
          <button
            onClick={() => save.mutate()}
            disabled={save.isPending || !form.name || !form.model || !form.baseUrl}
            className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? tr('Saving...', '保存中...') : tr('Save', '保存')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- Tab 4: Prompts & File Filter Rules ----------

const PROMPT_FIELDS: Array<{ key: keyof typeof DEFAULT_PROMPTS; en: string; zh: string }> = [
  { key: 'summaryPrompt', en: 'PR Overview Summary Prompt', zh: '概览摘要 Prompt' },
  { key: 'explainGranularityPrompt', en: 'Code Walkthrough Granularity Prompt', zh: '代码导读粒度 Prompt' },
  { key: 'reviewPrompt', en: 'Code Review Rules Prompt', zh: '代码检视规则 Prompt' },
  { key: 'reviewSummaryPrompt', en: 'Review Summary Body Prompt', zh: '意见总结 Prompt' },
];

function PromptsTab({
  onToast,
  onEditLanguages,
}: {
  onToast: ToastFn;
  onEditLanguages: () => void;
}) {
  const { lang, tr } = useI18n();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: qk.settings, queryFn: () => api<AppSettings>('/api/settings') });
  const save = useSettingsMutation();
  const settings = settingsQuery.data;
  const [ignoreText, setIgnoreText] = useState('');
  const [nonBusinessText, setNonBusinessText] = useState('');

  useEffect(() => {
    if (settings) {
      setIgnoreText(settings.ignorePatterns.join('\n'));
      setNonBusinessText(settings.nonBusinessPatterns.join('\n'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.ignorePatterns, settings?.nonBusinessPatterns]);

  if (!settings) return <p className="text-sm text-slate-500">{tr('Loading...', '加载中...')}</p>;

  const linesToList = (text: string) =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

  const aiLangLabel = (value: AiOutputLang | ThinkingLang) => {
    if (value === 'zh') return '简体中文';
    if (value === 'auto') return tr('Follow Output', '跟随输出');
    return 'English';
  };

  const activeAiLangs = settings.aiLanguages ?? { thinkingLang: 'en', answerLang: 'en', reviewLang: 'en' };

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <h2 className="mb-1 text-sm font-medium">{tr('Custom Prompts', '自定义提示词')}</h2>
        <p className="mb-3 text-xs text-slate-500">
          {tr(
            'These prompts define task rules only. At runtime, DeepViewer automatically appends your configured Language Policy (Thinking / Answer / Review Comment languages) and strict output format contract.',
            '此处仅定义任务核心规则。运行时系统会自动拼接你在「通用与语言」中配置的思考 / 回答 / 检视意见语言策略，以及严格的输出格式契约。',
          )}
        </p>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#1e2536] bg-[#0f1420] px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-1 text-slate-500">
              <Languages className="h-3.5 w-3.5 text-[#8db2ff]" />
              {tr('Active Language Policy:', '当前生效语言策略：')}
            </span>
            <span className="rounded bg-[#1a2235] px-2 py-0.5 text-[11px] text-slate-300">
              {tr('Thinking', '思考')}: <strong className="font-medium text-slate-100">{aiLangLabel(activeAiLangs.thinkingLang)}</strong>
            </span>
            <span className="rounded bg-[#1a2235] px-2 py-0.5 text-[11px] text-slate-300">
              {tr('Answer & Walkthrough', '回答与导读')}: <strong className="font-medium text-slate-100">{aiLangLabel(activeAiLangs.answerLang)}</strong>
            </span>
            <span className="rounded bg-[#1a2235] px-2 py-0.5 text-[11px] text-slate-300">
              {tr('Review Comments', '检视意见')}: <strong className="font-medium text-slate-100">{aiLangLabel(activeAiLangs.reviewLang)}</strong>
            </span>
          </div>
          <button
            type="button"
            onClick={onEditLanguages}
            className="shrink-0 text-[11px] text-[#8db2ff] hover:text-[#b2ccff] hover:underline"
          >
            {tr('Edit in General →', '前往通用页修改 →')}
          </button>
        </div>
        <div className="space-y-4">
          {PROMPT_FIELDS.map((field) => {
            const label = tr(field.en, field.zh);
            return (
              <div key={field.key}>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs text-slate-400">{label}</label>
                  <button
                    onClick={() => {
                      if (!settings) return;
                      const defaults = getDefaultPrompts(lang);
                      save.mutate(
                        {
                          prompts: { ...settings.prompts, [field.key]: defaults[field.key] },
                        },
                        {
                          onSuccess: () =>
                            onToast('success', tr('{label} reset to default', '{label}已恢复默认', { label })),
                          onError: (err) =>
                            onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                        },
                      );
                    }}
                    className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-300"
                  >
                    <RotateCcw className="h-3 w-3" /> {tr('Restore Default', '恢复默认')}
                  </button>
                </div>
                <textarea
                  value={settings.prompts[field.key]}
                  onChange={(e) =>
                    queryClient.setQueryData<AppSettings>(qk.settings, (old) =>
                      old ? { ...old, prompts: { ...old.prompts, [field.key]: e.target.value } } : old,
                    )
                  }
                  onBlur={(e) => {
                    if (!settings) return;
                    save.mutate(
                      { prompts: { ...settings.prompts, [field.key]: e.target.value } },
                      {
                        onSuccess: () => onToast('success', tr('{label} saved', '{label}已保存', { label })),
                        onError: (err) =>
                          onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                      },
                    );
                  }}
                  rows={4}
                  className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] leading-relaxed text-slate-200 outline-none focus:border-[#4a6dd6]"
                />
              </div>
            );
          })}
        </div>
        <button
          onClick={() =>
            apiPost<AppSettings>('/api/settings/reset-prompts', {}).then((s) => {
              queryClient.setQueryData(qk.settings, s);
              onToast('success', tr('All prompts restored to defaults', '全部提示词已恢复默认'));
            })
          }
          className="mt-3 flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
        >
          <RotateCcw className="h-3 w-3" /> {tr('Restore All Defaults', '全部恢复默认')}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <h2 className="mb-1 text-sm font-medium">{tr('Default Ignore File Patterns', '默认忽略文件规则')}</h2>
          <p className="mb-2 text-xs text-slate-500">
            {tr(
              'Files matching these globs are excluded from Code Walkthrough and Code Review (one per line)',
              '命中 glob 的文件不参与导读与检视（每行一条）',
            )}
          </p>
          <textarea
            value={ignoreText}
            onChange={(e) => setIgnoreText(e.target.value)}
            onBlur={() =>
              save.mutate(
                { ignorePatterns: linesToList(ignoreText) },
                {
                  onSuccess: () => onToast('success', tr('Ignore file patterns saved', '忽略文件规则已保存')),
                  onError: (err) =>
                    onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                },
              )
            }
            rows={10}
            className="mono w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-xs text-slate-300 outline-none focus:border-[#4a6dd6]"
          />
        </div>
        <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <h2 className="mb-1 text-sm font-medium">{tr('Non-Business File Patterns', '非业务文件规则')}</h2>
          <p className="mb-2 text-xs text-slate-500">
            {tr(
              'Matching files (tests/docs/config) default to concise file-level Code Walkthrough',
              '命中的文件（测试/文档/配置）默认走文件级简明导读',
            )}
          </p>
          <textarea
            value={nonBusinessText}
            onChange={(e) => setNonBusinessText(e.target.value)}
            onBlur={() =>
              save.mutate(
                { nonBusinessPatterns: linesToList(nonBusinessText) },
                {
                  onSuccess: () => onToast('success', tr('Non-business file patterns saved', '非业务文件规则已保存')),
                  onError: (err) =>
                    onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
                },
              )
            }
            rows={10}
            className="mono w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-xs text-slate-300 outline-none focus:border-[#4a6dd6]"
          />
        </div>
      </div>
      <button
        onClick={() => {
          setIgnoreText(DEFAULT_IGNORE_PATTERNS.join('\n'));
          setNonBusinessText(DEFAULT_NON_BUSINESS_PATTERNS.join('\n'));
          save.mutate(
            {
              ignorePatterns: DEFAULT_IGNORE_PATTERNS,
              nonBusinessPatterns: DEFAULT_NON_BUSINESS_PATTERNS,
            },
            {
              onSuccess: () => onToast('success', tr('Default filter rules restored', '默认过滤规则已恢复')),
              onError: (err) =>
                onToast('error', tr('Save failed: {message}', '保存失败：{message}', { message: err.message })),
            },
          );
        }}
        className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
      >
        <RotateCcw className="h-3 w-3" /> {tr('Restore Default Filter Rules', '恢复默认过滤规则')}
        <XCircle className="ml-2 hidden h-3 w-3" />
      </button>
    </div>
  );
}
