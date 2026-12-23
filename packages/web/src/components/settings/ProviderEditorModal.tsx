import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Terminal, Cpu, CheckCircle2, AlertCircle } from 'lucide-react';
import type {
  AgentProviderConfig,
  AgentProviderKind,
  CliAgentEngine,
  DetectedCliInfo,
  LlmProtocol,
  ReasoningEffort,
  UpsertProviderInput,
} from '@deepviewer/shared';
import { api, apiPost, apiPut } from '../../lib/api.js';
import { qk } from '../../lib/query-keys.js';
import { useI18n } from '../../i18n/index.js';

export const PROTOCOL_LABELS: Record<LlmProtocol, { option: string; badge: string }> = {
  openai: { option: 'OpenAI Chat Completions (/chat/completions)', badge: 'Chat Completions' },
  openai_responses: { option: 'OpenAI Responses (/responses)', badge: 'Responses API' },
  anthropic: { option: 'Anthropic Messages (/v1/messages)', badge: 'Anthropic Messages' },
};

export const CLI_ENGINE_LABELS: Record<CliAgentEngine, { name: string; badge: string; installHint: string }> = {
  codex: {
    name: 'OpenAI Codex CLI (codex)',
    badge: 'Codex CLI',
    installHint: 'npm i -g @openai/codex && codex login',
  },
  antigravity: {
    name: 'Antigravity CLI (agy)',
    badge: 'Antigravity CLI',
    installHint: 'agy login',
  },
};

const AGY_MODEL_EFFORT_RE = /(?:^|[-_])(none|low|medium|high|xhigh|max)$/i;

export function formatProviderOptionLabel(p: AgentProviderConfig): string {
  if (p.kind === 'cli_agent') {
    const engineBadge = p.cliConfig ? CLI_ENGINE_LABELS[p.cliConfig.engine]?.badge ?? p.cliConfig.engine : 'CLI';
    return p.model ? `${p.name} (${engineBadge} · ${p.model})` : `${p.name} (${engineBadge})`;
  }
  return `${p.name} (${p.model})`;
}

export function ProviderEditorModal({
  provider,
  onClose,
}: {
  provider: AgentProviderConfig | null;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const queryClient = useQueryClient();
  const initialKind: AgentProviderKind = provider?.kind === 'cli_agent' ? 'cli_agent' : 'builtin_llm';
  const [kind, setKind] = useState<'builtin_llm' | 'cli_agent'>(initialKind);
  const [form, setForm] = useState({
    name: provider?.name ?? '',
    protocol: (provider?.protocol ?? 'openai') as LlmProtocol,
    baseUrl: provider?.baseUrl || 'https://api.openai.com/v1',
    model: provider?.model ?? '',
    apiKey: '',
    temperature: provider?.temperature ?? 0.2,
    maxToolSteps: provider?.maxToolSteps ?? 25,
    maxTokens: provider?.maxTokens ?? 65536,
    reasoningEffort: (provider?.reasoningEffort ?? '') as ReasoningEffort | '',
    cliEngine: (provider?.cliConfig?.engine ?? 'antigravity') as CliAgentEngine,
    cliBinaryPath: provider?.cliConfig?.binaryPath ?? '',
    cliTimeoutSec: provider?.cliConfig?.timeoutSec ?? 300,
  });
  const [error, setError] = useState<string | null>(null);
  const [customModelMode, setCustomModelMode] = useState(false);

  const cliDetectQuery = useQuery({
    queryKey: qk.cliDetect,
    queryFn: () => api<{ clis: DetectedCliInfo[] }>('/api/providers/cli/detect'),
    enabled: kind === 'cli_agent',
    staleTime: 30_000,
  });

  const detectedList = cliDetectQuery.data?.clis ?? [];
  const activeDetected = detectedList.find((c) => c.engine === form.cliEngine);
  const agyModelHasEffort = form.cliEngine === 'antigravity' && AGY_MODEL_EFFORT_RE.test(form.model.trim());

  const save = useMutation({
    mutationFn: async () => {
      const payload: Partial<UpsertProviderInput> =
        kind === 'cli_agent'
          ? {
              name: form.name.trim(),
              kind: 'cli_agent',
              protocol: 'openai',
              baseUrl: '',
              model: form.model.trim(),
              reasoningEffort:
                !agyModelHasEffort && form.reasoningEffort ? (form.reasoningEffort as ReasoningEffort) : null,
              cliConfig: {
                engine: form.cliEngine,
                binaryPath: form.cliBinaryPath.trim() || undefined,
                extraArgs: provider?.cliConfig?.extraArgs ?? [],
                timeoutSec: Math.max(30, Math.min(1800, Number(form.cliTimeoutSec) || 300)),
              },
            }
          : {
              name: form.name.trim(),
              kind: 'builtin_llm',
              protocol: form.protocol,
              baseUrl: form.baseUrl.trim(),
              model: form.model.trim(),
              temperature: form.temperature,
              maxToolSteps: form.maxToolSteps,
              maxTokens: form.maxTokens,
              reasoningEffort: form.reasoningEffort ? (form.reasoningEffort as ReasoningEffort) : null,
              cliConfig: null,
            };
      if (kind === 'builtin_llm' && form.apiKey.trim()) {
        payload['apiKey'] = form.apiKey.trim();
      }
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

  const canSave =
    Boolean(form.name.trim()) &&
    (kind === 'cli_agent' ? true : Boolean(form.model.trim() && form.baseUrl.trim()));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div
        className="max-h-[90vh] w-[540px] overflow-y-auto rounded-lg border border-[#2a3247] bg-[#141926] p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-3 text-[15px] font-semibold">
          {provider ? tr('Edit Provider', '编辑 Provider') : tr('Add Provider', '新增 Provider')}
        </h3>

        <div className="mb-4 grid grid-cols-2 gap-1.5 rounded-md border border-[#2a3247] bg-[#0f1420] p-1 text-xs">
          <button
            type="button"
            onClick={() => {
              setKind('builtin_llm');
              if (!provider && (form.name === 'Codex CLI' || form.name === 'Antigravity CLI')) {
                setForm((prev) => ({ ...prev, name: '' }));
              }
            }}
            className={`flex items-center justify-center gap-1.5 rounded px-2.5 py-1.5 font-medium transition ${
              kind === 'builtin_llm' ? 'bg-[#243454] text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Cpu className="h-3.5 w-3.5" /> {tr('LLM API', 'LLM API 接口')}
          </button>
          <button
            type="button"
            onClick={() => {
              setKind('cli_agent');
              if (!form.name.trim()) {
                setForm((prev) => ({
                  ...prev,
                  name: prev.cliEngine === 'codex' ? 'Codex CLI' : 'Antigravity CLI',
                }));
              }
            }}
            className={`flex items-center justify-center gap-1.5 rounded px-2.5 py-1.5 font-medium transition ${
              kind === 'cli_agent' ? 'bg-[#243454] text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Terminal className="h-3.5 w-3.5" /> {tr('Local CLI Agent (Codex / AGY)', '本地 CLI Agent (Codex / AGY)')}
          </button>
        </div>

        <div className="space-y-3 text-[13px]">
          {kind === 'cli_agent' ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs text-slate-400">
                  {tr('Name', '名称')}
                  <input
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder={form.cliEngine === 'codex' ? 'Codex CLI' : 'Antigravity CLI'}
                    className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
                  />
                </label>
                <label className="text-xs text-slate-400">
                  {tr('CLI Engine', 'CLI 引擎')}
                  <select
                    value={form.cliEngine}
                    onChange={(e) => {
                      const next = e.target.value as CliAgentEngine;
                      const prevDefault = form.cliEngine === 'codex' ? 'Codex CLI' : 'Antigravity CLI';
                      const nextDefault = next === 'codex' ? 'Codex CLI' : 'Antigravity CLI';
                      setCustomModelMode(false);
                      setForm({
                        ...form,
                        cliEngine: next,
                        model: '',
                        name: !form.name.trim() || form.name === prevDefault ? nextDefault : form.name,
                      });
                    }}
                    className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-2 text-sm text-slate-200"
                  >
                    <option value="antigravity">{CLI_ENGINE_LABELS.antigravity.name}</option>
                    <option value="codex">{CLI_ENGINE_LABELS.codex.name}</option>
                  </select>
                </label>
              </div>

              <div className="rounded-md border border-[#243047] bg-[#0f1420] px-3 py-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-slate-300">
                    {activeDetected?.installed ? (
                      <>
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                        {tr('Detected:', '已检测到：')}{' '}
                        <span className="mono text-emerald-300">{activeDetected.binaryPath}</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-3.5 w-3.5 text-amber-400" />
                        {cliDetectQuery.isFetching
                          ? tr('Detecting local CLI...', '正在检测本机 CLI...')
                          : tr('Not detected in standard PATH', '未在默认 PATH 检测到')}
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => void cliDetectQuery.refetch()}
                    className="flex items-center gap-1 text-[#8db2ff] hover:underline"
                  >
                    <RefreshCw className={`h-3 w-3 ${cliDetectQuery.isFetching ? 'animate-spin' : ''}`} />
                    {tr('Refresh', '重新检测')}
                  </button>
                </div>
                {activeDetected?.version && (
                  <p className="mono mt-1 text-[11px] text-slate-500">{activeDetected.version}</p>
                )}
                {activeDetected && !activeDetected.installed && (
                  <p className="mt-1 text-[11px] text-slate-500">
                    {tr('Install / login hint:', '安装或登录提示：')}{' '}
                    <span className="mono text-slate-400">{CLI_ENGINE_LABELS[form.cliEngine].installHint}</span>
                  </p>
                )}
              </div>

              <div className={agyModelHasEffort ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-2 gap-3'}>
                <label className="text-xs text-slate-400">
                  <span className="flex items-center justify-between">
                    <span>{tr('Model (Optional)', '模型（可选，留空用默认）')}</span>
                    {(activeDetected?.models.length ?? 0) > 0 && (
                      <button
                        type="button"
                        onClick={() => setCustomModelMode((v) => !v)}
                        className="text-[11px] text-[#8db2ff] hover:underline"
                      >
                        {customModelMode ? tr('Choose from list', '从列表选择') : tr('Custom input', '手动输入')}
                      </button>
                    )}
                  </span>
                  {!customModelMode && (activeDetected?.models.length ?? 0) > 0 ? (
                    <select
                      value={form.model}
                      onChange={(e) => {
                        const nextModel = e.target.value;
                        setForm({
                          ...form,
                          model: nextModel,
                          ...(form.cliEngine === 'antigravity' && AGY_MODEL_EFFORT_RE.test(nextModel.trim())
                            ? { reasoningEffort: '' }
                            : {}),
                        });
                      }}
                      className="mono mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2 py-2 text-xs text-slate-200"
                    >
                      <option value="">{tr('CLI default model', '使用 CLI 默认模型')}</option>
                      {form.model && !activeDetected!.models.some((m) => m.id === form.model) && (
                        <option value={form.model}>{form.model}</option>
                      )}
                      {activeDetected!.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label} ({m.id})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      value={form.model}
                      onChange={(e) => setForm({ ...form, model: e.target.value })}
                      placeholder={
                        form.cliEngine === 'codex'
                          ? tr('e.g. gpt-6.3-astra (blank = default)', '如 gpt-6.3-astra（留空用默认）')
                          : tr('e.g. gemini-4-neon-high (blank = default)', '如 gemini-4-neon-high（留空用默认）')
                      }
                      className="mono mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
                    />
                  )}
                  {agyModelHasEffort && (
                    <span className="mt-1 block text-[11px] text-slate-500">
                      {tr(
                        'Thinking level is already encoded in the selected Antigravity model ID; no separate effort flag will be sent.',
                        '当前所选 Antigravity 模型已包含思考等级，无需重复设置推理强度（避免 CLI 冲突）。',
                      )}
                    </span>
                  )}
                </label>
                {!agyModelHasEffort && (
                  <label className="text-xs text-slate-400">
                    {tr('Reasoning Effort (Optional)', '推理强度（可选）')}
                    <select
                      value={form.reasoningEffort}
                      onChange={(e) => setForm({ ...form, reasoningEffort: e.target.value as ReasoningEffort | '' })}
                      className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-2.5 py-2 text-sm text-slate-200"
                    >
                      <option value="">{tr('CLI default', '使用 CLI 默认')}</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                    </select>
                  </label>
                )}
              </div>

              <div className="grid grid-cols-3 gap-3">
                <label className="col-span-2 text-xs text-slate-400">
                  {tr('Binary Path Override (Optional)', '可执行文件路径覆盖（可选）')}
                  <input
                    value={form.cliBinaryPath}
                    onChange={(e) => setForm({ ...form, cliBinaryPath: e.target.value })}
                    placeholder={
                      activeDetected?.binaryPath ??
                      (form.cliEngine === 'codex' ? '/opt/homebrew/bin/codex' : '~/.gemini/bin/agy')
                    }
                    className="mono mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
                  />
                </label>
                <label className="text-xs text-slate-400">
                  {tr('Timeout (sec)', '超时（秒）')}
                  <input
                    type="number"
                    min={30}
                    max={1800}
                    value={form.cliTimeoutSec}
                    onChange={(e) => setForm({ ...form, cliTimeoutSec: Number(e.target.value) })}
                    className="mt-1 w-full rounded-md border border-[#2a3247] bg-[#0f1420] px-3 py-2 text-sm text-slate-200"
                  />
                </label>
              </div>
              <p className="rounded-md border border-[#1f2b45] bg-[#101829] px-3 py-2 text-[11px] text-slate-400">
                {tr(
                  'Reuses your local CLI login in read-only sandbox mode. Full PR reviews automatically delegate the entire PR in a single session.',
                  '直接复用本机 CLI 登录态并在只读沙箱中运行；全量 PR 检视会自动走「整 PR 单次委派」路线，减少多次冷启动。',
                )}
              </p>
            </>
          ) : (
            <>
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
                  <option value="">
                    {tr('Default (omit parameter for maximum gateway compatibility)', '默认（不发送该字段，兼容所有网关）')}
                  </option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                </select>
              </label>
            </>
          )}
        </div>
        {error && <p className="mt-3 text-xs text-red-400">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-slate-200">
            {tr('Cancel', '取消')}
          </button>
          <button
            onClick={() => save.mutate()}
            disabled={save.isPending || !canSave}
            className="rounded-md bg-[#3b62d9] px-4 py-1.5 text-sm text-white hover:bg-[#4a72e8] disabled:opacity-50"
          >
            {save.isPending ? tr('Saving...', '保存中...') : tr('Save', '保存')}
          </button>
        </div>
      </div>
    </div>
  );
}
