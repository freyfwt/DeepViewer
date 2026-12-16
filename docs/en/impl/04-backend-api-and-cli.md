# 04. Backend REST/SSE API Specification and Standalone CLI Window Launcher

> This module covers `packages/server/src/app.ts`, `routes/*`, `services/*`, and `packages/cli/src/*`. Every endpoint must validate incoming inputs using the Zod Schemas from `@deepviewer/shared` and strictly adhere to the routes, HTTP methods, status codes, and SSE frame formats defined in this document.

---

## 1. Hono Server Skeleton and Middleware (`server/src/app.ts` & `index.ts`)

1. **Bind Address**: Strictly listen on `127.0.0.1` by default (never bind to `0.0.0.0` by default). Resolve the port from the `PORT` environment variable first, defaulting to `3456`.
2. **Global Exception Handling (`app.onError`)**:
   * Recognize custom `AppError(status, code, message, details?)` → return the corresponding HTTP status and `{ error: { code, message, details } }`.
   * Recognize `ZodError` → return `400` with `code: 'VALIDATION_ERROR'`.
   * Uncaught exceptions → print a sanitized stack trace to stderr and return `500` with `code: 'INTERNAL_ERROR'`.
3. **Static Asset Hosting (Production/CLI Mode)**:
   * If `packages/web/dist` exists (resolved relative to the compiled server output, or specified via `DEEPVIEWER_WEB_DIST`):
     * Serve `/assets/*` and static files via `@hono/node-server/serve-static`.
     * Fall back to serving `index.html` for all non-`/api/*` GET requests (supporting direct browser refreshes with React Router History routing).
4. **Exported Entrypoint**: `packages/server/src/index.ts` supports both direct execution (`tsx watch src/index.ts`) and exporting `startServer({ port, host, webDistDir }): Promise<{ port: number; url: string; close: () => Promise<void> }>` for direct programmatic invocation by `@deepviewer/cli`.

---

## 2. Running Task Registry and SSE Helpers (`services/task-registry.ts`)

* All long-running operations (`sync`, `summary`, `explain`, `review`, `discuss`) are registered via `taskRegistry`:
  ```ts
  class TaskRegistry {
    create(kind: string): { taskId: string; controller: AbortController };
    cancel(taskId: string): boolean; // Calls controller.abort() and removes the entry from the Map
    finish(taskId: string): void;
  }
  ```
* **SSE Response Specification** (using Hono's `streamSSE`):
  * Response headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
  * Per-message format:
    ```text
    event: message
    data: {"type":"progress","taskId":"tsk_xxx","stage":"fetch","current":1,"total":3,"message":"Fetching PR branch..."}

    ```
  * When the client disconnects (`stream.onAbort`), automatically invoke `controller.abort()` to terminate background LLM/Git subprocesses and avoid wasting tokens.
  * When a business error occurs inside a stream, do not throw an unhandled exception; instead emit `{ type: 'error', taskId, code, message }` and close the stream cleanly.

---

## 3. Complete REST and SSE Endpoint Reference

### 3.1 System Settings, Authentication, and Cache Management (`settings.routes.ts`, `providers.routes.ts`)
| Method & Path | Body / Query | Response (200 JSON) | Description |
| :--- | :--- | :--- | :--- |
| `GET /api/health` | None | `{ ok: true, version: "0.1.0" }` | Startup health probe |
| `GET /api/settings` | None | `AppSettings` | Returns current configuration (excluding plaintext PAT) |
| `PUT /api/settings` | `UpdateSettingsInputSchema` | `AppSettings` | If `cacheDir` is modified, first runs `fs.mkdir(..., { recursive: true })` and verifies write permissions |
| `POST /api/settings/reset-prompts` | `{ keys?: string[] }` | `AppSettings` | One-click reset to default prompts |
| `GET /api/github/auth-status` | None | `{ authenticated, mode, username?, ghCliAvailable: boolean }` | Checks current auth configuration and local `gh` CLI availability |
| `GET /api/cache/stats` | None | `{ cacheDir, totalBytes, repoCount, worktrees: [...] }` | Reports Managed Cache Directory disk usage |
| `POST /api/cache/prune` | `{ olderThanDays?: number, targetWorktreePath?: string }` | `{ removedCount, freedBytes }` | Prunes expired or targeted PR Worktrees |
| `GET /api/providers` | None | `AgentProviderConfig[]` | Lists providers (excluding plaintext `apiKey`) |
| `POST /api/providers` | `UpsertProviderInputSchema` | `AgentProviderConfig` (201) | Creates a new Provider (`apiKey` encrypted in DB) |
| `PUT /api/providers/:id` | `UpsertProviderInputSchema.partial()` | `AgentProviderConfig` | Updates a Provider; preserves existing `apiKey` if omitted |
| `DELETE /api/providers/:id` | None | `{ deleted: true }` | If set as the default Code Walkthrough / Code Review model, sets it to `null` as well |
| `POST /api/providers/:id/test` | None | `{ ok: boolean, latencyMs: number, message?: string }` | Sends a minimal test request to verify connectivity and API key |

### 3.2 Watched Repositories and PR List (`repos.routes.ts`, `prs.routes.ts`)
| Method & Path | Body / Query | Response | Description |
| :--- | :--- | :--- | :--- |
| `GET /api/repos` | None | `WatchedRepo[]` | Lists Watched Repositories |
| `POST /api/repos` | `{ input: string }` (supports `owner/repo` or GitHub URL) | `WatchedRepo` (201) | Calls GitHub to verify repository existence and permissions before saving to DB |
| `DELETE /api/repos/:id` | None | `{ deleted: true }` | Removes from Watchlist (cascades DB record cleanup; optional `deleteCache=true` removes disk cache) |
| `GET /api/repos/:id/prs` | `?state=open&author=&reviewRequested=false&page=1` | `{ items: PrListItem[], hasNextPage: boolean }` | Fetches GitHub PR list overlaid with local SQLite state |
| `POST /api/prs/resolve` | `{ input: string, fallbackRepoId?: string }` | `{ repoId: string, prNumber: number }` | Resolves any GitHub PR URL / `owner/repo#123` / `#123`; if the repo is not in the Watchlist, automatically validates and adds it (or marks it temporary) |
| `GET /api/prs/:repoId/:prNumber` | None | `{ meta: PrDetailMeta, summaries: Record<SummaryLang, PrSummary \| null>, remoteComments: RemotePrComment[], draftSummary: string }` | Primary data endpoint for the PR Overview and detail pages |
| `POST /api/prs/:repoId/:prNumber/sync` | `{ force?: boolean }` | **SSE Stream** | Executes Bare Clone / Fetch / Worktree Checkout; if `headSha` changed, automatically runs incremental walkthrough inheritance and outdated comment detection |
| `GET /api/prs/:repoId/:prNumber/diff` | None | `{ headSha, mergeBaseSha, files: DiffFile[], explanations: FileExplanation[], comments: ReviewComment[] }` | Requires local Worktree to be ready; directly returns complete workbench data |

### 3.3 AI Code Walkthrough, Code Review, and Task Cancellation (`ai.routes.ts`)
| Method & Path | Body | Response | Description |
| :--- | :--- | :--- | :--- |
| `POST /api/prs/:repoId/:prNumber/summary` | `{ lang: SummaryLang, providerId?: string, force?: boolean }` | **SSE Stream** | Automatically triggers `sync` first if not ready; generates summary, writes to `pr_summaries`, and emits `pr_summary` + `done` |
| `POST /api/prs/:repoId/:prNumber/explain` | `{ filePaths?: string[], providerId?: string, force?: boolean }` | **SSE Stream** | Streams per-file walkthrough generation (default concurrency 2); persists immediately upon each file's completion and emits a `file_explanation` event |
| `POST /api/prs/:repoId/:prNumber/review` | `{ filePaths?: string[], providerId?: string, clearPreviousAi?: boolean }` | **SSE Stream** | When `clearPreviousAi=true`, clears only unpublished prior AI comments (preserving manual and published records); new AI comments undergo Line Number Correction before persistence with `selectedForPublish=false`, emitting `review_comment` one by one |
| `POST /api/tasks/:taskId/cancel` | None | `{ cancelled: boolean }` | Immediately aborts the corresponding `AbortController` |

### 3.4 Review Comment CRUD, AI Discussion, and Publishing Reviews (`comments.routes.ts`)
| Method & Path | Body | Response | Description |
| :--- | :--- | :--- | :--- |
| `POST /api/prs/:repoId/:prNumber/comments` | `{ filePath, side, startLine, endLine, severity, title, body }` | `ReviewComment` (201) | Creates a manual comment from line selection (`source='manual'`, `selectedForPublish=false`); also undergoes line number validation |
| `PATCH /api/comments/:id` | `{ title?, body?, severity?, selectedForPublish? }` | `ReviewComment` | Edits a review comment or toggles its publish selection checkbox |
| `POST /api/prs/:repoId/:prNumber/comments/batch-select` | `{ selected: boolean, onlyValid?: boolean }` | `{ updatedCount: number }` | Batch select all / unselect all (when `onlyValid=true`, skips `isOutdated` and already published comments) |
| `DELETE /api/comments/:id` | None | `{ deleted: true }` | Deletes a review comment and its discussion thread records |
| `GET /api/comments/:id/threads` | None | `CommentThreadMsg[]` | Retrieves historical AI Discussion messages for a specific review comment |
| `POST /api/comments/:id/discuss` | `{ message: string, providerId?: string }` | **SSE Stream** | Persists user message → invokes Agent (with read-only Worktree tools) streaming `tool_call` + `text_delta` → persists full reply and `suggestedRevision`, then emits `discussion_message` + `done` |
| `POST /api/prs/:repoId/:prNumber/summarize-review` | `{ commentIds?: string[], providerId?: string }` | **SSE Stream** | Defaults to summarizing comments where `selectedForPublish=true` and not outdated; streams summary generation into `review_drafts`, emitting `review_summary` + `done` |
| `PUT /api/prs/:repoId/:prNumber/draft-summary` | `{ summaryBody: string }` | `{ summaryBody: string }` | Saves the user's manually edited top-level Review summary body |
| `POST /api/prs/:repoId/:prNumber/publish-review` | `PublishReviewInputSchema` | `{ reviewId: string, htmlUrl: string, publishedCount: number }` | Verifies all selected comments are not outdated and, for `REQUEST_CHANGES`, validates at least a summary or one comment is present → calls `githubProvider.publishReview` → on success, updates `review_comments.published_review_id` and `review_drafts.published_at` |

---

## 4. CLI Entrypoint and Chrome/Edge `--app` Standalone Window Launcher (`packages/cli/`)

### 4.1 `cli/src/index.ts` — CLI Arguments and Lifecycle
Parse arguments using `commander`:
* `-p, --port <number>`: Specify listening port (defaults to trying `3456`; if already in use, automatically increments to probe for the next free port, or pass `0` for an ephemeral port).
* `--browser`: Force opening in a standard system default browser tab (bypassing `--app` standalone window mode).
* `--no-open`: Start the local server only without automatically opening a window (useful for automated testing or remote debugging).
* `--data-dir <path>`: Override `DEEPVIEWER_DATA_DIR`.

Startup flow:
1. Probe for an available port (verified via `net.createServer().listen(port, '127.0.0.1')`).
2. Call `startServer({ port, host: '127.0.0.1', webDistDir })`.
3. Print to terminal: `DeepViewer running at http://127.0.0.1:<port>`.
4. Unless `--no-open` is passed, call `openAppWindow(url, { preferAppWindow: !opts.browser })`.
5. Listen for `SIGINT` and `SIGTERM`; upon receiving a signal, first cancel all active tasks in `taskRegistry`, then close the HTTP Server and SQLite connection before exiting gracefully.

### 4.2 `cli/src/browser.ts` — Cross-Platform Chrome/Edge `--app` Detection and Launch
1. **Detection Order (by Platform)**:
   * **macOS (`darwin`)**: Check file existence in order:
     1. `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
     2. `/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`
     3. `/Applications/Chromium.app/Contents/MacOS/Chromium`
     4. `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`
   * **Windows (`win32`)**: Check `Google\Chrome\Application\chrome.exe` and `Microsoft\Edge\Application\msedge.exe` under `PROGRAMFILES`, `PROGRAMFILES(X86)`, and `LOCALAPPDATA` in order.
   * **Linux (`linux`)**: Check via `which` in order: `google-chrome`, `google-chrome-stable`, `microsoft-edge`, `chromium`, `chromium-browser`.
2. **Launching the Standalone Window**:
   * If a Chromium-based executable `binPath` is found and `preferAppWindow === true`:
     ```ts
     spawn(binPath, [`--app=${url}`, '--window-size=1440,960'], {
       detached: true,
       stdio: 'ignore',
     }).unref();
     ```
   * If not found or `preferAppWindow === false` (graceful fallback to the system default browser):
     * macOS: `spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()`
     * Windows: `spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()`
     * Linux: `spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()`
