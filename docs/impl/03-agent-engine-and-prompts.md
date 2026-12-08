# 03. Agent 引擎、只读代码工具箱与提示词规范

> 本模块 (`packages/server/src/agent/`) 是 DeepViewer 的智能核心。实现 Agent 必须严格遵守工具沙箱边界、双协议（OpenAI / Anthropic）适配细节以及 JSON 结构化校验重试流程。

---

## 1. `AgentProvider` 抽象与注册表 (`agent/types.ts`, `agent/registry.ts`)

```ts
export type AgentTaskInput =
  | { kind: 'pr_summary'; ctx: PrContext; lang: SummaryLang; customPrompt: string }
  | { kind: 'file_explanation'; ctx: PrContext; file: DiffFile; customPrompt: string }
  | { kind: 'pr_review'; ctx: PrContext; targetFiles: DiffFile[]; remoteComments: RemotePrComment[]; customPrompt: string }
  | { kind: 'comment_discuss'; ctx: PrContext; comment: ReviewComment; history: CommentThreadMsg[]; userMessage: string }
  | { kind: 'review_summary'; ctx: PrContext; selectedComments: ReviewComment[]; customPrompt: string };

export interface PrContext {
  prMeta: PrDetailMeta;
  worktreeDir: string;
  bareDir: string;
  baseSha: string;
  mergeBaseSha: string;
  headSha: string;
  diffFiles: DiffFile[];
}

export interface AgentProvider {
  readonly kind: 'builtin_llm' | 'http_agent' | 'cli_agent';
  runTask(
    providerConfig: ResolvedProviderConfig, // 含解密后的 apiKey
    input: AgentTaskInput,
    signal: AbortSignal,
  ): AsyncIterable<AgentInternalEvent>;
}
```
* `registry.ts` 按 `providerConfig.kind` 分发：
  * `'builtin_llm'` → `BuiltinLlmAgentProvider`（v0.1 完整实现）。
  * `'http_agent'` / `'cli_agent'` → 预留占位类，v0.1 调用时抛出清晰的 `NOT_IMPLEMENTED` 提示，保持接口稳定以便 v0.2 无缝接入。

---

## 2. 严格只读 Worktree 工具沙箱 (`agent/tools.ts`)

### 2.1 路径安全守卫（所有涉及文件路径的工具必须先过此函数）
```ts
export function assertSafeWorktreePath(worktreeDir: string, relPath: string): string {
  if (path.isAbsolute(relPath)) throw new Error('Absolute path is not allowed');
  const root = fs.realpathSync(worktreeDir);
  const candidate = path.resolve(root, relPath);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error(`Path traversal denied: ${relPath}`);
  }
  if (fs.existsSync(candidate)) {
    const real = fs.realpathSync(candidate);
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error(`Symlink escape denied: ${relPath}`);
    }
  }
  return candidate;
}
```

### 2.2 暴露给 LLM 的 6 个标准只读工具
所有工具返回字符串结果，单次返回超过 **12,000 字符** 时截断并在末尾附 `[truncated: output exceeded 12000 chars]`，防止撑爆模型上下文。

1. **`read_file`**
   * 参数：`{ path: string, startLine?: number (默认 1), endLine?: number (默认 startLine+199) }`
   * 约束：单次最多返回 300 行；每行带 1-based 行号前缀 `L<n>: <text>`；遇二进制文件（前 8KB 含 `\0`）返回错误提示。
2. **`search_code`**
   * 参数：`{ query: string, glob?: string, isRegex?: boolean (默认 false), maxResults?: number (默认 40) }`
   * 实现：优先检测并使用 `rg --line-number --no-heading --max-count 10 --max-columns 200`（若 `isRegex=false` 加 `--fixed-strings`，若传 `glob` 加 `--glob <glob>`）；若系统未装 `rg`（`ENOENT`），自动降级调用 `git -C <worktreeDir> grep -n -I`（`isRegex=false` 时加 `-F`）。
   * 上限：最多返回 `Math.min(maxResults, 60)` 条匹配，格式 `<relPath>:<line>: <snippet>`。
3. **`list_dir`**
   * 参数：`{ path?: string (默认 "."), depth?: number (默认 2，最大 3) }`
   * 实现：递归列目录，自动跳过 `.git`、`node_modules`、`dist`、`build`、`.venv`、`__pycache__`，最多返回 200 项。
4. **`find_files`**
   * 参数：`{ pattern: string }`（glob 匹配仓库内路径，基于 `git -C <worktreeDir> ls-files` + `minimatch`，最多返回 100 项）。
5. **`git_show_base`**
   * 参数：`{ path: string, startLine?: number, endLine?: number }`
   * 实现：执行 `git -C <bareDir> show <mergeBaseSha>:<relPath>` 读取改动前版本，按 `startLine..endLine`（最多 250 行）加行号返回。
6. **`git_blame`**
   * 参数：`{ path: string, startLine: number, endLine: number }`
   * 约束：`endLine - startLine <= 80`；执行 `git -C <worktreeDir> blame -L <start>,<end> --porcelain <relPath>`，整理为精简格式 `L<n> (<shortSha> <author> <YYYY-MM-DD>): <code>`。

---

## 3. 双协议 LLM Client 与 Agent Loop (`agent/llm-clients/` & `agent/builtin.provider.ts`)

### 3.1 统一内部消息模型
```ts
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: Array<{ id: string; name: string; argumentsJson: string }>;
  toolCallId?: string;
}

export interface LlmStepResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; argumentsJson: string }>;
  usage?: { inputTokens: number; outputTokens: number };
}
```

### 3.2 OpenAI-Compatible Client (`openai.client.ts`)
* 请求地址：`${baseUrl.replace(/\/+$/, '')}/chat/completions`（使用原生 `fetch`，支持 `signal` 中断与 `extraHeaders`）。
* Headers：`Authorization: Bearer ${apiKey}`、`Content-Type: application/json`。
* 支持 `tools`（Function Calling 标准格式）；当无 `tools` 或最终纯文本/JSON 阶段可开启或关闭流式（建议：`comment_discuss` 开启 `stream: true` 推送 `text_delta`，其余结构化 JSON 任务在工具循环期间用非流式或解析 tool_calls，避免兼容网关的流式 tool_call 碎片 bug）。
* 错误处理：非 2xx 时读取响应文本，剥离任何敏感 Header，抛 `LLM_API_ERROR`（附带 HTTP 状态码与上游错误信息）。

### 3.3 Anthropic Client (`anthropic.client.ts`)
* 请求地址：`${baseUrl.replace(/\/+$/, '')}/v1/messages`（若 `baseUrl` 已以 `/v1` 结尾则直接拼 `/messages`）。
* Headers：`x-api-key: ${apiKey}`、`anthropic-version: 2023-06-01`、`Content-Type: application/json`。
* 映射细节（极易踩坑，必须严格实现）：
  * `system` 消息提取到顶层 `system` 字段，不放进 `messages`。
  * `assistant` 带 `toolCalls` 映射为 `content: [{ type: 'text', ... }, { type: 'tool_use', id, name, input }]`。
  * 连续多条 `role: 'tool'` 结果必须**合并为同一条 `role: 'user'` 消息**，其 `content` 为多个 `{ type: 'tool_result', tool_use_id, content }` 块（Anthropic 要求 `user`/`assistant` 严格交替）。

### 3.4 Agent 工具循环与 JSON 修复机制 (`builtin.provider.ts`, `json-repair.ts`)
所有需要结构化 JSON 输出的任务（`pr_summary`, `file_explanation`, `pr_review`）共用核心函数 `runStructuredAgentLoop<T>(opts)`：
1. 维护 `messages: LlmMessage[]`，循环 `step = 0 .. maxToolSteps - 1`：
   * 每次循环开始检查 `signal.aborted`，若已中断立即抛 `TASK_ABORTED`。
   * 调用 LLM Client；累计 `inputTokens` / `outputTokens`。
   * 若返回 `toolCalls.length > 0`：
     * 将 assistant 消息压入 `messages`。
     * 逐个执行只读工具（每个工具调用前推送 SSE `tool_call` 事件，摘要如 `read_file src/auth.ts:1-120`；若工具抛错，将错误文本作为 tool 结果返回给模型，不直接崩掉任务）。
     * 当 `step === maxToolSteps - 1` 仍在调工具时，追加一条 `user` 提示：“工具调用步数已达上限，请立即基于现有信息输出最终 JSON，不要再调用工具”，并传 `tools: []` 做最后一次生成。
   * 若无 `toolCalls`，拿到 `stepResult.content`，跳出工具循环进入 JSON 校验阶段。
2. **JSON 提取与 1 次自动修复 (`json-repair.ts`)**：
   * `extractJson(text)`：优先提取最后一个 ```` ```json ... ``` ```` 代码块；若无代码块则寻找最外层 `{ ... }` 或 `[ ... ]` 子串并 `JSON.parse`。
   * 用目标 `ZodSchema.safeParse(parsed)` 校验。
   * **若解析或 Zod 校验失败**：把具体错误原因（`zodError.issues`）拼成一条追加的 `user` 消息：“你的输出未通过格式校验：<错误详情>。请仅输出符合要求格式的纯 JSON，不要附加任何解释文字”，以 `tools: []` 最多重试 **1 次**；若仍失败则抛 `LLM_API_ERROR`。

---

## 4. 五大 AI 任务编排与默认提示词规范 (`defaults/prompts.ts` & `agent/tasks/`)

### 4.1 任务 1：`pr_summary`（概览摘要 + 建议阅读顺序）
* **输入上下文**：PR 标题、描述、分支、变更文件列表（含 `status`, `additions`, `deletions`, `isNonBusiness`）、以及截断后的核心 Diff 概览（总计不超过 40,000 字符；超长时优先保留非忽略业务文件 Diff，并告知 Agent 可用 `read_file` 补查）。
* **语言注入**：
  * `zh`: 全部使用简体中文（代码标识符保留原文）。
  * `en`: 全部使用英文。
  * `bilingual`: 每个字段先给简体中文，空一行后给对应英文对照。
* **强制输出 JSON Schema**：
  ```json
  {
    "motivation": "string (Markdown，高度概括 PR 动机)",
    "keyChanges": ["string (每条 1-2 句概括一个核心修改点)"],
    "impact": "string (潜在影响范围、兼容性或需重点关注的风险)",
    "readingOrder": [
      { "filePath": "string", "category": "core|adapter|config|test|docs", "reason": "string" }
    ]
  }
  ```
* **后置补全**：如果 AI 漏掉了某些非忽略文件，代码侧自动把遗漏文件按字母顺序追加到 `readingOrder` 末尾（`category` 按 `isNonBusiness` 推断），保证列表完整。

### 4.2 任务 2：`file_explanation`（按文件流式代码导读）
* **编排规则**：
  * 外层由 `ai.routes.ts` 遍历目标文件（跳过 `isIgnored === true` 或 `isBinary === true`，标记 `status='skipped'`），按建议阅读顺序、使用 `p-limit(2)` 并发逐文件执行；**每完成一个文件立即写入 SQLite `file_explanations` 并推送 `file_explanation` SSE 事件**，确保返回页面不丢失。
  * 若前端未传 `force: true`，已存在 `status='completed'` 缓存的文件直接跳过，只跑未完成/失败文件；支持传入 `filePaths: string[]` 仅重跑指定单文件。
* **默认粒度提示词 (`DEFAULT_EXPLAIN_GRANULARITY_PROMPT`)**：
  > 1. 若当前文件标记为【非业务代码（测试/文档/配置/构建脚本）】，采用**文件级粒度**：仅输出 1 个 `granularity: "file"` 的块（`startLine: null, endLine: null`），简明概括该文件修改了什么以及与本次 PR 的关系，不要逐行展开。
  > 2. 若当前文件为【业务代码】，采用**语义修改块粒度**：将 Diff 拆分为若干逻辑意图单元（参考 3~10 行一段，按逻辑完整度灵活调整，不要机械按行数硬切），每块说明“改了什么 (`content`)”和“为什么这么改/在业务中的意义 (`meaning`)”。
  > 3. 如有需要理解调用方或数据结构定义，请主动使用 `read_file` / `search_code` 查证后再解释，禁止猜测不存在的上下文。
* **强制输出 JSON Schema**：
  ```json
  {
    "granularityMode": "file | chunk",
    "blocks": [
      {
        "granularity": "file | chunk",
        "side": "RIGHT | LEFT",
        "startLine": 12,
        "endLine": 20,
        "title": "简短小标题（15字内）",
        "content": "修改内容的精确描述",
        "meaning": "该修改在业务/架构上的目的与意义"
      }
    ]
  }
  ```

### 4.3 任务 3：`pr_review`（全仓上下文深度代码检视）
* **编排规则**：
  * 允许传入 `filePaths?: string[]`（默认审查全部非忽略且非二进制文件）。
  * 单个文件过多（如 > 15 个业务文件）时，按模块/目录自动分批（每批 Diff <= 35,000 字符）执行，每批结束后立即经过 `validateAndClampAnchor` 校验行号，写入 SQLite（**`selected_for_publish` 强制为 `0`**）并实时通过 SSE 推送每条 `review_comment`。
  * 输入中显式附带每个文件的 `legalLeftLines` / `legalRightLines` 范围提示，以及 `remoteComments`（明确指示“以下问题已在 PR 中讨论过，除非有全新发现否则不要重复提出”）。
* **默认检视提示词 (`DEFAULT_REVIEW_PROMPT`)**：
  > 你是一位严谨的资深代码评审专家。请结合 PR Diff 与本地代码库工具（`read_file`、`search_code`、`git_show_base`、`git_blame`）进行跨文件核查。
  > 重点排查：逻辑 Bug 与边界条件遗漏、调用方契约破坏、并发/竞态/资源泄漏、安全漏洞、错误处理缺失、性能退化与明显的设计坏味道。
  > 原则：**宁缺毋滥**，只提出经过跨文件证据核实的真实问题；不要吹毛求疵代码格式（交给 linter）；行号必须严格取自 Diff 合法行。
* **强制输出 JSON Schema**：
  ```json
  {
    "comments": [
      {
        "filePath": "string",
        "side": "RIGHT | LEFT",
        "startLine": 42,
        "endLine": 48,
        "severity": "blocker | bug | suggestion | nitpick | question",
        "title": "一句话结论",
        "body": "Markdown 正文：包含问题描述、跨文件证据与具体修改建议（可用 ```suggestion 代码块）"
      }
    ]
  }
  ```

### 4.4 任务 4：`comment_discuss`（单条检视意见多轮讨论抽屉）
* **上下文**：当前 `ReviewComment` 全文 + 对应文件 Diff 片段 + 历史 `comment_threads` 对话 + 用户最新提问；**保留全部 6 个只读 Worktree 工具**（用户质疑“上游其实已经校验了”时，Agent 可以现场去搜调用方并认错或举证）。
* **回复能力**：支持流式 `text_delta` 推送自然语言回答；若对话得出修改该条意见的结论，鼓励模型在回复末尾附带可选标记块：
  ````markdown
  <suggested_revision>
  {"title": "修订后的标题", "body": "修订后的完整意见正文"}
  </suggested_revision>
  ````
  后端解析出 `suggestedRevision` 字段落库，前端据此渲染「一键更新到检视意见」按钮。

### 4.5 任务 5：`review_summary`（总结所有已勾选意见）
* 输入：PR 标题 + 当前所有 `selectedForPublish === true` 的检视意见（标题、文件、行号、严重级别、正文）。
* 输出：一段简明、礼貌、结构化的 Markdown Review 总评（可直接贴到 GitHub Review Body），后端同时保存到 `review_drafts.summary_body`。
