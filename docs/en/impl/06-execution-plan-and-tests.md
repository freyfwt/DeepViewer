# 06. Phased Atomic Execution Plan, Test Matrix & Pitfall Checklist

> **Guidance for the Dispatcher (User)**: Dispatch **Phase 1 through Phase 8** below to the Implementation Agent sequentially, one at a time. In each dispatch, require it to complete only the current phase and pass all corresponding verification commands before proceeding to the next phase.

---

## 1. Eight-Phase Atomic Execution Plan

### Phase 1: Monorepo Skeleton & `@deepviewer/shared`
* **Required Reading**: `00-overview-and-setup.md`, `01-shared-contracts-and-db.md` (Section 1)
* **Deliverables**:
  * Root `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore`
  * `packages/shared/**` (all 7 schema files, `defaults/prompts.ts`, `defaults/ignore.ts`, `utils/pr-url.ts`, `index.ts`)
  * Empty package skeletons: `packages/server/package.json`, `packages/web/package.json`, `packages/cli/package.json`
* **Acceptance Criteria**: `pnpm install && pnpm --filter @deepviewer/shared build && pnpm test` passes (including unit tests for `parsePrReference` and schema validation).

### Phase 2: SQLite Data Layer & Local Encryption (`server/src/db/`)
* **Required Reading**: `00` (Section 5), `01-shared-contracts-and-db.md` (Section 2)
* **Deliverables**: `server/src/config/paths.ts`, `server/src/db/{client,schema,migrate,crypto}.ts`, and all 6 `repositories/*.repo.ts` files.
* **Acceptance Criteria**:
  * Unit tests using a temporary `DEEPVIEWER_DATA_DIR` verify: idempotent schema migrations, consistent `crypto.ts` encrypt/decrypt round-trips, AI review comments persisted with `selectedForPublish === false` enforced, and exact behavior of `inheritUnchangedExplanations` and `reconcileCommentsOnNewCommit`.

### Phase 3: Local Git Managed Cache, Diff Parsing & Line Number Correction (`server/src/git/`)
* **Required Reading**: `02-git-cache-and-github.md` (Sections 2–4)
* **Deliverables**: `server/src/git/{exec,cache-manager,diff-parser,line-validator}.ts`
* **Acceptance Criteria**:
  * Unit tests cover: local temporary git repo simulating bare clone → worktree checkout → switching to a new commit; Diff parser covering added/modified/deleted/renamed/binary/no-newline-at-EOF files; Line Number Correction covering exact valid anchors, cross-hunk clamping, ±3-line snapping, long-distance fallback to file-level, and opposite-side switching.

### Phase 4: GitHub Host Provider & Authentication (`server/src/host/`)
* **Required Reading**: `02-git-cache-and-github.md` (Section 1)
* **Deliverables**: `server/src/host/{types,github-auth,github.provider}.ts`
* **Acceptance Criteria**:
  * Mock Octokit unit tests cover: `PENDING_DRAFT` never passes `event`; single-line comments never pass `start_line === line`; multi-line comments pass `start_line + start_side`; file-level comments pass `subject_type: 'file'` without `line`; `listPullRequestComments` merges inline and top-level comments.

### Phase 5: Agent Engine, Read-Only Tool Sandbox & 5 Core Tasks (`server/src/agent/`)
* **Required Reading**: `03-agent-engine-and-prompts.md`
* **Deliverables**: `server/src/agent/{types,registry,tools,json-repair,builtin.provider}.ts`, `llm-clients/{openai,anthropic}.client.ts`, `tasks/*.task.ts`.
* **Acceptance Criteria**:
  * Unit tests cover: `assertSafeWorktreePath` blocking `../` and symlink escapes; normal output and truncation for `read_file` / `search_code` / `git_show_base` / `git_blame`; Anthropic merging consecutive tool results into a single `user` message; `json-repair` triggering 1 automatic repair retry on initial invalid JSON; `AbortSignal` terminating the loop immediately.

### Phase 6: Hono REST/SSE Routes, Publish Service & CLI Window Launcher
* **Required Reading**: `04-backend-api-and-cli.md`
* **Deliverables**: `server/src/{app,index}.ts`, `server/src/services/*.ts`, `server/src/routes/*.routes.ts`, `packages/cli/src/{index,browser}.ts`.
* **Acceptance Criteria**:
  * End-to-end API tests written with Hono's `app.request()`: saving settings (validating Managed Cache Directory writability), provider CRUD (never returning plaintext `apiKey`), PR list overlaid with local state, SSE streams correctly emitting `task_started`/`done`, `POST /api/tasks/:id/cancel` taking effect, and `publish-review` blocking outdated comments while properly writing back `published_review_id`.
  * `node packages/cli/dist/index.js --no-open --port 0` starts cleanly, responds on `/api/health`, and exits cleanly on `SIGINT`.

### Phase 7: Frontend Foundation, Settings Page, Repo List & PR Overview Page
* **Required Reading**: `05-frontend-ui-and-interactions.md` (Sections 1, 2, 4)
* **Deliverables**: Complete `packages/web` setup, `lib/{api,sse,query-keys}.ts`, `stores/workbench.store.ts`, `components/layout/AppShell.tsx`, `pages/{WelcomePage,SettingsPage,RepoPrListPage,PrOverviewPage}.tsx`.
* **Acceptance Criteria**:
  * `pnpm --filter @deepviewer/web build` compiles with zero TS errors; `consumeSsePost` unit tests verify fragmented chunk reassembly and `AbortController` cancellation; full browser walkthrough works for Settings → adding a Watched Repository → entering PR Overview → switching Chinese/English/Bilingual summaries → viewing the suggested reading order.

### Phase 8: Frontend PR Detail Workbench & Full End-to-End Integration Acceptance
* **Required Reading**: `05-frontend-ui-and-interactions.md` (Section 3)
* **Deliverables**: `pages/PrDetailPage.tsx`, `components/pr/PrDetailNavbar.tsx`, `components/diff/DiffViewer.tsx`, `components/cards/{FileCardsColumn,ExplanationCard,ReviewCommentCard}.tsx`, `components/drawer/CommentDiscussionDrawer.tsx`, `components/modals/{ReviewSummaryModal,PublishReviewModal}.tsx`.
* **Acceptance Criteria**:
  * Complete end-to-end manual/scripted acceptance (see Section 2 below).

---

## 2. End-to-End Functional Acceptance Checklist (Verify Item by Item Before Delivery)

1. **Startup Experience**: Run `pnpm build && pnpm start`; the application opens automatically in a standalone Chrome/Edge `--app` window without an address bar, and exits cleanly when closed or on `Ctrl+C`.
2. **Initial Setup**: On the Settings page, configure a GitHub PAT (or reuse `gh auth token` with one click), specify the Managed Cache Directory, configure at least one LLM Provider, and click "Test Connection" to confirm success.
3. **Watchlist & Navigation**: Add a public/private GitHub repository to the Watchlist → view the Open PR list → enter a PR number or paste a PR URL to jump directly to the PR Overview page.
4. **Overview Summary & Multi-Language Support**: Confirm the local Managed Cache fetches automatically → switch across Chinese / English / Bilingual summaries, verifying sub-second reads from the local cache after switching, and confirming the suggested reading order is displayed.
5. **Detail Walkthrough Persistence**: Click "Enter Detailed Analysis" → click "AI Code Walkthrough", verifying that non-business files (tests/docs) are explained at the file level while business code is explained by Semantic Change Block → navigate back to the PR Overview and re-enter the detail view to confirm walkthrough explanations remain intact.
6. **Decoupled Walkthrough & Code Review**: On a brand-new PR, click "AI Code Review" directly without clicking "AI Code Walkthrough"; confirm it independently performs cross-file search and produces review comments, and verify that all AI-generated review comments are **unchecked by default**.
7. **Full Lifecycle of an Individual Review Comment**:
   * Click a review comment card; the corresponding code lines on the left highlight and smoothly scroll into view;
   * Click "Discuss with AI"; the right-side AI Discussion Drawer slides out (without disrupting left-right line alignment on the main canvas), questions trigger cross-file repository lookups, and revised suggestions can be applied back to the review comment with one click;
   * Manually edit the body of a review comment and save;
   * Select multiple lines in the left-side code Diff to manually create a new review comment.
8. **Summarize & Publish Review**:
   * Check several review comments → click "Summarize All Comments" in the bottom-right corner to generate and edit the summary;
   * Test **publishing directly without a summary** and **publishing with a summary** (first select `PENDING_DRAFT` and verify a Pending Draft appears on the GitHub PR page, then verify a formal `COMMENT` submission), confirming zero 422 errors and that local published comment statuses update properly.
9. **All Quality Commands Green**:
   ```bash
   pnpm typecheck
   pnpm test
   pnpm build
   ```

---

## 3. High-Frequency Pitfall Checklist for the Implementation Agent (Mandatory Self-Check)

Before every commit, the Implementation Agent must verify each of the following 10 ironclad rules:

1. **NodeNext ESM Import Extensions**: All local relative `import` statements in `shared` / `server` / `cli` must include the `.js` suffix (e.g., `from './client.js'`), even though the source files are `.ts`.
2. **Never Leak Plaintext Secrets**: Raw `githubPat`, `apiKey`, or `http.extraHeader` values must never appear in `GET /api/settings`, `GET /api/providers`, error logs, or Git command logs; never write tokens into `.git/config`.
3. **Unchecked-by-Default Rule**: When persisting AI review comments to the database, `selected_for_publish` must be forced to `0` (`false`), and the frontend must never auto-check them.
4. **GitHub API Anti-422 Rules**:
   * Single-line comments must **never** pass `start_line === line`;
   * `PENDING_DRAFT` must **completely omit the `event` field**;
   * Every inline comment must pass through `validateAndClampAnchor` before persistence and before publishing.
5. **Anthropic Message Alternation Constraint**: Multiple `tool_result` blocks must be combined into a single `role: 'user'` message; never send two consecutive `user` messages.
6. **POST-SSE Stream Consumption**: The frontend must parse SSE using `fetch` + `ReadableStream`; do not mistakenly use `new EventSource(...)`, which only supports `GET`.
7. **Flicker-Free Streaming Updates on Frontend**: When SSE pushes each `file_explanation` / `review_comment`, update incrementally in place via `queryClient.setQueryData`; do not trigger a full-page `invalidateQueries` on every event.
8. **AI Discussion Drawer Preserves Alignment**: Single-comment AI discussions must render inside a `fixed` right-side AI Discussion Drawer; never expand them inline inside comment cards where they would break vertical alignment between the left Diff and right cards.
9. **Strictly Read-Only Tool Sandbox**: Agent tools are restricted to read-only access inside `worktreeDir`, must pass through `assertSafeWorktreePath` to prevent `../` and symlink traversal, and must never expose an arbitrary shell execution tool.
10. **No Buffering on Vite Dev Proxy SSE**: The `/api` proxy in `packages/web/vite.config.ts` must not enable gzip compression buffering that stalls SSE delivery.
