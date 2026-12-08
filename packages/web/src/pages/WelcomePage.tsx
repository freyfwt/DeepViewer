import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, Circle, Database, Github, Bot } from 'lucide-react';
import type { AppSettings } from '@deepviewer/shared';
import { api } from '../lib/api.js';
import { qk } from '../lib/query-keys.js';
import type { AgentProviderConfig } from '@deepviewer/shared';

export function WelcomePage() {
  const settingsQuery = useQuery({ queryKey: qk.settings, queryFn: () => api<AppSettings>('/api/settings') });
  const providersQuery = useQuery({ queryKey: qk.providers, queryFn: () => api<AgentProviderConfig[]>('/api/providers') });
  const authQuery = useQuery({
    queryKey: qk.authStatus,
    queryFn: () => api<{ authenticated: boolean; username?: string }>('/api/github/auth-status'),
  });

  const steps = [
    {
      done: Boolean(settingsQuery.data?.cacheDir),
      icon: Database,
      title: '配置托管缓存目录',
      desc: '指定本地 Git 仓库缓存位置（如 ~/DeepViewerCache）',
      to: '/settings?tab=cache',
    },
    {
      done: Boolean(authQuery.data?.authenticated),
      icon: Github,
      title: '配置 GitHub 认证',
      desc: authQuery.data?.username
        ? `已登录：${authQuery.data.username}`
        : '配置 Fine-grained PAT 或一键复用本机 gh CLI 登录态',
      to: '/settings?tab=github',
    },
    {
      done: (providersQuery.data?.length ?? 0) > 0,
      icon: Bot,
      title: '添加 AI 模型 Provider',
      desc: '配置 OpenAI Chat Completions / OpenAI Responses / Anthropic Messages 接口地址与密钥',
      to: '/settings?tab=providers',
    },
  ];

  return (
    <div className="flex h-full items-center justify-center overflow-y-auto p-8">
      <div className="w-full max-w-xl">
        <h1 className="mb-2 text-2xl font-semibold">DeepViewer</h1>
        <p className="mb-8 text-sm text-slate-400">
          先帮人真正读懂代码，再辅助产出高质量、低噪音的人工可控 Review。
        </p>

        <div className="mb-8 rounded-lg border border-[#1e2536] bg-[#121826] p-5">
          <h2 className="mb-4 text-[15px] font-medium text-slate-200">快速开始（3 步）</h2>
          <div className="space-y-3">
            {steps.map((step) => (
              <Link
                key={step.title}
                to={step.to}
                className="flex items-center gap-3 rounded-md p-2.5 transition-colors hover:bg-[#1a2132]"
              >
                {step.done ? (
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-500" />
                ) : (
                  <Circle className="h-5 w-5 shrink-0 text-slate-600" />
                )}
                <step.icon className="h-4 w-4 shrink-0 text-slate-400" />
                <div className="min-w-0">
                  <p className={`text-sm ${step.done ? 'text-slate-400 line-through' : 'text-slate-100'}`}>
                    {step.title}
                  </p>
                  <p className="truncate text-xs text-slate-500">{step.desc}</p>
                </div>
                {!step.done && <span className="ml-auto text-xs text-[#6ea8fe]">去配置 →</span>}
              </Link>
            ))}
          </div>
        </div>

        <div className="rounded-lg border border-[#1e2536] bg-[#0f1420] p-4 text-xs leading-relaxed text-slate-500">
          <p>
            ① 在左侧添加关注的 GitHub 仓库 → ② 选择仓库浏览 Open PR 列表 → ③ 进入 PR 概览查看 AI
            摘要与建议阅读顺序 → ④ 进入详情工作台触发「AI 代码导读」与「AI 代码检视」。
          </p>
          <p className="mt-2">
            也可以直接在顶部输入框粘贴完整 PR URL 或 owner/repo#123 直达。
          </p>
        </div>
      </div>
    </div>
  );
}
