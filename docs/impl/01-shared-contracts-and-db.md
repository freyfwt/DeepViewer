# 01. 共享数据契约（`@deepviewer/shared`）与 SQLite 数据层规范

> 所有后端接口输入/输出、SSE 事件与前端状态都必须直接引用 `@deepviewer/shared` 导出的 Zod Schema 与 TypeScript 类型，严禁在前后端各自重复手写结构。

---

## 1. `@deepviewer/shared` 完整 Schema 定义

### 1.1 `schemas/settings.ts`
```ts
import { z } from 'zod';

export const SummaryLangSchema = z.enum(['zh', 'en', 'bilingual']);
export type SummaryLang = z.infer<typeof SummaryLangSchema>;

export const GithubAuthModeSchema = z.enum(['pat', 'gh_cli', 'none']);

export const PromptsConfigSchema = z.object({
  summaryPrompt: z.string().min(1),
  explainGranularityPrompt: z.string().min(1),
  reviewPrompt: z.string().min(1),
  reviewSummaryPrompt: z.string().min(1),
});

export const AppSettingsSchema = z.object({
  cacheDir: z.string().nullable(),                    // 用户指定的托管 Git 缓存目录，null 表示未配置
  cacheRetentionDays: z.number().int().min(1).max(365).default(14),
  githubAuthMode: GithubAuthModeSchema.default('none'),
  hasGithubPat: z.boolean().default(false),           // 接口只返回布尔值，永不回传明文 PAT
  defaultSummaryLang: SummaryLangSchema.default('zh'),
  defaultExplainProviderId: z.string().nullable().default(null),
  defaultReviewProviderId: z.string().nullable().default(null),
  ignorePatterns: z.array(z.string()),                // minimatch glob 列表
  nonBusinessPatterns: z.array(z.string()),           // 判定“非业务代码（测试/文档/配置）”的 glob
  prompts: PromptsConfigSchema,
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const UpdateSettingsInputSchema = AppSettingsSchema.omit({
  hasGithubPat: true,
}).partial().extend({
  githubPat: z.string().optional(), // 仅写入时传入；传空字符串 "" 表示清除 PAT
});
```

### 1.2 `schemas/provider.ts`
```ts
import { z } from 'zod';

export const AgentProviderKindSchema = z.enum([
  'builtin_llm',  // v0.1 主力实现
  'http_agent',   // v0.2 预留
  'cli_agent',    // v0.2 预留
]);

export const LlmProtocolSchema = z.enum(['openai', 'anthropic']);

export const AgentProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  kind: AgentProviderKindSchema,
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().url(),                          // 如 https://api.openai.com/v1
  model: z.string().min(1),
  hasApiKey: z.boolean(),                             // 接口永不回传明文 apiKey
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(65536).default(8192),
  extraHeaders: z.record(z.string()).default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const UpsertProviderInputSchema = z.object({
  name: z.string().min(1),
  kind: AgentProviderKindSchema.default('builtin_llm'),
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().url(),
  model: z.string().min(1),
  apiKey: z.string().optional(),                      // 新建时必填（Ollama 可传 "ollama"）；编辑不传则保留旧值
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(65536).default(8192),
  extraHeaders: z.record(z.string()).default({}),
});
```

### 1.3 `schemas/repo.ts`
```ts
import { z } from 'zod';

export const GitHostSchema = z.enum(['github']); // v0.1 仅 github

export const WatchedRepoSchema = z.object({
  id: z.string(),
  host: GitHostSchema,
  owner: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  isPrivate: z.boolean(),
  lastSyncedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const PrListItemSchema = z.object({
  prNumber: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed', 'merged']),
  isDraft: z.boolean(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  headRef: z.string(),
  baseRef: z.string(),
  headSha: z.string(),
  baseSha: z.string(),
  url: z.string().url(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // 本地状态叠加字段（来自 SQLite）
  localStatus: z.object({
    hasSummary: z.boolean(),
    hasExplanation: z.boolean(),
    pendingCommentCount: z.number().int(),
    selectedCommentCount: z.number().int(),
    cachedHeadSha: z.string().nullable(),
    hasNewCommits: z.boolean(), // cachedHeadSha !== null && cachedHeadSha !== headSha
  }),
});

export const PrDetailMetaSchema = PrListItemSchema.extend({
  id: z.string(),                // 本地 DB pr_id
  repoId: z.string(),
  body: z.string(),
  commitsCount: z.number().int(),
  changedFilesCount: z.number().int(),
  additions: z.number().int(),
  deletions: z.number().int(),
  worktreeReady: z.boolean(),
  worktreeHeadSha: z.string().nullable(),
});
```

### 1.4 `schemas/diff.ts`
```ts
import { z } from 'zod';

export const DiffSideSchema = z.enum(['LEFT', 'RIGHT']);
export type DiffSide = z.infer<typeof DiffSideSchema>;

export const DiffLineSchema = z.object({
  type: z.enum(['context', 'add', 'delete']),
  content: z.string(),               // 不含首字符 +/-/空格 与行尾 \n
  oldLine: z.number().int().nullable(),
  newLine: z.number().int().nullable(),
});

export const DiffHunkSchema = z.object({
  index: z.number().int(),
  header: z.string(),                // 原样 @@ -a,b +c,d @@ ...
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
  hunkHash: z.string(),              // sha256(header + lines) 前 16 位
  lines: z.array(DiffLineSchema),
});

export const DiffFileSchema = z.object({
  path: z.string(),                  // 新路径（删除文件时为旧路径）
  oldPath: z.string().nullable(),    // 重命名时的旧路径
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  isBinary: z.boolean(),
  isIgnored: z.boolean(),            // 是否命中 ignorePatterns
  isNonBusiness: z.boolean(),        // 是否命中 nonBusinessPatterns（测试/文档等）
  fileBlobSha: z.string(),           // git rev-parse <head>:<path> 或 deleted 时的 base sha
  fileHunkHash: z.string(),          // 该文件所有 hunkHash 拼接后的 sha256 前 16 位
  additions: z.number().int(),
  deletions: z.number().int(),
  hunks: z.array(DiffHunkSchema),
  legalLeftLines: z.array(z.number().int()),   // GitHub API 合法 LEFT 行号集合（升序）
  legalRightLines: z.array(z.number().int()),  // GitHub API 合法 RIGHT 行号集合（升序）
});
```

### 1.5 `schemas/analysis.ts`
```ts
import { z } from 'zod';
import { DiffSideSchema } from './diff.js';
import { SummaryLangSchema } from './settings.js';

export const ReadingOrderItemSchema = z.object({
  filePath: z.string(),
  category: z.enum(['core', 'adapter', 'config', 'test', 'docs']),
  reason: z.string(),
});

export const PrSummarySchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  lang: SummaryLangSchema,
  motivation: z.string(),              // PR 动机
  keyChanges: z.array(z.string()),     // 核心修改点（列表）
  impact: z.string(),                  // 影响范围与风险提示
  readingOrder: z.array(ReadingOrderItemSchema),
  createdAt: z.string(),
});

export const ExplanationBlockSchema = z.object({
  id: z.string(),
  granularity: z.enum(['file', 'chunk']),
  side: DiffSideSchema,                // file 级默认 'RIGHT'
  startLine: z.number().int().nullable(), // file 级为 null
  endLine: z.number().int().nullable(),
  title: z.string(),
  content: z.string(),                 // Markdown：做了什么
  meaning: z.string(),                 // Markdown：为什么这么改 / 业务意义
});

export const FileExplanationSchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  filePath: z.string(),
  fileBlobSha: z.string(),
  fileHunkHash: z.string(),
  granularityMode: z.enum(['file', 'chunk']),
  blocks: z.array(ExplanationBlockSchema),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
  errorMessage: z.string().nullable(),
  updatedAt: z.string(),
});
```

### 1.6 `schemas/comment.ts` & `schemas/sse.ts`
```ts
// schemas/comment.ts
import { z } from 'zod';
import { DiffSideSchema } from './diff.js';

export const CommentSeveritySchema = z.enum([
  'blocker', 'bug', 'suggestion', 'nitpick', 'question',
]);

export const ReviewCommentSchema = z.object({
  id: z.string(),
  prId: z.string(),
  headSha: z.string(),
  filePath: z.string(),
  anchorType: z.enum(['line', 'file']), // 行级评论 或 降级后的文件级评论
  side: DiffSideSchema,
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  severity: CommentSeveritySchema,
  source: z.enum(['ai', 'manual']),
  title: z.string(),
  body: z.string(),
  selectedForPublish: z.boolean(),      // 强制默认 false！
  isOutdated: z.boolean(),
  lineAdjustedNote: z.string().nullable(), // 若经行号纠偏器微调，记录说明
  publishedReviewId: z.string().nullable(),
  threadCount: z.number().int().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const RemotePrCommentSchema = z.object({
  id: z.number().int(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  filePath: z.string().nullable(),
  side: DiffSideSchema.nullable(),
  line: z.number().int().nullable(),
  body: z.string(),
  createdAt: z.string(),
  htmlUrl: z.string().url(),
});

export const CommentThreadMsgSchema = z.object({
  id: z.string(),
  commentId: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  suggestedRevision: z.object({ title: z.string(), body: z.string() }).nullable(),
  toolTraces: z.array(z.object({ tool: z.string(), summary: z.string() })),
  createdAt: z.string(),
});

export const PublishReviewInputSchema = z.object({
  event: z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES', 'PENDING_DRAFT']),
  summaryBody: z.string().optional(), // 允许为空字符串或不传！
  commentIds: z.array(z.string()),    // 允许空数组（仅发总评），或仅发选中的行评论
});
```

```ts
// schemas/sse.ts — 所有 SSE 流统一事件联合类型
export type SseEvent =
  | { type: 'task_started'; taskId: string; kind: string }
  | { type: 'progress'; taskId: string; stage: string; current: number; total: number; message: string }
  | { type: 'tool_call'; taskId: string; tool: string; summary: string }
  | { type: 'text_delta'; taskId: string; delta: string }
  | { type: 'file_explanation'; taskId: string; explanation: FileExplanation }
  | { type: 'review_comment'; taskId: string; comment: ReviewComment }
  | { type: 'pr_summary'; taskId: string; summary: PrSummary }
  | { type: 'discussion_message'; taskId: string; message: CommentThreadMsg }
  | { type: 'review_summary'; taskId: string; summaryBody: string }
  | { type: 'done'; taskId: string; stats?: { inputTokens?: number; outputTokens?: number } }
  | { type: 'error'; taskId: string; code: string; message: string };
```

### 1.7 默认规则与工具函数

* **`packages/shared/src/defaults/ignore.ts`**:
  * `DEFAULT_IGNORE_PATTERNS`:
    `['**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/Cargo.lock', '**/go.sum', '**/poetry.lock', '**/*.min.js', '**/*.min.css', '**/*.map', '**/dist/**', '**/build/**', '**/*.pb.go', '**/*_pb2.py', '**/*.snap', '**/*.svg', '**/*.png', '**/*.jpg', '**/*.jpeg', '**/*.gif', '**/*.ico', '**/*.pdf']`
  * `DEFAULT_NON_BUSINESS_PATTERNS`（命中即默认走文件级简明导读）：
    `['**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/tests/**', '**/test/**', '**/*.md', '**/*.mdx', '**/docs/**', '**/.github/**', '**/*.json', '**/*.yaml', '**/*.yml', '**/*.toml', '**/Dockerfile*', '**/Makefile']`
* **`packages/shared/src/utils/pr-url.ts`**:
  * `parsePrReference(input: string, fallbackRepo?: { owner: string; repo: string }): { host: 'github'; owner: string; repo: string; prNumber: number } | null`
  * 支持 3 种输入格式：
    1. 完整 URL：`https://github.com/owner/repo/pull/123`（允许末尾带 `/files`、`/commits`、query 或 hash）
    2. 简写：`owner/repo#123`
    3. 纯数字或 `#123`（当 `fallbackRepo` 存在时解析为该仓库的 PR 号）

---

## 2. SQLite 数据库 Schema 与迁移规范 (`packages/server/src/db/`)

### 2.1 数据库连接与初始化 (`client.ts` & `migrate.ts`)
* 打开 `<appDataDir>/deepviewer.db`，启动后立即执行 PRAGMA：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  ```
* `migrate.ts` 在服务启动时幂等执行 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`（无需额外跑外部 CLI 迁移，保证用户下载即开即用）。

### 2.2 完整 DDL（所有表名/列名严格一致）

```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- 'builtin_llm' | 'http_agent' | 'cli_agent'
  protocol TEXT NOT NULL,             -- 'openai' | 'anthropic'
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  api_key_enc TEXT,                   -- AES-256-GCM 密文 (base64)
  temperature REAL NOT NULL DEFAULT 0.2,
  max_tool_steps INTEGER NOT NULL DEFAULT 25,
  max_tokens INTEGER NOT NULL DEFAULT 8192,
  extra_headers_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watched_repos (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL DEFAULT 'github',
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  is_private INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(host, owner, repo)
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES watched_repos(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  is_draft INTEGER NOT NULL DEFAULT 0,
  author TEXT NOT NULL,
  author_avatar_url TEXT,
  head_ref TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  head_sha TEXT NOT NULL,             -- 远端最新已知 head_sha
  base_sha TEXT NOT NULL,
  worktree_head_sha TEXT,             -- 本地 worktree 当前检出的 sha
  commits_count INTEGER NOT NULL DEFAULT 0,
  changed_files_count INTEGER NOT NULL DEFAULT 0,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, pr_number)
);

CREATE TABLE IF NOT EXISTS pr_summaries (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL,
  lang TEXT NOT NULL,                 -- 'zh' | 'en' | 'bilingual'
  motivation TEXT NOT NULL,
  key_changes_json TEXT NOT NULL,
  impact TEXT NOT NULL,
  reading_order_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(pr_id, head_sha, lang)
);

CREATE TABLE IF NOT EXISTS file_explanations (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_blob_sha TEXT NOT NULL,
  file_hunk_hash TEXT NOT NULL,
  granularity_mode TEXT NOT NULL,     -- 'file' | 'chunk'
  blocks_json TEXT NOT NULL,
  status TEXT NOT NULL,               -- 'pending'|'running'|'completed'|'failed'|'skipped'
  error_message TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(pr_id, head_sha, file_path)
);
CREATE INDEX IF NOT EXISTS idx_file_exp_reuse
  ON file_explanations(pr_id, file_path, file_blob_sha, file_hunk_hash);

CREATE TABLE IF NOT EXISTS review_comments (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL,
  file_path TEXT NOT NULL,
  anchor_type TEXT NOT NULL,          -- 'line' | 'file'
  side TEXT NOT NULL,                 -- 'LEFT' | 'RIGHT'
  start_line INTEGER,
  end_line INTEGER,
  severity TEXT NOT NULL,
  source TEXT NOT NULL,               -- 'ai' | 'manual'
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  selected_for_publish INTEGER NOT NULL DEFAULT 0,
  is_outdated INTEGER NOT NULL DEFAULT 0,
  line_adjusted_note TEXT,
  published_review_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_comments_pr ON review_comments(pr_id, head_sha);

CREATE TABLE IF NOT EXISTS comment_threads (
  id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL REFERENCES review_comments(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                 -- 'user' | 'assistant'
  content TEXT NOT NULL,
  suggested_revision_json TEXT,
  tool_traces_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS review_drafts (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL,
  summary_body TEXT NOT NULL DEFAULT '',
  event_type TEXT,
  github_review_id TEXT,
  published_at TEXT,
  updated_at TEXT NOT NULL
);
```

### 2.3 本地加密 (`crypto.ts`) 与 DAO 关键规则
1. **`crypto.ts`**：使用 Node 内置 `node:crypto` 的 `aes-256-gcm`；密钥首次启动时用 `randomBytes(32)` 写入 `<appDataDir>/.secret.key`（权限 `0o600`）。密文格式：`iv(12B):tag(16B):ciphertext` 拼接后转 Base64。
2. **默认不勾选铁律**：`comments.repo.ts` 中任何插入 `source='ai'` 检视意见的方法，**必须硬编码 `selectedForPublish = false`**，禁止接受上游传入 `true`。
3. **导读增量缓存复用**：`explanations.repo.ts` 提供 `inheritUnchangedExplanations(prId, newHeadSha, diffFiles)`：遍历新 Diff 中每个文件，若在同 `pr_id` 历史记录中存在 `file_path + file_blob_sha + file_hunk_hash` 完全一致且 `status='completed'` 的记录，则复制一条指向 `newHeadSha` 的记录，免去重复调模型。
4. **过期意见标记**：`comments.repo.ts` 提供 `reconcileCommentsOnNewCommit(prId, oldHeadSha, newHeadSha, diffFiles)`：对 `published_review_id IS NULL` 的未发布意见迁移到 `newHeadSha`，若其 `(filePath, side, startLine, endLine)` 已不在新 Diff 的合法行集合内，则置 `is_outdated = 1` 且 `selected_for_publish = 0`。
