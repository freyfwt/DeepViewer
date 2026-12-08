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
} from 'lucide-react';
import type {
  AppSettings,
  AgentProviderConfig,
  LlmProtocol,
  UpsertProviderInput,
  UpdateSettingsInput,
} from '@deepviewer/shared';
import {
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_NON_BUSINESS_PATTERNS,
  DEFAULT_PROMPTS,
} from '@deepviewer/shared';
import { api, ApiError, apiPost, apiPut, apiDelete } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';

type TabKey = 'github' | 'cache' | 'providers' | 'prompts';
type ToastFn = (type: 'success' | 'error', text: string) => void;

const TABS: Array<{ key: TabKey; label: string; icon: typeof Database }> = [
  { key: 'github', label: 'GitHub 认证', icon: Github },
  { key: 'cache', label: '托管缓存目录', icon: Database },
  { key: 'providers', label: 'AI 模型与 Agent', icon: Bot },
  { key: 'prompts', label: '提示词与过滤规则', icon: FileCog },
];

export function SettingsPage() {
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
        <h1 className="mb-4 text-lg font-semibold">设置</h1>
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
              <t.icon className="h-4 w-4" /> {t.label}
            </button>
          ))}
        </div>
        {tab === 'github' && <GithubTab onToast={showToast} />}
        {tab === 'cache' && <CacheTab onToast={showToast} />}
        {tab === 'providers' && <ProvidersTab onToast={showToast} />}
        {tab === 'prompts' && <PromptsTab onToast={showToast} />}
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

// ---------- Tab 1: GitHub 认证 ----------

function GithubTab({ onToast }: { onToast: ToastFn }) {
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
        <h2 className="mb-1 text-sm font-medium">连接状态</h2>
        <p className="mb-4 text-xs text-slate-500">
          {auth?.authenticated
            ? `已认证（${auth.mode === 'pat' ? 'PAT' : 'gh CLI'}）· 登录用户：${auth.username ?? '未知'}`
            : '尚未认证 · gh CLI 可用性：' + (auth?.ghCliAvailable ? '已检测到' : '未安装')}
        </p>
        <div className="flex gap-2">
          <button
            onClick={() =>
              void queryClient.refetchQueries({ queryKey: qk.authStatus }).then(() => onToast('success', '已刷新 GitHub 连接状态'))
            }
            className="rounded-md border border-[#2a3247] px-3 py-1.5 text-[13px] text-slate-300 hover:border-[#3d4a6b]"
          >
            重新检测
          </button>
          {auth?.ghCliAvailable && (
            <button
              onClick={() => {
                save.mutate(
                  { githubAuthMode: 'gh_cli' },
                  {
                    onSuccess: () => {
                      void queryClient.invalidateQueries({ queryKey: qk.authStatus });
                      onToast('success', '已切换为复用本机 gh CLI 登录态');
                    },
                    onError: (err) => onToast('error', `保存失败：${err.message}`),
                  },
                );
              }}
              className="rounded-md bg-[#1f2b45] px-3 py-1.5 text-[13px] text-[#8db2ff] hover:bg-[#26345a]"
            >
              一键复用 gh CLI
            </button>
          )}
        </div>
      </div>

      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <h2 className="mb-1 text-sm font-medium">个人访问令牌 (Fine-grained PAT)</h2>
        <p className="mb-3 text-xs text-slate-500">
          Token 仅加密存于本机 SQLite，永不上传；保存后自动切换认证模式为 PAT。
        </p>
        <input
          type="password"
          value={pat}
          onChange={(e) => setPat(e.target.value)}
          placeholder={settings?.hasGithubPat ? '已保存（留空则不覆盖旧值）' : 'github_pat_… 或 ghp_…'}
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
                    onToast('success', 'GitHub PAT 认证配置已保存');
                  },
                  onError: (err) => onToast('error', `保存失败：${err.message}`),
                },
              );
            }}
            disabled={save.isPending}
            className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : '保存'}
          </button>
          {settings?.hasGithubPat && (
            <button
              onClick={() => {
                save.mutate(
                  { githubPat: '', githubAuthMode: 'none' },
                  {
                    onSuccess: () => {
                      void queryClient.invalidateQueries({ queryKey: qk.authStatus });
                      onToast('success', '已清除保存的 PAT');
                    },
                    onError: (err) => onToast('error', `清除失败：${err.message}`),
                  },
                );
              }}
              className="text-[13px] text-red-400 hover:text-red-300"
            >
              清除已保存的 PAT
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- Tab 2: 托管缓存目录 ----------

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
            ? `缓存目录已保存：${updated.cacheDir}`
            : '已清空缓存目录';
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
      const msg = `已通过系统授权创建并保存：${updated.cacheDir}`;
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
      onToast('success', `已清理 ${res.removedCount} 个 Worktree，释放 ${fmtBytes(res.freedBytes)}`);
    },
    onError: (err: Error) => onToast('error', `清理失败：${err.message}`),
  });

  const settings = settingsQuery.data;
  const stats = statsQuery.data;

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-sm font-medium">缓存根目录</h2>
          <button
            onClick={() => saveCacheDir('~/DeepViewerCache')}
            disabled={save.isPending || pickFolder.isPending}
            className="flex items-center gap-1 rounded-md bg-[#1f2b45] px-2.5 py-1 text-xs text-[#8db2ff] hover:bg-[#26345a] disabled:opacity-50"
          >
            <Sparkles className="h-3 w-3" /> 一键使用推荐目录 (~/DeepViewerCache)
          </button>
        </div>
        <p className="mb-3 text-xs text-slate-500">
          所有 PR 分析均在真实代码树上执行（Bare Partial Clone + Worktree）。可直接浏览选择文件夹，或输入新路径后自动创建。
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
            浏览选择
          </button>
          <button
            onClick={() => saveCacheDir(dir.trim() || null)}
            disabled={save.isPending || pickFolder.isPending}
            className="rounded-md bg-[#3b62d9] px-4 py-2 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? '保存中...' : '保存'}
          </button>
        </div>
        <div className="mt-3 flex items-center gap-2 text-xs text-slate-500">
          <span>自动回收天数：</span>
          <input
            type="number"
            min={1}
            max={365}
            value={retention}
            onChange={(e) => setRetention(e.target.value)}
            className="w-16 rounded border border-[#2a3247] bg-[#0f1420] px-2 py-1 text-center"
          />
          <span>天未访问的 Worktree 可被清理</span>
          <button
            onClick={() => {
              const days = Number(retention) || 14;
              save.mutate(
                { cacheRetentionDays: days },
                {
                  onSuccess: () => onToast('success', `自动回收天数已保存（${days} 天）`),
                  onError: (err) => onToast('error', `保存失败：${err.message}`),
                },
              );
            }}
            disabled={save.isPending}
            className="text-[#6ea8fe] hover:underline disabled:opacity-50"
          >
            保存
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
                      {authorizeDir.isPending ? '等待系统授权...' : '申请系统授权并自动创建'}
                    </button>
                    <button
                      onClick={() => saveCacheDir('~/DeepViewerCache')}
                      className="rounded bg-[#1f2b45] px-2.5 py-1 text-[#8db2ff] hover:bg-[#26345a]"
                    >
                      改用推荐目录
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        {statusMsg && <p className="mt-2 text-xs text-emerald-400">{statusMsg}</p>}
        {settings?.cacheDir && !statusMsg && (
          <p className="mt-2 text-xs text-emerald-500">当前生效：{settings.cacheDir}</p>
        )}
      </div>

      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-medium">磁盘占用</h2>
          <div className="flex gap-2">
            <button
              onClick={() => void queryClient.invalidateQueries({ queryKey: qk.cacheStats })}
              className="text-xs text-slate-400 hover:text-slate-200"
            >
              刷新
            </button>
            <button
              onClick={() =>
                prune.mutate({ olderThanDays: Number(retention) || settings?.cacheRetentionDays || 14 })
              }
              className="text-xs text-red-400 hover:text-red-300"
            >
              清理过期缓存
            </button>
          </div>
        </div>
        {stats ? (
          <>
            <p className="text-sm text-slate-300">
              总占用 <span className="mono">{fmtBytes(stats.totalBytes)}</span> · 仓库数{' '}
              <span className="mono">{stats.repoCount}</span> · Worktree 数{' '}
              <span className="mono">{stats.worktrees.length}</span>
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
                      {wt.lastAccess ? new Date(wt.lastAccess).toLocaleDateString() : '—'}
                    </span>
                    <button
                      onClick={() => prune.mutate({ targetWorktreePath: wt.path })}
                      className="text-red-400 hover:text-red-300"
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
              {stats.worktrees.length === 0 && <p className="text-xs text-slate-600">暂无 Worktree 缓存</p>}
            </div>
          </>
        ) : (
          <p className="text-xs text-slate-500">
            {statsQuery.error ? '请先配置缓存目录' : '加载中...'}
          </p>
        )}
      </div>
    </div>
  );
}

// ---------- Tab 3: AI 模型与 Agent ----------

const PROTOCOL_LABELS: Record<LlmProtocol, { option: string; badge: string }> = {
  openai: { option: 'OpenAI Chat Completions (/chat/completions)', badge: 'Chat Completions' },
  openai_responses: { option: 'OpenAI Responses (/responses)', badge: 'Responses API' },
  anthropic: { option: 'Anthropic Messages (/v1/messages)', badge: 'Anthropic Messages' },
};

function ProvidersTab({ onToast }: { onToast: ToastFn }) {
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
      onToast('success', '已删除 Provider');
    },
    onError: (err: Error) => onToast('error', `删除失败：${err.message}`),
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
          <h2 className="text-sm font-medium">默认模型分配</h2>
          <button
            onClick={() => setCreating(true)}
            className="flex items-center gap-1 rounded-md bg-[#3b62d9] px-3 py-1.5 text-[13px] text-white hover:bg-[#4a72e8]"
          >
            <Plus className="h-3.5 w-3.5" /> 新增 Provider
          </button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-slate-400">
            默认导读与摘要模型
            <select
              value={settings?.defaultExplainProviderId ?? ''}
              onChange={(e) =>
                save.mutate(
                  { defaultExplainProviderId: e.target.value || null },
                  {
                    onSuccess: () => onToast('success', '默认导读与摘要模型已保存'),
                    onError: (err) => onToast('error', `保存失败：${err.message}`),
                  },
                )
              }
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1.5 text-[13px] text-slate-200"
            >
              <option value="">未指定</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.model}）
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-slate-400">
            默认检视与讨论模型
            <select
              value={settings?.defaultReviewProviderId ?? ''}
              onChange={(e) =>
                save.mutate(
                  { defaultReviewProviderId: e.target.value || null },
                  {
                    onSuccess: () => onToast('success', '默认检视与讨论模型已保存'),
                    onError: (err) => onToast('error', `保存失败：${err.message}`),
                  },
                )
              }
              className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-1.5 text-[13px] text-slate-200"
            >
              <option value="">未指定</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.model}）
                </option>
              ))}
            </select>
          </label>
        </div>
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
                  {!p.hasApiKey && <span className="text-[11px] text-amber-400">未配置 Key</span>}
                </p>
                <p className="mono mt-0.5 truncate text-xs text-slate-500">
                  {p.baseUrl} · {p.model} · temp {p.temperature} · maxToolSteps {p.maxToolSteps}
                </p>
                {result && (
                  <p className={`mt-0.5 text-xs ${result.ok ? 'text-emerald-500' : 'text-red-400'}`}>
                    {result.ok ? `✓ 连通（${result.latencyMs}ms）` : `✗ ${result.message ?? '失败'}`}
                  </p>
                )}
              </div>
              <div className="ml-3 flex shrink-0 items-center gap-1">
                <button
                  title="测试连通性"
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
                  title="编辑"
                  onClick={() => setEditing(p)}
                  className="rounded p-1.5 text-slate-400 hover:bg-[#1b2334] hover:text-slate-200"
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  title="删除"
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
            尚未配置任何模型 Provider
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
        <h3 className="mb-4 text-[15px] font-semibold">{provider ? '编辑 Provider' : '新增 Provider'}</h3>
        <div className="space-y-3 text-[13px]">
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-slate-400">
              名称
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400">
              协议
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
              模型
              <input
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                placeholder="gpt-4o / claude-sonnet-4 / qwen3"
                className="mono mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
            <label className="text-xs text-slate-400">
              API Key {provider && <span className="text-slate-600">（留空保留旧值）</span>}
              <input
                type="password"
                value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                placeholder={provider?.hasApiKey ? '已保存' : 'sk-…（本地 Ollama 可填 ollama）'}
                className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
              />
            </label>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <label className="text-xs text-slate-400">
              温度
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
              最大工具步数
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
        </div>
        {error && <p className="mt-3 text-xs text-red-400">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-slate-200">
            取消
          </button>
          <button
            onClick={() => save.mutate()}
            disabled={save.isPending || !form.name || !form.model || !form.baseUrl}
            className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? '保存中...' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- Tab 4: 提示词与过滤规则 ----------

const PROMPT_FIELDS: Array<{ key: keyof typeof DEFAULT_PROMPTS; label: string }> = [
  { key: 'summaryPrompt', label: '概览摘要 Prompt' },
  { key: 'explainGranularityPrompt', label: '代码导读粒度 Prompt' },
  { key: 'reviewPrompt', label: '代码检视规则 Prompt' },
  { key: 'reviewSummaryPrompt', label: '意见总结 Prompt' },
];

function PromptsTab({ onToast }: { onToast: ToastFn }) {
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

  if (!settings) return <p className="text-sm text-slate-500">加载中...</p>;

  const linesToList = (text: string) =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
        <h2 className="mb-3 text-sm font-medium">自定义提示词</h2>
        <div className="space-y-4">
          {PROMPT_FIELDS.map((field) => (
            <div key={field.key}>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-xs text-slate-400">{field.label}</label>
                <button
                  onClick={() => {
                    if (!settings) return;
                    save.mutate({
                      prompts: { ...settings.prompts, [field.key]: DEFAULT_PROMPTS[field.key] },
                    });
                  }}
                  className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-300"
                >
                  <RotateCcw className="h-3 w-3" /> 恢复默认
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
                      onSuccess: () => onToast('success', `${field.label}已保存`),
                      onError: (err) => onToast('error', `保存失败：${err.message}`),
                    },
                  );
                }}
                rows={4}
                className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-[13px] leading-relaxed text-slate-200 outline-none focus:border-[#4a6dd6]"
              />
            </div>
          ))}
        </div>
        <button
          onClick={() =>
            apiPost<AppSettings>('/api/settings/reset-prompts', {}).then((s) => {
              queryClient.setQueryData(qk.settings, s);
              onToast('success', '全部提示词已恢复默认');
            })
          }
          className="mt-3 flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
        >
          <RotateCcw className="h-3 w-3" /> 全部恢复默认
        </button>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <h2 className="mb-1 text-sm font-medium">默认忽略文件规则</h2>
          <p className="mb-2 text-xs text-slate-500">命中 glob 的文件不参与导读与检视（每行一条）</p>
          <textarea
            value={ignoreText}
            onChange={(e) => setIgnoreText(e.target.value)}
            onBlur={() =>
              save.mutate(
                { ignorePatterns: linesToList(ignoreText) },
                {
                  onSuccess: () => onToast('success', '忽略文件规则已保存'),
                  onError: (err) => onToast('error', `保存失败：${err.message}`),
                },
              )
            }
            rows={10}
            className="mono w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-xs text-slate-300 outline-none focus:border-[#4a6dd6]"
          />
        </div>
        <div className="rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <h2 className="mb-1 text-sm font-medium">非业务文件规则</h2>
          <p className="mb-2 text-xs text-slate-500">命中的文件（测试/文档/配置）默认走文件级简明导读</p>
          <textarea
            value={nonBusinessText}
            onChange={(e) => setNonBusinessText(e.target.value)}
            onBlur={() =>
              save.mutate(
                { nonBusinessPatterns: linesToList(nonBusinessText) },
                {
                  onSuccess: () => onToast('success', '非业务文件规则已保存'),
                  onError: (err) => onToast('error', `保存失败：${err.message}`),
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
          save.mutate({
            ignorePatterns: DEFAULT_IGNORE_PATTERNS,
            nonBusinessPatterns: DEFAULT_NON_BUSINESS_PATTERNS,
          });
        }}
        className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
      >
        <RotateCcw className="h-3 w-3" /> 恢复默认过滤规则
        <XCircle className="ml-2 hidden h-3 w-3" />
      </button>
    </div>
  );
}
