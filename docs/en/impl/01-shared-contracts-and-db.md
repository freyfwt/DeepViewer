# 01. Shared Data Contracts (`@deepviewer/shared`) and SQLite Data Layer Specification

> All backend API inputs/outputs, SSE events, and frontend state MUST directly import the Zod schemas and TypeScript types exported by `@deepviewer/shared`. Duplicating or manually redefining these structures separately in the frontend or backend is strictly prohibited.

---

## 1. Complete `@deepviewer/shared` Schema Definitions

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
  cacheDir: z.string().nullable(),                    // User-specified Managed Git Cache Directory; null means unconfigured
  cacheRetentionDays: z.number().int().min(1).max(365).default(14),
  githubAuthMode: GithubAuthModeSchema.default('none'),
  hasGithubPat: z.boolean().default(false),           // API returns boolean only; never returns plaintext PAT
  defaultSummaryLang: SummaryLangSchema.default('zh'),
  defaultExplainProviderId: z.string().nullable().default(null),
  defaultReviewProviderId: z.string().nullable().default(null),
  ignorePatterns: z.array(z.string()),                // List of minimatch globs
  nonBusinessPatterns: z.array(z.string()),           // Globs for identifying non-business files (tests/docs/config)
  prompts: PromptsConfigSchema,
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const UpdateSettingsInputSchema = AppSettingsSchema.omit({
  hasGithubPat: true,
}).partial().extend({
  githubPat: z.string().optional(), // Passed on write only; passing empty string "" clears the PAT
});
```

### 1.2 `schemas/provider.ts`
```ts
import { z } from 'zod';

export const AgentProviderKindSchema = z.enum([
  'builtin_llm',  // Primary implementation for v0.1
  'http_agent',   // Reserved for v0.2
  'cli_agent',    // Reserved for v0.2
]);

export const LlmProtocolSchema = z.enum(['openai', 'anthropic']);

export const AgentProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  kind: AgentProviderKindSchema,
  protocol: LlmProtocolSchema.default('openai'),
  baseUrl: z.string().url(),                          // e.g., https://api.openai.com/v1
  model: z.string().min(1),
  hasApiKey: z.boolean(),                             // API never returns plaintext apiKey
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
  apiKey: z.string().optional(),                      // Required on create (for Ollama, pass "ollama"); omit on edit to keep existing value
  temperature: z.number().min(0).max(2).default(0.2),
  maxToolSteps: z.number().int().min(1).max(60).default(25),
  maxTokens: z.number().int().min(512).max(65536).default(8192),
  extraHeaders: z.record(z.string()).default({}),
});
```

### 1.3 `schemas/repo.ts`
```ts
import { z } from 'zod';

export const GitHostSchema = z.enum(['github']); // v0.1 supports GitHub only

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
  // Local state overlay fields (from SQLite)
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
  id: z.string(),                // Local DB pr_id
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
  content: z.string(),               // Excludes leading +/-/space character and trailing \n
  oldLine: z.number().int().nullable(),
  newLine: z.number().int().nullable(),
});

export const DiffHunkSchema = z.object({
  index: z.number().int(),
  header: z.string(),                // Verbatim @@ -a,b +c,d @@ ...
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
  hunkHash: z.string(),              // First 16 characters of sha256(header + lines)
  lines: z.array(DiffLineSchema),
});

export const DiffFileSchema = z.object({
  path: z.string(),                  // New path (old path for deleted files)
  oldPath: z.string().nullable(),    // Old path when renamed
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  isBinary: z.boolean(),
  isIgnored: z.boolean(),            // Whether it matches ignorePatterns
  isNonBusiness: z.boolean(),        // Whether it matches nonBusinessPatterns (tests/docs, etc.)
  fileBlobSha: z.string(),           // git rev-parse <head>:<path>, or base sha when deleted
  fileHunkHash: z.string(),          // First 16 characters of sha256 over all concatenated hunkHashes of this file
  additions: z.number().int(),
  deletions: z.number().int(),
  hunks: z.array(DiffHunkSchema),
  legalLeftLines: z.array(z.number().int()),   // Legal GitHub API LEFT line numbers (ascending)
  legalRightLines: z.array(z.number().int()),  // Legal GitHub API RIGHT line numbers (ascending)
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
  motivation: z.string(),              // PR motivation
  keyChanges: z.array(z.string()),     // Key changes (list)
  impact: z.string(),                  // Impact scope and risk notes
  readingOrder: z.array(ReadingOrderItemSchema),
  createdAt: z.string(),
});

export const ExplanationBlockSchema = z.object({
  id: z.string(),
  granularity: z.enum(['file', 'chunk']),
  side: DiffSideSchema,                // Defaults to 'RIGHT' for file-level blocks
  startLine: z.number().int().nullable(), // null for file-level blocks
  endLine: z.number().int().nullable(),
  title: z.string(),
  content: z.string(),                 // Markdown: what was changed
  meaning: z.string(),                 // Markdown: why it was changed / business rationale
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
  anchorType: z.enum(['line', 'file']), // Line-level comment or downgraded file-level comment
  side: DiffSideSchema,
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  severity: CommentSeveritySchema,
  source: z.enum(['ai', 'manual']),
  title: z.string(),
  body: z.string(),
  selectedForPublish: z.boolean(),      // Strictly defaults to false!
  isOutdated: z.boolean(),
  lineAdjustedNote: z.string().nullable(), // Explanation recorded if adjusted by Line Number Correction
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
  summaryBody: z.string().optional(), // Allowed to be an empty string or omitted!
  commentIds: z.array(z.string()),    // Allowed to be an empty array (summary-only review), or publish selected line comments only
});
```

```ts
// schemas/sse.ts — Unified event union type for all SSE streams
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

### 1.7 Default Rules and Utility Functions

* **`packages/shared/src/defaults/ignore.ts`**:
  * `DEFAULT_IGNORE_PATTERNS`:
    `['**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/Cargo.lock', '**/go.sum', '**/poetry.lock', '**/*.min.js', '**/*.min.css', '**/*.map', '**/dist/**', '**/build/**', '**/*.pb.go', '**/*_pb2.py', '**/*.snap', '**/*.svg', '**/*.png', '**/*.jpg', '**/*.jpeg', '**/*.gif', '**/*.ico', '**/*.pdf']`
  * `DEFAULT_NON_BUSINESS_PATTERNS` (matching files default to a concise file-level walkthrough):
    `['**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/tests/**', '**/test/**', '**/*.md', '**/*.mdx', '**/docs/**', '**/.github/**', '**/*.json', '**/*.yaml', '**/*.yml', '**/*.toml', '**/Dockerfile*', '**/Makefile']`
* **`packages/shared/src/utils/pr-url.ts`**:
  * `parsePrReference(input: string, fallbackRepo?: { owner: string; repo: string }): { host: 'github'; owner: string; repo: string; prNumber: number } | null`
  * Supports 3 input formats:
    1. Full URL: `https://github.com/owner/repo/pull/123` (trailing `/files`, `/commits`, query strings, or hashes are allowed)
    2. Shorthand: `owner/repo#123`
    3. Plain number or `#123` (resolved as a PR number in `fallbackRepo` when `fallbackRepo` is provided)

---

## 2. SQLite Database Schema and Migration Specification (`packages/server/src/db/`)

### 2.1 Database Connection and Initialization (`client.ts` & `migrate.ts`)
* Open `<appDataDir>/deepviewer.db` and immediately execute the following PRAGMAs on startup:
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  ```
* `migrate.ts` idempotently executes `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` at server startup (no separate external CLI migration step is required, ensuring zero-setup usability out of the box).

### 2.2 Complete DDL (All Table and Column Names Strictly Enforced)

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
  api_key_enc TEXT,                   -- AES-256-GCM ciphertext (base64)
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
  head_sha TEXT NOT NULL,             -- Latest known remote head_sha
  base_sha TEXT NOT NULL,
  worktree_head_sha TEXT,             -- SHA currently checked out in the local worktree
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

### 2.3 Local Encryption (`crypto.ts`) and Key DAO Rules
1. **`crypto.ts`**: Uses Node's built-in `node:crypto` with `aes-256-gcm`. On first startup, a key is generated via `randomBytes(32)` and written to `<appDataDir>/.secret.key` (mode `0o600`). Ciphertext format: `iv(12B):tag(16B):ciphertext` concatenated and Base64-encoded.
2. **Hard Rule — Unchecked by Default**: Any method in `comments.repo.ts` that inserts review comments with `source='ai'` **MUST hardcode `selectedForPublish = false`** and must never accept `true` from upstream callers.
3. **Incremental Walkthrough Cache Reuse**: `explanations.repo.ts` provides `inheritUnchangedExplanations(prId, newHeadSha, diffFiles)`: iterates over each file in the new diff; if a historical record under the same `pr_id` exists with an exact match on `file_path + file_blob_sha + file_hunk_hash` and `status='completed'`, it clones a record pointing to `newHeadSha`, avoiding redundant model invocations.
4. **Outdated Comment Marking**: `comments.repo.ts` provides `reconcileCommentsOnNewCommit(prId, oldHeadSha, newHeadSha, diffFiles)`: migrates unpublished review comments (`published_review_id IS NULL`) to `newHeadSha`; if a comment's `(filePath, side, startLine, endLine)` is no longer within the legal line set of the new diff, it sets `is_outdated = 1` and `selected_for_publish = 0`.
