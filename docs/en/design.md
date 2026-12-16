# DeepViewer Product Requirements & Technical Architecture Design

> **Project Positioning**: An open-source (Public), local-first PR code comprehension and review workbench centered on custom Agent APIs and repository-wide cross-file context.
> **Core Philosophy**: First help engineers genuinely understand the code, then assist in producing high-quality, low-noise, human-controlled reviews.

---

## 1. Product Design Principles

1. **Complete Decoupling of Walkthrough and Review**: Code Walkthrough (for your own reading, persisted locally) and review comments (for the PR author, published after human review) are completely independent—they can be triggered separately and re-run independently without tight coupling.
2. **Repository-Wide Cross-File Context as a Baseline**: No watered-down "blind diff-only guessing" mode. From v0.1 onward, DeepViewer checks out the real source tree into a user-specified local Managed Cache Directory, giving the Agent full cross-file reading and reference lookup capabilities.
3. **Human-in-the-Loop (Absolute Human Control)**: All AI-generated review comments are **unchecked by default**. DeepViewer supports severity filtering, manual editing, in-depth follow-up verification with AI, and manual line-range comment creation, leaving the final published content and review verdict entirely in human hands.
4. **Local-First & Out-of-the-Box Experience**: Distributed as a full-stack TypeScript monorepo. It starts a local web server and opens a standalone application window via local Chrome/Edge `--app` mode (automatically falling back to the default browser); all tokens, code caches, and analysis records stay strictly local.
5. **Abstraction Boundaries Built for Future Extension**: v0.1 focuses on GitHub and a built-in lightweight Agent, while abstracting `GitHostProvider` and `AgentProvider` interfaces from day one for smooth evolution toward GitLab/Gitee, local CLI Agents, and custom HTTP Agents.

---

## 2. Core User Flows & Page Specifications

### 2.1 Global Navigation & Launch Experience
* **Launch Method**: Run a local CLI command (e.g., `deepviewer`). The backend automatically selects an available local port, starts the server, and launches local Chrome / Edge with `--app=http://localhost:<port>` to open a chromeless standalone window (falling back to the system default browser if no Chromium-based browser is detected; supports the `--browser` flag to force opening in a regular browser).
* **Global Layout**:
  * **Left Sidebar**: Watched Repositories list (supports adding/removing GitHub repositories), local cache status indicator, and global settings entry.
  * **Top Quick Jump**: Supports pasting a full GitHub PR URL or entering `owner/repo#number` from any page to navigate directly to a PR.

### 2.2 Repository PR List Page
* Selecting a repository from the Watchlist displays its **Open PR List** (supports switching Open / Closed / All, filtering by author or `Review requested`, and searching by PR number/title).
* Each list item displays local analysis status badges (e.g., `Overview Cached`, `Walkthrough Ready`, `N Pending Comments`, `New Commits Available`).
* Provides a quick-jump input box at the top to navigate directly by PR number.

### 2.3 PR Overview Page
* **PR Metadata Section**: Title, author, branch flow (`head -> base`), commit count, changed files / lines added & deleted, current `head_sha`, original GitHub link, and sync status (displays an "Update to Latest Commit" button when new commits are detected).
* **AI Summary Panel**:
  * Language switcher: **中文 / English / Bilingual** (results for each language are persisted and cached separately so switching never loses data).
  * Structured high-level summary: **PR Motivation (Why)**, **Key Changes (What)**, and **Potential Impact Scope (Impact)**.
  * **Guided Reading Order**: AI orders changed files by logical dependency with a one-sentence rationale for each (e.g., type definitions → core logic → adapter layer → tests & docs).
* **Primary Action Button**: Click "Enter Detailed Analysis" to open the PR Detail Workbench (if the local Worktree is not yet prepared in the background, clear fetch progress is displayed).

### 2.4 PR Detail Page (Core Workbench)
* **Top PR-Level Navigation Bar**:
  * Back to PR Overview, PR title, and commit sync status.
  * File directory drawer (supports toggling between `Guided Reading Order` and `File Tree View`, showing walkthrough and review completion progress per file).
  * **View Filters**: `All` / `Walkthrough Only` / `Review Only` / `Selected Only`, plus severity filtering.
  * **Two Independent AI Action Buttons** (decoupled from each other; cancellable at any time and re-runnable per file):
    * `AI Code Walkthrough`: Streams block-by-block explanations file by file according to the configured granularity policy.
    * `AI Code Review`: Invokes the Agent with repository-wide context for deep defect and design inspection.
* **Main Content Area (GitHub Files Changed-Style Split Two-Column Layout)**:
  * **Left Column: Code Diff View**
    * Supports Unified / Split toggle, line numbers (distinguishing `LEFT` old code vs. `RIGHT` new code), syntax highlighting, and collapsible/expandable context lines.
    * Supports dragging/selecting any diff lines with the mouse to **manually create a review comment**.
    * Lightweight display of existing remote GitHub comments on the PR (visually distinguishing "Existing Remote Comments" from "Local Drafts Pending Publish") to prevent duplicate feedback.
  * **Right Column: Walkthrough & Review Card Pane**
    * Walkthrough cards and review comment cards stack on the right aligned with their corresponding code line ranges, with **bidirectional click-to-anchor highlighting** against the diff on the left.
    * **Default Walkthrough Granularity (Prompt-Configurable)**:
      * Non-business files (tests, documentation, configs, scripts, etc.): concise **file-level** walkthrough by default.
      * Business code: broken down by **Semantic Change Block** (soft guideline of 3–10 line logical units) explaining both what changed and its business significance.
    * **Per-Review-Comment Card Capabilities**:
      * Severity badge: `Blocker` / `Bug` / `Suggestion` / `Nitpick` / `Question` (plus an `Outdated` tag after PR updates).
      * **Checkbox** (**unchecked by default**; checking includes the comment in the upcoming publish batch).
      * **Manual Editing** of comment title and body (Markdown preview/edit).
      * **"Discuss with AI" Button**: Slides out a dedicated **AI Discussion Drawer** from the right edge of the page (avoiding inline expansion that would disrupt left-right code alignment), supporting multi-turn follow-up questions about that comment (where the Agent can continue inspecting the repository to verify claims) and a "Sync Conclusion to Review Comment" action.
* **Bottom-Right Floating Action Bar**:
  * **"Summarize All Comments" Button**: Aggregates currently checked review comments (prompting the user if none are checked) to generate an editable top-level PR summary (Review Body).
  * **"Publish Review Comments" Button**: Opens a publish confirmation dialog displaying the list of checked review comments and optional summary (**supports publishing directly without a summary**), lets the user choose the GitHub Review event type (`Comment` / `Approve` / `Request Changes`, or save as `Pending Draft`), and submits a single official Review via the GitHub API upon confirmation.

### 2.5 Settings Page
* **GitHub Authentication**: Configure a Fine-grained PAT, or one-click detect/reuse a locally authenticated `gh` CLI session (`gh auth token`).
* **Managed Cache Directory**: User-specified local cache root path (e.g., `~/DeepViewerCache`), displaying disk usage with support for manual cleanup and configurable automatic expiration/pruning in days.
* **AI Model & Agent Configuration**: Configure multiple Provider Profiles (Base URL, API Key, Model, protocol type OpenAI/Anthropic, temperature, and maximum tool steps), allowing separate model selection for Code Walkthrough vs. Code Review.
* **Prompts & Ignore Rules**: Customize prompts for PR Overview summaries, Code Walkthrough granularity, and Code Review rules, as well as default ignored file patterns (e.g., lockfiles, auto-generated code, build artifacts).

---

## 3. System Architecture & Technology Stack

### 3.1 Technology Stack (Full-Stack TypeScript)

| Layer | Selection | Rationale |
| :--- | :--- | :--- |
| **Project Management** | `pnpm` Workspace Monorepo + TypeScript 5 | Shared Schema/DTO types across frontend and backend; lightweight single-repo maintenance and CLI distribution |
| **Frontend Application** | React 19 + Vite + Tailwind CSS + Zustand + TanStack Query | Mature ecosystem and developer experience, ideal for high-frequency interactive diff and streaming card UIs |
| **Code Diff Rendering** | `@pierre/diffs` or `shiki` + custom line-anchored virtual list | Precise control over left/right line anchoring, drag-to-comment selection, and height alignment with right-hand cards |
| **Backend Service** | Node.js (>=20) + Hono + Zod | Ultra-lightweight and high-performance with native SSE streaming support and seamless TypeScript/Zod integration |
| **Local Database** | SQLite (`better-sqlite3`) + Drizzle ORM | Zero external database dependencies, single-file persistence, strongly typed queries, and smooth schema migrations |
| **GitHub Integration** | `@octokit/rest` + optional `gh auth token` reuse | Complete official TypeScript types covering PR lists, existing comments, and official Review submission |
| **Local Code Search** | Local `git` + `ripgrep` (`rg`, falling back to `git grep`) | Millisecond-level cross-file full-text search and definition/caller lookup |
| **Window Launcher** | Node CLI detecting local Chrome / Edge `--app` mode | Standalone app-window feel with zero Electron/Rust packaging or code-signing overhead |

### 3.2 Monorepo Directory Layout

```text
DeepViewer/
├── packages/
│   ├── shared/              # Shared Zod Schemas, DTOs, Agent protocols, and constants
│   ├── server/              # Hono local server, SQLite, GitHub adapter, Git cache, and Agent engine
│   │   ├── src/
│   │   │   ├── db/          # Drizzle Schema, migration scripts, and local data access layer
│   │   │   ├── git/         # Bare Repo / Partial Clone / Worktree Managed Cache management
│   │   │   ├── host/        # GitHostProvider interface and GitHub implementation
│   │   │   ├── agent/       # AgentProvider interface, built-in Agent Loop, read-only toolbox, and line validator
│   │   │   └── routes/      # REST API + SSE task streaming endpoints
│   ├── web/                 # React + Vite SPA (built static assets served by server)
│   └── cli/                 # Entrypoint (port probing, server startup, Chrome/Edge --app window launch)
└── docs/
    └── design.md            # This design document
```

### 3.3 Standalone Window Launch Mechanism (Chrome / Edge `--app`)
1. The CLI starts the local Hono server (bound to `127.0.0.1` by default for localhost-only access, using a random free port or user-specified `--port`).
2. Detects local browser executable paths per operating system (macOS checks `/Applications/Google Chrome.app`, `Microsoft Edge.app`, `Brave Browser.app`, etc.; Windows checks the registry and standard install directories; Linux checks `google-chrome`, `chromium`, `microsoft-edge`).
3. Launches a standalone window with `--app=http://127.0.0.1:<port> --window-size=1440,960` (using an optional isolated `--user-data-dir` or the default profile); if no Chromium browser is detected or `--browser` is specified, automatically falls back to opening the system default browser.
4. In development mode, frontend and backend hot-reload independently (Vite dev server proxies API requests to Hono); in production/local runtime, Hono directly serves the built `web/dist` static bundle for single-command out-of-the-box startup.

---

## 4. Local Auto-Managed Git Cache & Cross-File Context Engine

v0.1 enforces using the user-specified local Managed Cache Directory (`<cache_dir>`) so that every analysis task runs against a real, complete source tree.

### 4.1 Cache Directory Layout (Bare Repo + Worktree)

```text
<cache_dir>/
├── repos/
│   └── github.com/
│       └── <owner>/
│           └── <repo>.git/            # Shared Bare repository (Partial Clone, highly space-efficient)
└── worktrees/
    └── github.com/
        └── <owner>/
            └── <repo>/
                └── pr-<number>/       # Isolated detached worktree for the current PR
```

### 4.2 Sync & Checkout Workflow
1. **Initial Repository Caching**:
   ```bash
   git clone --bare --filter=blob:none <repo_url> <bare_repo_dir>
   ```
   Uses a blobless partial clone to fetch only the commit graph and tree objects, downloading file blobs on demand so even large repositories can be prepared within seconds.
2. **Fetching Any PR (Natively Compatible with External Fork PRs)**:
   ```bash
   git -C <bare_repo_dir> fetch origin \
     +refs/pull/<pr_number>/head:refs/deepviewer/pr/<pr_number>/head \
     <base_sha_or_ref>
   ```
   GitHub exposes `refs/pull/<N>/head` uniformly on the server side, allowing PRs from external forks to be checked out cleanly without configuring extra remotes.
3. **Creating / Updating Worktrees**:
   * Initial checkout: `git -C <bare_repo_dir> worktree add --detach <worktree_dir> <head_sha>`
   * When new commits arrive on the PR: first `fetch` to update the ref, then run `git checkout --detach <new_head_sha>` inside `<worktree_dir>`.
4. **Private Repository Authentication Security**:
   * Never write the GitHub PAT into remote URLs inside `.git/config`.
   * On each `git clone/fetch`, authenticate via temporary environment variables or `git -c http.extraHeader="AUTHORIZATION: basic <base64>"` (passed via subprocess stdin/env and never logged), leaving zero plaintext credentials on disk.
5. **Local Diff & File Reading**:
   * Changed file lists and diffs are generated directly via local `git diff <base_sha>...<head_sha>`, incurring zero GitHub API rate-limit cost.
   * When the user triggers cleanup or a worktree exceeds the auto-pruning retention window (e.g., 14 days unaccessed by default), reclaim disk space safely via `git worktree remove --force` + `git worktree prune`.

---

## 5. Agent Engine & `AgentProvider` Extension Architecture

### 5.1 Unified `AgentProvider` Contract
To balance v0.1 stability with future openness for "custom Agent APIs", all AI tasks are invoked uniformly through the `AgentProvider` abstraction:

```ts
export type AgentTaskKind =
  | 'pr_summary'         // PR Overview summary + Guided Reading Order
  | 'file_explanation'   // Per-file granular / file-level Code Walkthrough
  | 'pr_review'          // Deep Code Review with repository-wide context
  | 'comment_discuss'    // Multi-turn follow-up on a single review comment
  | 'review_summary';    // Publish summary generated from selected comments

export interface AgentProvider {
  readonly id: string;
  readonly kind: 'builtin_llm' | 'http_agent' | 'cli_agent';
  runTask(input: AgentTaskInput, signal: AbortSignal): AsyncIterable<AgentStreamEvent>;
}
```

* **v0.1 Primary Implementation (`builtin_llm`)**: Built-in controllable Agent Loop compatible with OpenAI-compatible APIs (including OpenAI / DeepSeek / Ollama / vLLM / enterprise relay gateways) and the Anthropic API.
* **v0.2 Extension Implementations**:
  * `http_agent`: Integrates user-built Agent services via a standard JSON/SSE contract.
  * `cli_agent`: Wraps local CLI Agents (e.g., Claude Code, Codex CLI) to reuse existing subscription quotas.

### 5.2 Built-In Agent Read-Only Code Exploration Toolbox
All tools are strictly sandboxed to the current PR's `<worktree_dir>` (disallowing `..` path traversal, all write operations, and arbitrary shell execution):

| Tool Name | Purpose | Implementation |
| :--- | :--- | :--- |
| `get_file_diff` | Retrieve exact diff and valid line-number table for a given file | Local `git diff` parser |
| `read_file` | Read a line range from **any file** in the repository (supports cross-file tracing) | Local read-only fs + max-line truncation |
| `search_code` | Search repository-wide for symbol definitions, callers, and config keys | `rg` (falling back to `git grep`) |
| `find_files` / `list_dir` | Explore directory structure and locate related tests/types | Local directory traversal (respects `.gitignore`) |
| `git_show_base` | Read a file's previous version at `base_sha` | `git show <base_sha>:<path>` |
| `git_blame` | Inspect commit history and motivation for a code segment | `git blame -L` |

### 5.3 Task Orchestration, Streaming UX & Line Number Correction
1. **Code Walkthrough (`file_explanation`)**:
   * After filtering out files matching default ignore rules (lockfiles, generated artifacts, etc.), streams explanations in "Guided Reading Order" with bounded concurrency (e.g., 2–3 files concurrently) and persists results in real time; supports per-file re-run or mid-flight cancellation at any time.
   * Prompts inject the user's granularity policy: non-business files (tests/docs/configs) receive a file-level overview; business files are broken down by Semantic Change Block (soft guideline of 3–10 lines) outputting `{ startLine, endLine, side, title, explanation, significance }`.
2. **Code Review (`pr_review`)**:
   * Injects two essential context sources before reviewing: the change diff and existing GitHub comments (to avoid duplicate feedback).
   * The Agent uses read-only tools across files to verify call chains, edge cases, concurrency/resource safety, error handling, and architectural consistency, outputting review items conforming to a strict JSON Schema.
3. **GitHub Review Line Number Validation & Line Number Correction (Preventing 422 Errors)**:
   * The GitHub Pull Request Review API strictly requires inline comment coordinates `(side, start_line, line)` to fall within lines actually covered by a diff hunk.
   * The backend parses `git diff` to construct each file's **set of valid commentable lines** (distinguishing `LEFT` deleted lines from `RIGHT` added/context lines).
   * Each AI-generated review comment passes through the line number validator:
     * Valid: anchored directly;
     * Slightly out of bounds (e.g., offset by 1–3 lines): automatically snapped to the nearest valid line within the same hunk with the adjustment recorded;
     * Unable to anchor to any diff line: automatically degraded to a **file-level comment** (clearly badged in the UI), guaranteeing 100% GitHub API compliance when clicking "Publish Review Comments".

---

## 6. Local Persistence Data Model (SQLite)

The SQLite database file is stored at `<app_data_dir>/deepviewer.db` (or alongside the user's configuration directory). The core table schema is designed as follows:

| Table Name | Core Columns | Description |
| :--- | :--- | :--- |
| `app_settings` | `key`, `value_json`, `updated_at` | Managed Cache root directory, GitHub auth method, default ignore rules, custom prompts, default language |
| `agent_providers` | `id`, `name`, `kind`, `base_url`, `model`, `api_key_enc`, `config_json` | Multiple model/Agent profiles (supports assigning different models for Code Walkthrough vs. Code Review) |
| `watched_repos` | `id`, `host`, `owner`, `repo`, `default_branch`, `last_synced_at` | User's Watched Repositories list |
| `pull_requests` | `id`, `repo_id`, `pr_number`, `title`, `author`, `state`, `base_sha`, `head_sha`, `url`, `updated_at` | PR core metadata and current latest commit pointer |
| `pr_summaries` | `id`, `pr_id`, `head_sha`, `lang` (`zh`/`en`/`bilingual`), `summary_json`, `reading_order_json`, `created_at` | PR Overview summary and Guided Reading Order (cached per `head_sha + lang`) |
| `file_explanations` | `id`, `pr_id`, `head_sha`, `file_path`, `file_blob_sha`, `hunk_hash`, `granularity_mode`, `blocks_json`, `status`, `created_at` | File-level and block-level Code Walkthrough persistence; **reuses cache for unchanged files via `file_blob_sha` and `hunk_hash`** |
| `review_comments` | `id`, `pr_id`, `head_sha`, `file_path`, `side`, `start_line`, `end_line`, `severity`, `source` (`ai`/`manual`), `title`, `body`, `selected_for_publish` (default `0`), `is_outdated` (default `0`), `published_review_id`, `updated_at` | Complete lifecycle of each review comment (AI generation, manual editing, publish selection, historical archiving) |
| `comment_threads` | `id`, `comment_id`, `role` (`user`/`assistant`), `content`, `tool_trace_json`, `created_at` | Multi-turn conversation history for the AI Discussion Drawer attached to a single review comment |
| `review_drafts` | `id`, `pr_id`, `head_sha`, `summary_body`, `event_type`, `published_at` | Bottom-right "Summarize All Comments" output and published Review records |

### Incremental Reuse Strategy on PR Updates (New Commits)
1. When opening a previously analyzed PR, DeepViewer fetches the latest `head_sha` and compares it against the local record; if newer commits exist, a gentle "New commits detected" notice appears in the navigation bar without forcefully overwriting the active reading view.
2. When the user clicks "Sync to Latest Commit":
   * Updates the local Worktree to the new `head_sha`;
   * Compares old vs. new diffs: files whose `file_blob_sha` + `hunk_hash` are unchanged **directly inherit their existing Code Walkthrough cache**, triggering incremental recomputation only for modified files;
   * Validates whether each unpublished review comment's line numbers remain valid in the new diff: valid comments retain their checked state, while invalidated comments are automatically marked `is_outdated = 1` and unchecked to prevent accidentally publishing stale comments onto the wrong lines.

---

## 7. Client-Server Communication, Security Guardrails & Phased Roadmap

### 7.1 Core APIs & Streaming Events (Hono REST + SSE)
* **Settings & Repositories**:
  * `GET/PUT /api/settings`, `GET/POST/DELETE /api/providers`, `GET /api/github/auth-status`
  * `GET/POST/DELETE /api/repos`, `GET /api/repos/:id/prs`, `POST /api/cache/prune`
* **PR Workflow**:
  * `GET /api/prs/:repoId/:prNumber` (metadata + local sync status + existing remote comments)
  * `POST /api/prs/:repoId/:prNumber/sync` (SSE: real-time progress for Bare Repo Fetch + Worktree checkout)
  * `GET /api/prs/:repoId/:prNumber/diff` (locally parsed structured diff + valid line-number ranges)
  * `POST /api/prs/:repoId/:prNumber/summary` (SSE: generates 中文 / English / Bilingual summary and Guided Reading Order)
  * `POST /api/prs/:repoId/:prNumber/explain` (SSE: streams/re-runs Code Walkthrough per file; supports single-file targeting and cancellation)
  * `POST /api/prs/:repoId/:prNumber/review` (SSE: deep Agent Code Review streaming tool-call progress and review comments)
* **Review Comments, Discussion & Publishing**:
  * `POST/PATCH/DELETE /api/comments` (manual line-selection creation, editing, check/uncheck toggling)
  * `POST /api/comments/:id/discuss` (SSE: per-comment AI Discussion Drawer with repository inspection tools)
  * `POST /api/prs/:repoId/:prNumber/summarize-review` (summarizes all checked review comments)
  * `POST /api/prs/:repoId/:prNumber/publish-review` (submits an official Review or Pending Draft to GitHub)

### 7.2 Cost, Performance & Security Guardrails
1. **Large PR Protection**: Ships with configurable default ignore rules (`*.lock`, `package-lock.json`, `pnpm-lock.yaml`, build artifacts, binaries, and minified single-line files); displays changed file count, effective changed line count, and estimated token range in the UI before launching a full Code Walkthrough or Code Review.
2. **Agent Loop Budgets**: Every task enforces built-in `maxToolSteps` (e.g., up to 25–40 tool calls per review), per-call `read_file` line caps, and total token caps, with one-click `Abort` cancellation from the frontend throughout execution.
3. **Local Machine Security**:
   * The server listens strictly on `127.0.0.1` by default (never exposed to the LAN) to prevent unauthorized access to local source code and tokens.
   * GitHub Tokens and LLM API Keys are stored strictly locally (encrypted at rest whenever possible, and never written to `.git/config` or frontend logs).
   * The Agent toolbox is strictly read-only with strict path validation (`resolvedPath.startsWith(worktreeRoot)`) and never executes arbitrary terminal commands.

### 7.3 Phased Development Roadmap

#### Milestone 1: v0.1 Core Loop (Usable, Ergonomic, End-to-End Complete)
* Monorepo scaffolding (`shared` / `server` / `web` / `cli`) + SQLite persistence + Chrome/Edge `--app` standalone window launcher.
* Settings page: GitHub authentication (PAT / automatic `gh auth token` reuse), local Managed Cache Directory configuration, LLM Provider configuration, and custom Code Walkthrough / Code Review prompts.
* Watched Repositories list + Open PR list + direct PR number/URL jump.
* Auto-managed Git cache engine (Bare Partial Clone + `refs/pull/<N>/head` + Worktree + cache pruning).
* PR Overview page: metadata + 中文 / English / Bilingual AI summary + Guided Reading Order.
* PR Detail page:
  * Left Diff view (including existing GitHub comments display + manual line-selection comment creation);
  * Right-hand stacked walkthrough and review cards + bidirectional highlighting + view filters;
  * Independently triggered "AI Code Walkthrough" and "AI Code Review" (powered by the Worktree read-only toolbox for cross-file lookup);
  * Per-comment capabilities: severity tiers, manual editing, unchecked by default, and right-side "Discuss with AI" drawer;
  * Bottom-right "Summarize All Comments" + "Publish Review Comments" (with or without summary; supports `Comment` / `Approve` / `Request Changes` / `Pending Draft`).

#### Milestone 2: v0.2 Deepened Experience & Open Agent Ecosystem
* Incremental sync on new commits (automatically reusing Code Walkthrough caches for unchanged files and marking invalidated comments `Outdated`).
* `AgentProvider` extensions: `cli_agent` (supporting local Claude Code / Codex CLI, etc.) and `http_agent` (integrating custom HTTP Agent APIs).
* Cross-repository home dashboard (aggregating "PRs awaiting my review" across all Watched Repositories).
* Markdown review report export and customizable prompt preset library (switchable by language or team conventions).

#### Milestone 3: v0.3 Multi-Platform Expansion
* Extend support to GitLab, Gitee, and Bitbucket on top of the `GitHostProvider` abstraction.
* Optional interactive enhancements (e.g., full keyboard-shortcut review flow, Split Diff detail refinements).
