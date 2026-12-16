import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useLocation, NavLink } from 'react-router-dom';
import {
  Plus,
  Lock,
  Trash2,
  Settings,
  BookOpen,
  ChevronLeft,
  AlertCircle,
  Power,
  History,
} from 'lucide-react';
import type { AgentProviderConfig, AnalyzedPrItem, WatchedRepo, AppSettings } from '@deepviewer/shared';
import { api, apiDelete, apiPost } from '../../lib/api.js';
import { qk } from '../../lib/query-keys.js';
import { useWorkbenchStore } from '../../stores/workbench.store.js';

export function AppShell({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useWorkbenchStore((s) => s.sidebarWidth);
  const setSidebarWidth = useWorkbenchStore((s) => s.setSidebarWidth);
  const toggleSidebar = useWorkbenchStore((s) => s.toggleSidebar);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [repoInput, setRepoInput] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [serverStopped, setServerStopped] = useState(false);

  const reposQuery = useQuery({
    queryKey: qk.repos,
    queryFn: () => api<WatchedRepo[]>('/api/repos'),
  });
  const settingsQuery = useQuery({
    queryKey: qk.settings,
    queryFn: () => api<AppSettings>('/api/settings'),
  });
  const authQuery = useQuery({
    queryKey: qk.authStatus,
    queryFn: () => api<{ authenticated: boolean; username?: string }>('/api/github/auth-status'),
  });
  const providersQuery = useQuery({
    queryKey: qk.providers,
    queryFn: () => api<AgentProviderConfig[]>('/api/providers'),
  });
  const analyzedQuery = useQuery({
    queryKey: qk.analyzedPrs(),
    queryFn: () => api<{ items: AnalyzedPrItem[] }>('/api/prs/analyzed'),
  });

  const addRepo = useMutation({
    mutationFn: (input: string) => apiPost<WatchedRepo>('/api/repos', { input }),
    onSuccess: (repo) => {
      void queryClient.invalidateQueries({ queryKey: qk.repos });
      setAddRepoOpen(false);
      setRepoInput('');
      setAddError(null);
      navigate(`/repos/${repo.id}`);
    },
    onError: (err: Error) => setAddError(err.message),
  });

  const removeRepo = useMutation({
    mutationFn: (id: string) => apiDelete(`/api/repos/${id}`),
    onSuccess: (_data, removedId) => {
      void queryClient.invalidateQueries({ queryKey: qk.repos });
      const activeRepo = repoIdFromPath(location.pathname);
      if (activeRepo && activeRepo === removedId) {
        navigate('/');
      }
    },
  });

  const settings = settingsQuery.data;
  const missingSetupItems: string[] = [];
  if (settings && !settings.cacheDir) missingSetupItems.push('托管缓存目录');
  if (authQuery.data && !authQuery.data.authenticated) missingSetupItems.push('GitHub 认证');
  if (providersQuery.data && providersQuery.data.length === 0) missingSetupItems.push('AI 模型');
  const needsSetup = missingSetupItems.length > 0;

  const shutdownServer = async () => {
    if (!window.confirm('确定退出 DeepViewer 本地后台服务吗？')) return;
    try {
      await apiPost('/api/shutdown', {});
      setServerStopped(true);
      setTimeout(() => window.close(), 300);
    } catch {
      // 开发模式未挂退出回调时给出提示
      window.alert('当前为开发模式或服务未启用远程退出，请直接在终端按 Ctrl+C 停止。');
    }
  };

  const activeRepoId = repoIdFromPath(location.pathname);

  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setSidebarResizing(true);
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: MouseEvent) => {
      const maxWidth = Math.min(480, Math.max(240, window.innerWidth - 420));
      setSidebarWidth(Math.max(180, Math.min(maxWidth, startWidth + (ev.clientX - startX))));
    };
    const onUp = () => {
      setSidebarResizing(false);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-[#0d1017]">
      {/* 左侧边栏（默认 240px，支持拖动调整宽度 180~480px） */}
      <aside
        style={sidebarCollapsed ? undefined : { width: sidebarWidth }}
        className={`relative flex h-full shrink-0 flex-col border-r border-[#1e2536] bg-[#10141d] ${
          sidebarResizing ? '' : 'transition-[width]'
        } ${sidebarCollapsed ? 'w-0 overflow-hidden border-none' : ''}`}
      >
        <div className="flex items-center gap-2 px-4 py-3.5">
          <BookOpen className="h-5 w-5 text-[#6ea8fe]" />
          <span className="text-[15px] font-semibold tracking-wide">DeepViewer</span>
        </div>
        <div className="px-2 pb-2">
          <NavLink
            to="/analyzed"
            className={({ isActive }) =>
              `flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] ${
                isActive ? 'bg-[#1b2334] text-white' : 'text-slate-300 hover:bg-[#161c2a] hover:text-white'
              }`
            }
          >
            <History className="h-3.5 w-3.5 text-[#8db2ff]" />
            <span>已分析 PR</span>
            {(analyzedQuery.data?.items.length ?? 0) > 0 && (
              <span className="ml-auto rounded bg-[#1f2b45] px-1.5 py-0.5 text-[11px] text-[#8db2ff]">
                {analyzedQuery.data!.items.length}
              </span>
            )}
          </NavLink>
        </div>
        <div className="mx-3 mb-2 border-t border-[#1e2536]" />
        <button
          onClick={() => {
            setAddError(null);
            setAddRepoOpen(true);
          }}
          className="mx-3 mb-2 flex items-center gap-1.5 rounded-md border border-[#2a3247] bg-[#161c2a] px-3 py-1.5 text-[13px] text-slate-300 hover:border-[#3d4a6b] hover:text-white"
        >
          <Plus className="h-3.5 w-3.5" />
          添加关注仓库
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
          {(reposQuery.data ?? []).map((repo) => (
            <div
              key={repo.id}
              className={`group flex items-center rounded-md px-2 py-1.5 text-[13px] ${
                activeRepoId === repo.id
                  ? 'bg-[#1b2334] text-white'
                  : 'text-slate-400 hover:bg-[#161c2a] hover:text-slate-200'
              }`}
            >
              <NavLink
                to={`/repos/${repo.id}`}
                title={`${repo.owner}/${repo.repo}`}
                className="flex min-w-0 flex-1 items-center gap-1.5"
              >
                {repo.isPrivate && <Lock className="h-3 w-3 shrink-0 text-amber-400/80" />}
                <span className="truncate">
                  {repo.owner}/{repo.repo}
                </span>
              </NavLink>
              <button
                title="移出关注列表"
                className="hidden p-1 text-slate-500 hover:text-red-400 group-hover:block"
                onClick={(e) => {
                  e.stopPropagation();
                  removeRepo.mutate(repo.id);
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          {reposQuery.data?.length === 0 && (
            <p className="px-3 py-6 text-center text-xs text-slate-500">
              还没有关注的仓库
              <br />
              点击上方按钮添加
            </p>
          )}
        </div>
        <div className="space-y-0.5 border-t border-[#1e2536] p-2">
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              `flex items-center gap-2 rounded-md px-3 py-2 text-[13px] ${
                isActive ? 'bg-[#1b2334] text-white' : 'text-slate-400 hover:bg-[#161c2a] hover:text-slate-200'
              }`
            }
          >
            <Settings className="h-4 w-4" />
            设置
            {needsSetup && (
              <span title={`待配置：${missingSetupItems.join('、')}`} className="ml-auto flex items-center">
                <AlertCircle className="h-4 w-4 text-orange-400" />
              </span>
            )}
          </NavLink>
          <button
            onClick={() => void shutdownServer()}
            className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-[12.5px] text-slate-500 hover:bg-[#161c2a] hover:text-red-400"
          >
            <Power className="h-3.5 w-3.5" />
            退出后台服务
          </button>
        </div>
        {!sidebarCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            title="拖动调整侧栏宽度（双击恢复默认）"
            onMouseDown={startSidebarResize}
            onDoubleClick={() => setSidebarWidth(240)}
            className={`absolute bottom-0 right-0 top-0 w-1.5 cursor-col-resize transition-colors ${
              sidebarResizing ? 'bg-[#3b62d9]' : 'hover:bg-[#3b62d9]/60'
            }`}
          />
        )}
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* 全局顶部快捷跳转栏 48px */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-[#1e2536] bg-[#10141d] px-4">
          <button
            title="折叠/展开侧栏"
            onClick={() => toggleSidebar()}
            className="rounded p-1 text-slate-500 hover:bg-[#1b2334] hover:text-slate-300"
          >
            <ChevronLeft className={`h-4 w-4 transition-transform ${sidebarCollapsed ? 'rotate-180' : ''}`} />
          </button>
          <QuickJumpInput />
        </header>
        <main className="min-h-0 flex-1 overflow-hidden">{children}</main>
      </div>

      {/* 后台服务已退出提示 */}
      {serverStopped && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0d1017]/95">
          <div className="rounded-lg border border-[#2a3247] bg-[#141926] px-8 py-6 text-center shadow-2xl">
            <p className="text-[15px] font-medium text-slate-100">DeepViewer 后台服务已退出</p>
            <p className="mt-2 text-xs text-slate-400">现在可以直接关闭此窗口；下次点击桌面图标即可重新启动。</p>
          </div>
        </div>
      )}

      {/* 添加仓库弹窗 */}
      {addRepoOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
          onClick={() => setAddRepoOpen(false)}
        >
          <div
            className="w-[420px] rounded-lg border border-[#2a3247] bg-[#141926] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-3 text-[15px] font-semibold">添加关注仓库</h3>
            <input
              autoFocus
              value={repoInput}
              onChange={(e) => {
                setRepoInput(e.target.value);
                if (addError) setAddError(null);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && repoInput.trim()) addRepo.mutate(repoInput.trim());
                if (e.key === 'Escape') setAddRepoOpen(false);
              }}
              placeholder="owner/repo 或 GitHub URL"
              className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm outline-none focus:border-[#4a6dd6]"
            />
            {addError && <p className="mt-2 text-xs text-red-400">{addError}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button
                className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-slate-200"
                onClick={() => setAddRepoOpen(false)}
              >
                取消
              </button>
              <button
                disabled={!repoInput.trim() || addRepo.isPending}
                className="rounded-md bg-[#3b62d9] px-3 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
                onClick={() => addRepo.mutate(repoInput.trim())}
              >
                {addRepo.isPending ? '添加中...' : '添加'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// 小工具：解析当前路径中的 repoId
function repoIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/repos\/([^/]+)/);
  return match ? match[1]! : null;
}

function QuickJumpInput() {
  const navigate = useNavigate();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const jump = async () => {
    const input = value.trim();
    if (!input) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiPost<{ repoId: string; prNumber: number }>('/api/prs/resolve', {
        input,
      });
      navigate(`/repos/${res.repoId}/pr/${res.prNumber}`);
      setValue('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex-1 max-w-xl">
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') void jump();
          if (e.key === 'Escape') setValue('');
        }}
        placeholder="输入 GitHub PR URL 或 owner/repo#123 回车直达"
        className="w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-1.5 text-[13px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-[#4a6dd6]"
      />
      {error && <p className="absolute mt-1 text-xs text-red-400">{error}</p>}
      {busy && (
        <div className="absolute right-2 top-1.5 text-xs text-slate-500">解析中...</div>
      )}
    </div>
  );
}
