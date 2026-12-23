import type Database from 'better-sqlite3';

/**
 * 幂等迁移：服务启动时执行 CREATE TABLE IF NOT EXISTS 与 CREATE INDEX IF NOT EXISTS。
 * DDL 与实现文档 01 第 2.2 节严格一致。
 */
export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL,
      api_key_enc TEXT,
      temperature REAL NOT NULL DEFAULT 0.2,
      max_tool_steps INTEGER NOT NULL DEFAULT 25,
      max_tokens INTEGER NOT NULL DEFAULT 65536,
      reasoning_effort TEXT,
      extra_headers_json TEXT NOT NULL DEFAULT '{}',
      cli_config_json TEXT,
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
      head_sha TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      worktree_head_sha TEXT,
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
      lang TEXT NOT NULL,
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
      granularity_mode TEXT NOT NULL,
      blocks_json TEXT NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(pr_id, head_sha, file_path)
    );
    CREATE INDEX IF NOT EXISTS idx_file_exp_reuse
      ON file_explanations(pr_id, file_path, file_blob_sha, file_hunk_hash);

    CREATE TABLE IF NOT EXISTS file_reviews (
      id TEXT PRIMARY KEY,
      pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
      head_sha TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_blob_sha TEXT NOT NULL,
      file_hunk_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      comment_count INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      error_message TEXT,
      trace_json TEXT,
      tier TEXT,
      triage_reason TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(pr_id, head_sha, file_path)
    );
    CREATE INDEX IF NOT EXISTS idx_file_rev_reuse
      ON file_reviews(pr_id, file_path, file_blob_sha, file_hunk_hash);

    CREATE TABLE IF NOT EXISTS review_comments (
      id TEXT PRIMARY KEY,
      pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
      head_sha TEXT NOT NULL,
      file_path TEXT NOT NULL,
      anchor_type TEXT NOT NULL,
      side TEXT NOT NULL,
      start_line INTEGER,
      end_line INTEGER,
      severity TEXT NOT NULL,
      source TEXT NOT NULL,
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
      role TEXT NOT NULL,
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

    CREATE TABLE IF NOT EXISTS context_threads (
      id TEXT PRIMARY KEY,
      pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
      head_sha TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_key TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      suggested_comment_json TEXT,
      tool_traces_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_threads_target
      ON context_threads(pr_id, head_sha, target_type, target_key);
  `);

  // 幂等增量列迁移（兼容已存在的旧版 SQLite 数据库）
  const fileReviewCols = db.prepare('PRAGMA table_info(file_reviews)').all() as Array<{ name: string }>;
  if (!fileReviewCols.some((col) => col.name === 'trace_json')) {
    db.exec('ALTER TABLE file_reviews ADD COLUMN trace_json TEXT');
  }
  if (!fileReviewCols.some((col) => col.name === 'tier')) {
    db.exec('ALTER TABLE file_reviews ADD COLUMN tier TEXT');
  }
  if (!fileReviewCols.some((col) => col.name === 'triage_reason')) {
    db.exec('ALTER TABLE file_reviews ADD COLUMN triage_reason TEXT');
  }

  const providerCols = db.prepare('PRAGMA table_info(agent_providers)').all() as Array<{ name: string }>;
  if (!providerCols.some((col) => col.name === 'reasoning_effort')) {
    db.exec('ALTER TABLE agent_providers ADD COLUMN reasoning_effort TEXT');
  }
  if (!providerCols.some((col) => col.name === 'cli_config_json')) {
    db.exec('ALTER TABLE agent_providers ADD COLUMN cli_config_json TEXT');
  }
}
