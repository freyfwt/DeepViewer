import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';

/** 表名/列名严格 snake_case，属性名 camelCase（由 Drizzle 映射） */
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const agentProviders = sqliteTable('agent_providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(), // 'builtin_llm' | 'http_agent' | 'cli_agent'
  protocol: text('protocol').notNull(), // 'openai' | 'anthropic'
  baseUrl: text('base_url').notNull(),
  model: text('model').notNull(),
  apiKeyEnc: text('api_key_enc'), // AES-256-GCM 密文 (base64)
  temperature: real('temperature').notNull().default(0.2),
  maxToolSteps: integer('max_tool_steps').notNull().default(25),
  maxTokens: integer('max_tokens').notNull().default(65536),
  reasoningEffort: text('reasoning_effort'),
  extraHeadersJson: text('extra_headers_json').notNull().default('{}'),
  cliConfigJson: text('cli_config_json'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const watchedRepos = sqliteTable('watched_repos', {
  id: text('id').primaryKey(),
  host: text('host').notNull().default('github'),
  owner: text('owner').notNull(),
  repo: text('repo').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  isPrivate: integer('is_private', { mode: 'boolean' }).notNull().default(false),
  lastSyncedAt: text('last_synced_at'),
  createdAt: text('created_at').notNull(),
});

export const pullRequests = sqliteTable('pull_requests', {
  id: text('id').primaryKey(),
  repoId: text('repo_id')
    .notNull()
    .references(() => watchedRepos.id, { onDelete: 'cascade' }),
  prNumber: integer('pr_number').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull().default(''),
  state: text('state').notNull(),
  isDraft: integer('is_draft', { mode: 'boolean' }).notNull().default(false),
  author: text('author').notNull(),
  authorAvatarUrl: text('author_avatar_url'),
  headRef: text('head_ref').notNull(),
  baseRef: text('base_ref').notNull(),
  headSha: text('head_sha').notNull(), // 远端最新已知 head_sha
  baseSha: text('base_sha').notNull(),
  worktreeHeadSha: text('worktree_head_sha'), // 本地 worktree 当前检出的 sha
  commitsCount: integer('commits_count').notNull().default(0),
  changedFilesCount: integer('changed_files_count').notNull().default(0),
  additions: integer('additions').notNull().default(0),
  deletions: integer('deletions').notNull().default(0),
  url: text('url').notNull(),
  // created_at / updated_at 存 GitHub PR 的创建与最后更新时间（ISO 字符串）
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const prSummaries = sqliteTable('pr_summaries', {
  id: text('id').primaryKey(),
  prId: text('pr_id')
    .notNull()
    .references(() => pullRequests.id, { onDelete: 'cascade' }),
  headSha: text('head_sha').notNull(),
  lang: text('lang').notNull(), // 'zh' | 'en'
  motivation: text('motivation').notNull(),
  keyChangesJson: text('key_changes_json').notNull(),
  impact: text('impact').notNull(),
  readingOrderJson: text('reading_order_json').notNull(),
  createdAt: text('created_at').notNull(),
});

export const fileExplanations = sqliteTable('file_explanations', {
  id: text('id').primaryKey(),
  prId: text('pr_id')
    .notNull()
    .references(() => pullRequests.id, { onDelete: 'cascade' }),
  headSha: text('head_sha').notNull(),
  filePath: text('file_path').notNull(),
  fileBlobSha: text('file_blob_sha').notNull(),
  fileHunkHash: text('file_hunk_hash').notNull(),
  granularityMode: text('granularity_mode').notNull(), // 'file' | 'chunk'
  blocksJson: text('blocks_json').notNull(),
  status: text('status').notNull(), // 'pending'|'running'|'completed'|'failed'|'skipped'
  errorMessage: text('error_message'),
  updatedAt: text('updated_at').notNull(),
});

export const fileReviews = sqliteTable('file_reviews', {
  id: text('id').primaryKey(),
  prId: text('pr_id')
    .notNull()
    .references(() => pullRequests.id, { onDelete: 'cascade' }),
  headSha: text('head_sha').notNull(),
  filePath: text('file_path').notNull(),
  fileBlobSha: text('file_blob_sha').notNull(),
  fileHunkHash: text('file_hunk_hash').notNull(),
  status: text('status').notNull(), // 'pending'|'running'|'completed'|'failed'|'skipped'
  commentCount: integer('comment_count').notNull().default(0),
  model: text('model'),
  errorMessage: text('error_message'),
  traceJson: text('trace_json'),
  tier: text('tier'),
  triageReason: text('triage_reason'),
  updatedAt: text('updated_at').notNull(),
});

export const reviewComments = sqliteTable('review_comments', {
  id: text('id').primaryKey(),
  prId: text('pr_id')
    .notNull()
    .references(() => pullRequests.id, { onDelete: 'cascade' }),
  headSha: text('head_sha').notNull(),
  filePath: text('file_path').notNull(),
  anchorType: text('anchor_type').notNull(), // 'line' | 'file'
  side: text('side').notNull(), // 'LEFT' | 'RIGHT'
  startLine: integer('start_line'),
  endLine: integer('end_line'),
  severity: text('severity').notNull(),
  source: text('source').notNull(), // 'ai' | 'manual'
  title: text('title').notNull(),
  body: text('body').notNull(),
  selectedForPublish: integer('selected_for_publish', { mode: 'boolean' })
    .notNull()
    .default(false),
  isOutdated: integer('is_outdated', { mode: 'boolean' }).notNull().default(false),
  lineAdjustedNote: text('line_adjusted_note'),
  publishedReviewId: text('published_review_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const commentThreads = sqliteTable('comment_threads', {
  id: text('id').primaryKey(),
  commentId: text('comment_id')
    .notNull()
    .references(() => reviewComments.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant'
  content: text('content').notNull(),
  suggestedRevisionJson: text('suggested_revision_json'),
  toolTracesJson: text('tool_traces_json').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
});

export const reviewDrafts = sqliteTable('review_drafts', {
  id: text('id').primaryKey(),
  prId: text('pr_id')
    .notNull()
    .references(() => pullRequests.id, { onDelete: 'cascade' }),
  headSha: text('head_sha').notNull(),
  summaryBody: text('summary_body').notNull().default(''),
  eventType: text('event_type'),
  githubReviewId: text('github_review_id'),
  publishedAt: text('published_at'),
  updatedAt: text('updated_at').notNull(),
});

export const contextThreads = sqliteTable('context_threads', {
  id: text('id').primaryKey(),
  prId: text('pr_id')
    .notNull()
    .references(() => pullRequests.id, { onDelete: 'cascade' }),
  headSha: text('head_sha').notNull(),
  targetType: text('target_type').notNull(), // 'file_review' | 'explanation'
  targetKey: text('target_key').notNull(), // filePath 或 `${filePath}::${blockId}`
  role: text('role').notNull(), // 'user' | 'assistant'
  content: text('content').notNull(),
  suggestedCommentJson: text('suggested_comment_json'),
  toolTracesJson: text('tool_traces_json').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
});
