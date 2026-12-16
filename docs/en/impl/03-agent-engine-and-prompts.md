# 03. Agent Engine, Read-Only Code Toolbox, and Prompt Specification

> This module (`packages/server/src/agent/`) is the intelligence core of DeepViewer. The Implementation Agent must strictly adhere to tool sandbox boundaries, dual-protocol (OpenAI / Anthropic) adaptation details, and the structured JSON validation and retry workflow.

---

## 1. `AgentProvider` Abstraction and Registry (`agent/types.ts`, `agent/registry.ts`)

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
    providerConfig: ResolvedProviderConfig, // includes decrypted apiKey
    input: AgentTaskInput,
    signal: AbortSignal,
  ): AsyncIterable<AgentInternalEvent>;
}
```
* `registry.ts` dispatches based on `providerConfig.kind`:
  * `'builtin_llm'` → `BuiltinLlmAgentProvider` (fully implemented in v0.1).
  * `'http_agent'` / `'cli_agent'` → reserved placeholder classes that throw a clear `NOT_IMPLEMENTED` error when invoked in v0.1, keeping the interface stable for seamless integration in v0.2.

---

## 2. Strictly Read-Only Worktree Tool Sandbox (`agent/tools.ts`)

### 2.1 Path Safety Guard (All tools involving file paths must pass through this function first)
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

### 2.2 Six Standard Read-Only Tools Exposed to the LLM
All tools return string results. If a single call's output exceeds **12,000 characters**, it is truncated and suffixed with `[truncated: output exceeded 12000 chars]` to prevent overflowing the model's context window.

1. **`read_file`**
   * Parameters: `{ path: string, startLine?: number (default 1), endLine?: number (default startLine+199) }`
   * Constraints: Returns at most 300 lines per call; each line is prefixed with a 1-based line number `L<n>: <text>`; returns an error message if a binary file is encountered (first 8KB contains `\0`).
2. **`search_code`**
   * Parameters: `{ query: string, glob?: string, isRegex?: boolean (default false), maxResults?: number (default 40) }`
   * Implementation: Detects and prefers `rg --line-number --no-heading --max-count 10 --max-columns 200` (adds `--fixed-strings` when `isRegex=false`, and `--glob <glob>` when `glob` is provided); if `rg` is not installed (`ENOENT`), automatically falls back to `git -C <worktreeDir> grep -n -I` (adding `-F` when `isRegex=false`).
   * Limit: Returns at most `Math.min(maxResults, 60)` matches in the format `<relPath>:<line>: <snippet>`.
3. **`list_dir`**
   * Parameters: `{ path?: string (default "."), depth?: number (default 2, max 3) }`
   * Implementation: Recursively lists directories while automatically skipping `.git`, `node_modules`, `dist`, `build`, `.venv`, and `__pycache__`, returning at most 200 entries.
4. **`find_files`**
   * Parameters: `{ pattern: string }` (glob matching repository paths using `git -C <worktreeDir> ls-files` + `minimatch`, returning at most 100 entries).
5. **`git_show_base`**
   * Parameters: `{ path: string, startLine?: number, endLine?: number }`
   * Implementation: Runs `git -C <bareDir> show <mergeBaseSha>:<relPath>` to read the pre-change version, returning `startLine..endLine` (at most 250 lines) with line numbers.
6. **`git_blame`**
   * Parameters: `{ path: string, startLine: number, endLine: number }`
   * Constraints: `endLine - startLine <= 80`; executes `git -C <worktreeDir> blame -L <start>,<end> --porcelain <relPath>` and formats it concisely as `L<n> (<shortSha> <author> <YYYY-MM-DD>): <code>`.

---

## 3. Dual-Protocol LLM Client and Agent Loop (`agent/llm-clients/` & `agent/builtin.provider.ts`)

### 3.1 Unified Internal Message Model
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
* Request URL: `${baseUrl.replace(/\/+$/, '')}/chat/completions` (uses native `fetch`, supporting `signal` cancellation and `extraHeaders`).
* Headers: `Authorization: Bearer ${apiKey}`, `Content-Type: application/json`.
* Supports `tools` (standard Function Calling format); streaming can be enabled or disabled when no `tools` are passed or during the final plain-text/JSON phase (recommendation: enable `stream: true` for `comment_discuss` to push `text_delta`, while using non-streaming or parsed `tool_calls` during tool loops for other structured JSON tasks to avoid streaming `tool_call` fragmentation bugs in compatible gateways).
* Error handling: On non-2xx responses, read the response text, strip any sensitive headers, and throw `LLM_API_ERROR` (with the HTTP status code and upstream error message).

### 3.3 Anthropic Client (`anthropic.client.ts`)
* Request URL: `${baseUrl.replace(/\/+$/, '')}/v1/messages` (if `baseUrl` already ends with `/v1`, append `/messages` directly).
* Headers: `x-api-key: ${apiKey}`, `anthropic-version: 2023-06-01`, `Content-Type: application/json`.
* Mapping details (error-prone—must be strictly implemented):
  * Extract `system` messages into the top-level `system` field rather than placing them inside `messages`.
  * Map `assistant` messages with `toolCalls` to `content: [{ type: 'text', ... }, { type: 'tool_use', id, name, input }]`.
  * Consecutive `role: 'tool'` results must be **merged into a single `role: 'user'` message** whose `content` is multiple `{ type: 'tool_result', tool_use_id, content }` blocks (Anthropic requires `user`/`assistant` turns to strictly alternate).

### 3.4 Agent Tool Loop and JSON Repair Mechanism (`builtin.provider.ts`, `json-repair.ts`)
All tasks requiring structured JSON output (`pr_summary`, `file_explanation`, `pr_review`) share the core function `runStructuredAgentLoop<T>(opts)`:
1. Maintain `messages: LlmMessage[]`, iterating `step = 0 .. maxToolSteps - 1`:
   * Check `signal.aborted` at the start of each iteration; if aborted, immediately throw `TASK_ABORTED`.
   * Invoke the LLM Client; accumulate `inputTokens` / `outputTokens`.
   * If `toolCalls.length > 0` is returned:
     * Push the assistant message onto `messages`.
     * Execute read-only tools sequentially (push an SSE `tool_call` event before each tool invocation with a summary such as `read_file src/auth.ts:1-120`; if a tool throws an error, return the error text to the model as the tool result instead of crashing the task).
     * When the model is still calling tools at `step === maxToolSteps - 1`, append a `user` prompt: "You have reached the tool-call step limit. Immediately output the final JSON based on the available information without calling any further tools." and pass `tools: []` for the final generation.
   * If there are no `toolCalls`, capture `stepResult.content` and break out of the tool loop into the JSON validation phase.
2. **JSON Extraction and 1 Automatic Repair (`json-repair.ts`)**:
   * `extractJson(text)`: Prefer extracting the last ```` ```json ... ``` ```` code block; if no code block exists, locate the outermost `{ ... }` or `[ ... ]` substring and call `JSON.parse`.
   * Validate using the target `ZodSchema.safeParse(parsed)`.
   * **If parsing or Zod validation fails**: format the specific error details (`zodError.issues`) into an appended `user` message: "Your output failed format validation: <error details>. Output only pure JSON conforming to the required schema without any additional explanatory text." Retry at most **1 time** with `tools: []`; if it still fails, throw `LLM_API_ERROR`.

---

## 4. Five AI Task Orchestrations and Default Prompt Specification (`defaults/prompts.ts` & `agent/tasks/`)

### 4.1 Task 1: `pr_summary` (Overview Summary + Recommended Reading Order)
* **Input context**: PR title, description, branches, changed file list (including `status`, `additions`, `deletions`, `isNonBusiness`), and a truncated core Diff overview (at most 40,000 characters total; when over the limit, prioritize retaining non-ignored business file diffs and inform the Agent it can use `read_file` to inspect omitted details).
* **Language injection**:
  * `zh`: Use Simplified Chinese throughout (preserve code identifiers verbatim).
  * `en`: Use English throughout.
  * `bilingual`: For each field, provide Simplified Chinese first, followed by a blank line and the corresponding English version.
* **Mandatory Output JSON Schema**:
  ```json
  {
    "motivation": "string (Markdown, high-level summary of the PR motivation)",
    "keyChanges": ["string (1-2 sentences summarizing each core change)"],
    "impact": "string (potential impact scope, compatibility notes, or key risks to watch)",
    "readingOrder": [
      { "filePath": "string", "category": "core|adapter|config|test|docs", "reason": "string" }
    ]
  }
  ```
* **Post-processing completion**: If the AI omits any non-ignored files, the code automatically appends the missing files in alphabetical order to the end of `readingOrder` (inferring `category` from `isNonBusiness`) to guarantee list completeness.

### 4.2 Task 2: `file_explanation` (Per-File Streaming Code Walkthrough)
* **Orchestration rules**:
  * In the outer loop, `ai.routes.ts` iterates through target files (skipping `isIgnored === true` or `isBinary === true` and marking `status='skipped'`), running them concurrently in recommended reading order with `p-limit(2)`; **immediately upon completing each file, it writes to SQLite `file_explanations` and pushes a `file_explanation` SSE event**, ensuring progress is never lost when returning to the page.
  * If the frontend does not pass `force: true`, files with an existing `status='completed'` cache entry are skipped and only incomplete/failed files are executed; supports passing `filePaths: string[]` to re-run only specified individual files.
* **Default granularity prompt (`DEFAULT_EXPLAIN_GRANULARITY_PROMPT`)**:
  > 1. If the current file is marked as [Non-business code (tests/docs/config/build scripts)], use **file-level granularity**: output only 1 block with `granularity: "file"` (`startLine: null, endLine: null`), concisely summarizing what changed in the file and how it relates to this PR, without expanding line by line.
  > 2. If the current file is [Business code], use **Semantic Change Block granularity**: split the Diff into logical units of intent (roughly 3–10 lines per block as a guideline, adjusting flexibly for logical completeness rather than mechanically slicing by line count), explaining for each block "what changed (`content`)" and "why it was changed / its business significance (`meaning`)".
  > 3. Whenever you need to understand callers or data structure definitions, proactively use `read_file` / `search_code` to verify before explaining; do not guess non-existent context.
* **Mandatory Output JSON Schema**:
  ```json
  {
    "granularityMode": "file | chunk",
    "blocks": [
      {
        "granularity": "file | chunk",
        "side": "RIGHT | LEFT",
        "startLine": 12,
        "endLine": 20,
        "title": "Short heading (concise phrase)",
        "content": "Precise description of the changed content",
        "meaning": "Business/architectural purpose and significance of this change"
      }
    ]
  }
  ```

### 4.3 Task 3: `pr_review` (Repository-Wide Context Deep Code Review)
* **Orchestration rules**:
  * Allows passing `filePaths?: string[]` (defaults to reviewing all non-ignored and non-binary files).
  * When there are too many files (e.g., > 15 business files), automatically batches them by module/directory (each batch Diff <= 35,000 characters). Immediately after each batch finishes, line numbers are validated via `validateAndClampAnchor`, written to SQLite (**`selected_for_publish` forced to `0`**), and streamed in real time via SSE as individual `review_comment` events.
  * The input explicitly includes each file's `legalLeftLines` / `legalRightLines` range hints along with `remoteComments` (explicitly instructing: "The following issues have already been discussed in the PR; do not raise duplicates unless there are brand-new findings").
* **Default review prompt (`DEFAULT_REVIEW_PROMPT`)**:
  > You are a rigorous senior code review expert. Combine the PR Diff with the local codebase tools (`read_file`, `search_code`, `git_show_base`, `git_blame`) to perform cross-file verification.
  > Focus on identifying: logic bugs and missed edge cases, broken caller contracts, concurrency/race conditions/resource leaks, security vulnerabilities, missing error handling, performance regressions, and obvious design smells.
  > Principle: **Quality over quantity**—only raise genuine issues verified with cross-file evidence; do not nitpick code formatting (leave that to the linter); line numbers must strictly come from legal Diff lines.
* **Mandatory Output JSON Schema**:
  ```json
  {
    "comments": [
      {
        "filePath": "string",
        "side": "RIGHT | LEFT",
        "startLine": 42,
        "endLine": 48,
        "severity": "blocker | bug | suggestion | nitpick | question",
        "title": "One-sentence takeaway",
        "body": "Markdown body: issue description, cross-file evidence, and concrete fix suggestions (may include ```suggestion code blocks)"
      }
    ]
  }
  ```

### 4.4 Task 4: `comment_discuss` (Single Review Comment Multi-Turn AI Discussion Drawer)
* **Context**: Full text of the current `ReviewComment` + Diff snippet of the corresponding file + historical `comment_threads` conversation + the user's latest message; **retains all 6 read-only Worktree tools** (when the user pushes back with "upstream already validates this", the Agent can search callers on the spot and either concede or provide evidence).
* **Response capabilities**: Supports streaming `text_delta` for natural-language answers; if the conversation reaches a conclusion to revise the review comment, the model is encouraged to append an optional marker block at the end of its reply:
  ````markdown
  <suggested_revision>
  {"title": "Revised title", "body": "Revised full comment body"}
  </suggested_revision>
  ````
  The backend parses the `suggestedRevision` field and persists it to the database, and the frontend uses it to render a "One-Click Update Review Comment" button.

### 4.5 Task 5: `review_summary` (Summarize All Selected Review Comments)
* Input: PR title + all review comments currently marked `selectedForPublish === true` (title, file, line numbers, severity, body).
* Output: A concise, polite, structured Markdown review summary (ready to post directly as the GitHub Review Body); the backend also saves it to `review_drafts.summary_body`.
