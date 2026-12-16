# 05. Frontend UI, State Management, and Interaction Specification (`packages/web`)

> The frontend is a pure React 19 + Vite + Tailwind CSS v4 application. Its design style is positioned as a **high-information-density modern developer tool (Linear / GitHub adaptive Dark-Light style)**: restrained, compact, with high-contrast code readability and no flashy ornamentation.

---

## 1. Routing Table, API Layer, and POST-SSE Stream Client

### 1.1 Route Definitions (`App.tsx`)
Uses `BrowserRouter`:
* `/` → `WelcomePage` (onboarding page when no repository is selected; if prerequisite configuration items are missing—such as `cacheDir` unset, GitHub unauthenticated, or no LLM Provider configured—displays a 3-step quick-setup checklist)
* `/repos/:repoId` → `RepoPrListPage` (Open PR list and direct PR-number jump after selecting a watched repository)
* `/repos/:repoId/pr/:prNumber` → `PrOverviewPage` (PR Overview page)
* `/repos/:repoId/pr/:prNumber/detail` → `PrDetailPage` (PR Detail Workbench)
* `/settings` → `SettingsPage` (4-Tab Settings page)

### 1.2 POST-SSE Stream Client (`lib/sse.ts`)
> **Key note**: Browser-native `EventSource` only supports `GET`, whereas all AI and sync streaming endpoints in this project use `POST`. **`consumeSsePost()` must be implemented using `fetch` + `response.body.getReader()` + `TextDecoder`**.

```ts
export async function consumeSsePost(
  url: string,
  body: unknown,
  handlers: {
    onEvent: (event: SseEvent) => void;
    onError?: (err: Error) => void;
  },
  signal?: AbortSignal,
): Promise<void>
```
Implementation notes:
1. Send a `POST` request with headers `Content-Type: application/json` and `Accept: text/event-stream`.
2. If `!res.ok`, parse the unified JSON error `{ error: { message } }` and throw.
3. Maintain a line `buffer`, split complete SSE chunks on `\n\n`, extract and concatenate `data: ` lines, `JSON.parse` the payload, and pass it to `onEvent`.
4. Upon receiving `type === 'task_started'`, store `taskId` in `workbench.store`; clicking the "Cancel" button triggers both local `abortController.abort()` and `POST /api/tasks/:taskId/cancel`.

### 1.3 Workbench State Management (`stores/workbench.store.ts`)
Uses Zustand to manage pure UI interaction state (all server-persisted data goes through TanStack Query, using `queryClient.setQueryData` for in-place hot updates when incremental SSE events arrive, **avoiding repeated full refetches that cause page flicker**):

```ts
interface WorkbenchState {
  diffLayout: 'unified' | 'split';
  viewFilter: 'all' | 'explanations' | 'reviews' | 'selected';
  severityFilter: CommentSeverity | 'all';
  fileOrderMode: 'reading_order' | 'file_tree';
  fileDrawerOpen: boolean;
  // Bidirectional anchor highlight state
  activeAnchor: { filePath: string; side: DiffSide; startLine: number | null; endLine: number | null; cardId?: string } | null;
  // Manual line-selection state for creating a new comment
  draftLineSelection: { filePath: string; side: DiffSide; startLine: number; endLine: number } | null;
  // Right-side single-comment AI Discussion Drawer
  activeDiscussionCommentId: string | null;
  // Currently running streaming tasks (walkthrough / review / sync are independent of one another)
  runningTasks: Partial<Record<'sync' | 'explain' | 'review' | 'summary' | 'reviewSummary', {
    taskId?: string;
    message: string;
    current: number;
    total: number;
    lastToolCall?: string;
    abortController: AbortController;
  }>>;
}
```

---

## 2. Core Pages and Precise Component Interaction Specifications

### 2.1 Global Shell (`components/layout/AppShell.tsx`)
* **Left sidebar (fixed width `240px`; collapsible with one click on the detail page to free up code width)**:
  * Top Logo (DeepViewer) and "+ Add Watched Repository" button (modal supports pasting `owner/repo` or a GitHub URL).
  * Watched Repositories list: displays `owner/repo`, a private lock icon, and a hover delete button; clicking highlights the item and navigates to `/repos/:repoId`.
  * Fixed bottom entry: "Settings" (displays an orange indicator dot if required configuration is missing).
* **Global top quick-jump bar (height `48px`)**:
  * Places a direct-jump input box: `Enter GitHub PR URL or owner/repo#123 and press Enter to jump`; pressing Enter calls `POST /api/prs/resolve` and navigates directly to `/repos/:repoId/pr/:prNumber`.

### 2.2 Repository PR List Page (`pages/RepoPrListPage.tsx`)
* Top toolbar: full repository name, state filter (`Open` / `Closed` / `All`), `Review requested from me only` toggle, and a direct PR-number input box (enter a number and press Enter to navigate directly to that repository's PR Overview page).
* PR list cards: display `#prNumber`, title, Draft badge, author, branch direction, last updated time, and prominent badges from `localStatus`:
  * `Walked Through` (green) / `N Pending Publish` (blue) / `New Commits` (amber).

### 2.3 PR Overview Page (`pages/PrOverviewPage.tsx`)
* **Header info card**: PR title, status badge, `headRef -> baseRef`, commit count, changed file count with `+additions / -deletions`, and an external link "Open on GitHub".
* **Cache and sync status bar**:
  * If `!worktreeReady`: automatically triggers `POST .../sync` upon entering the page and displays a progress bar (Clone → Fetch → Checkout).
  * If `hasNewCommits`: displays a yellow banner "New commits detected on this PR (local cache is based on an older commit); click to sync the latest code". After syncing finishes, reports how many unchanged files' walkthrough caches were reused and how many old review comments were marked outdated.
* **AI Summary Panel (core area)**:
  * Top-right provides a 3-segment language switcher: `Chinese` | `English` | `Bilingual` + "Regenerate" button.
  * Switching languages prefers reading the local `summaries[lang]` cache; if that language has not yet been generated, automatically triggers `POST .../summary` (or prompts to jump to Settings if no model is configured) and streams progress (including subtle Agent `tool_call` status hints).
  * Displays 3 clear sections: **PR Motivation (Why)**, **Key Changes (What)**, and **Impact & Risks (Impact)**.
* **Recommended Reading Order section**: renders the file list ordered by `readingOrder` with category tags (`core`/`adapter`/`test`/`docs`) and a one-sentence rationale; clicking any file navigates directly to the detail page with `?file=<path>` and focuses that file.
* **Bottom / top-right primary CTA button**: large primary button **"Enter Detailed Analysis →"**, navigating to `/repos/:repoId/pr/:prNumber/detail`.

---

## 3. PR Detail Workbench (`pages/PrDetailPage.tsx`) — Core Experience Specification

### 3.1 Sticky PR-Level Top Navigation Bar (`components/pr/PrDetailNavbar.tsx`, height `56px`)
Strictly laid out from left to right:
1. **Back to Overview** button (`< Overview`; clicking back retains all walkthroughs and reviews in local SQLite, restoring them instantaneously upon returning) + concise `#prNumber` title.
2. **File Directory Toggle** button (displays current file progress, e.g., `12 files`; clicking opens a slide-out file list on the left supporting toggling between `Recommended Reading Order` / `Directory Tree`, with each item showing `+add/-del`, walkthrough status dot, and review comment count).
3. **View Filter segmented control**: `All` | `Walkthrough Only` | `Reviews Only` | `Selected Only (N)` + severity dropdown filter.
4. **Diff Mode toggle**: `Unified` | `Split`.
5. **Two decoupled core AI buttons on the right**:
   * **`AI Code Walkthrough` button**: clicking calls `POST .../explain` (generates only for incomplete files; an adjacent small dropdown supports "Force Full Re-walkthrough"); while running, turns into a progress pill + red "Cancel" icon.
   * **`AI Code Review` button**: clicking calls `POST .../review` (can run independently of walkthrough; while running, displays in real time the cross-file tool the Agent is currently invoking, such as `search_code ...`, + "Cancel" button).

### 3.2 Two-Column Core Canvas (Left Code Diff + Right Stacked Walkthrough/Review Cards)
Vertically arranges one `FileSection` per file (skips `isIgnored` files by default, providing a collapsible section at the bottom: "N generated/lock files ignored, click to expand"). Each `FileSection` contains:
* **File Header Sticky Bar**: file path, status badge (`M`/`A`/`D`/`R`), non-business badge (e.g., `Tests/Docs · File-Level Walkthrough`), `+add / -del`, small icon buttons for single-file "Re-walkthrough" and "Single-File Review", and a collapse/expand button.
* **Main Two-Column Layout (Grid: left `minmax(0, 1.35fr)`, right `minmax(360px, 0.85fr)`, gap `16px`)**:
  * **Left: Code Diff View (`components/diff/DiffViewer.tsx`)**
    * Uses `shiki` (asynchronously cached highlight tokens) to render monospace code (`JetBrains Mono / Menlo / monospace`, `12.5px`, `line-height: 1.55`).
    * Soft green background for added lines, soft red background for deleted lines; each row shows dual-column line numbers (old line number `LEFT` / new line number `RIGHT`).
    * **Manual line selection for new review comments**: hovering over the line-number column reveals a `+` icon; clicking a single line, or holding `Shift` and clicking start and end lines, opens a lightweight inline form (select severity, enter title and Markdown body, submit to call `POST .../comments`).
    * **Existing remote comment hint**: if GitHub remote comments exist on the file/line, displays a light-gray collapsible bar "Existing GitHub Comment (author)" below the line or in the file header, clearly distinguished from local review comments.
    * **Anchor highlighting**: when `activeAnchor` hits a line range in the current file, adds a prominent blue/amber left vertical bar and soft background highlight to those lines and invokes `scrollIntoView({ behavior: 'smooth', block: 'center' })`.
  * **Right: Stacked Walkthrough & Review Column (`components/cards/FileCardsColumn.tsx`)**
    * **Ordering and stacking rules**:
      1. Pin file-level walkthrough cards (`granularity === 'file'`) and file-level review comments (`anchorType === 'file'`) at the top.
      2. Interleave and stack all remaining chunk-level walkthrough cards (`ExplanationBlock`) and line-level review comment cards (`ReviewComment`) **in ascending order of anchored start line** (when sharing the same start/end lines, walkthrough cards appear above review comments; clearly distinguished by visual styling: walkthrough cards have a neutral slate-blue border + book icon; review comments have a severity-colored border bar + checkbox).
      3. Filter displayed cards in real time according to `viewFilter` (`all` / `explanations` / `reviews` / `selected`) and `severityFilter`.
    * **Bidirectional interaction**: clicking any card on the right sets `activeAnchor` to highlight and scroll to the corresponding code lines on the left; clicking a code block covered by a card on the left highlights the corresponding card on the right.

### 3.3 Review Comment Card (`components/cards/ReviewCommentCard.tsx`)
Each review comment must provide the following complete capabilities:
1. **Top bar**:
   * **Publish checkbox** (`<input type="checkbox">`, **unchecked by default after AI generation**; if `isOutdated === true` or `publishedReviewId !== null`, disable the checkbox and display an explanatory tooltip).
   * Severity badge (`Blocker` red / `Bug` orange-red / `Suggestion` blue / `Nitpick` gray / `Question` purple).
   * Line anchor badge (e.g., `R:42-48` or `File-level`; if `lineAdjustedNote` is non-empty, display a Line Number Correction indicator icon that shows the reason on hover).
   * Source tag (`AI` / `Manual`) + status tag (`Outdated` / `Published`).
2. **Body area**: displays the title and Markdown-rendered body; clicking "Edit" switches to a title input + Markdown `textarea` + "Save / Cancel" (saving calls `PATCH /api/comments/:id`).
3. **Bottom action bar**:
   * **"Discuss with AI (N)"** button (`N` is the number of existing conversation messages; clicking opens the right-side AI Discussion Drawer).
   * "Edit" and "Delete" buttons.

### 3.4 Right-Side AI Discussion Drawer (`components/drawer/CommentDiscussionDrawer.tsx`)
* Slides out from the right side of the screen when `activeDiscussionCommentId !== null` (width `460px`, fixed positioning `fixed right-0 top-0 bottom-0 z-40`, **never squeezing or breaking left-right line alignment on the main canvas**).
* Top displays a summary card for the review comment being discussed (file, line numbers, title, body).
* Middle renders the multi-turn conversation stream (loaded via `GET /api/comments/:id/threads`):
  * Displays collapsible traces of read-only tool calls executed live by the AI (e.g., `Inspected src/service.ts:40-90`).
  * If an assistant reply contains `suggestedRevision`, highlights and renders a **"One-Click Update Review Comment"** button at the bottom of the card (clicking directly calls `PATCH /api/comments/:id` to replace the title and body and displays a success Toast).
* Bottom multi-line input box (`Cmd/Ctrl + Enter` to send; calls `POST /api/comments/:id/discuss` and streams `text_delta`).

### 3.5 Bottom-Right Floating Dual Buttons and Publish Modals (`components/modals/`)
A dual-button floating bar is fixed at the bottom-right corner of the detail page (`fixed right-6 bottom-6 z-30`):
1. **"Summarize All Comments" button** (displays the current count of selected comments, e.g., `Summarize All Comments (3)`):
   * Clicking opens the summary modal: if `draftSummary` already exists, pre-populates it directly; provides an "AI Generate / Re-summarize" button (calls `POST .../summarize-review` to stream into the Markdown editor), manual editing & saving (`PUT .../draft-summary`), and a "Clear Summary" button.
2. **"Publish Review Comments" primary button**:
   * Clicking opens the **Publish Review Confirmation Modal**:
     * Radio group to select Review type: `Comment`, `Approve`, `Request Changes`, `Pending Draft (Save as GitHub Draft)`.
     * Displays an optional summary preview box (editable directly or left empty, with an explicit hint: "GitHub allows publishing inline comments without a summary").
     * Displays the list of checked review comments to be published in this submission (each item can be temporarily unchecked, showing filename and line numbers).
     * Validation guard: if `REQUEST_CHANGES` is selected with an empty summary and 0 checked comments, disable submission and show a prompt; for all other valid combinations, clicking "Confirm & Publish to GitHub" calls `POST .../publish-review`, displays a direct link to the GitHub Review upon success, and refreshes local published statuses.

---

## 4. Settings Page (`pages/SettingsPage.tsx`)
Organized into 4 clear Tabs:
1. **GitHub Authentication**: toggle between `Personal Access Token (PAT)` / `Reuse Local gh CLI`; displays the currently signed-in username and a connection test button; leaving the PAT input empty when saving preserves the existing stored value.
2. **Managed Cache Directory**: path input (with suggested default), disk usage statistics (total size, repository count, Worktree list), auto-reclaim retention days setting, and single-item / bulk "Clean Cache" buttons.
3. **AI Models & Agents**: Provider card list (add/edit/delete/connectivity test modal), plus dropdowns to separately assign the "Default Walkthrough & Summary Model" and "Default Review & Discussion Model".
4. **Prompts & Filter Rules**: 4 rich-text prompt editors (Summary, Walkthrough Granularity, Code Review, Review Summary) + "Restore Defaults" button, plus newline-separated list editors for `ignorePatterns` and `nonBusinessPatterns`.
