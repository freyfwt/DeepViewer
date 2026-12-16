# 02. GitHub Integration, Local Git Managed Cache, and Diff Line Number Correction Specification

> This module is responsible for two tasks: (1) communicating with GitHub via `GitHostProvider`; (2) maintaining Bare Repos + Detached Worktrees in a user-configured local Managed Cache Directory, and accurately parsing Diffs along with valid GitHub review comment line numbers.

---

## 1. Git Hosting Platform Abstraction and GitHub Implementation (`packages/server/src/host/`)

### 1.1 `host/types.ts` — `GitHostProvider` Interface
```ts
export interface GitHostProvider {
  readonly host: 'github';
  getAuthStatus(): Promise<{ authenticated: boolean; mode: 'pat' | 'gh_cli' | 'none'; username?: string; scopes?: string[] }>;
  getRepoMeta(owner: string, repo: string): Promise<{ defaultBranch: string; isPrivate: boolean; cloneUrl: string }>;
  listPullRequests(owner: string, repo: string, opts: {
    state: 'open' | 'closed' | 'all';
    author?: string;
    reviewRequested?: boolean; // When true, filter by the currently authenticated user
    page?: number;
    perPage?: number;
  }): Promise<Omit<PrListItem, 'localStatus'>[]>;
  getPullRequest(owner: string, repo: string, prNumber: number): Promise<RemotePrMeta>;
  listPullRequestComments(owner: string, repo: string, prNumber: number): Promise<RemotePrComment[]>;
  publishReview(input: {
    owner: string;
    repo: string;
    prNumber: number;
    commitId: string;
    event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' | 'PENDING_DRAFT';
    body?: string;
    comments: Array<{
      path: string;
      body: string;
      side: 'LEFT' | 'RIGHT';
      line?: number;          // Required for line-level comments; omit line/start_line for file-level comments
      startLine?: number;     // Only passed for multi-line comments when startLine < line
      startSide?: 'LEFT' | 'RIGHT';
      subjectType?: 'line' | 'file';
    }>;
  }): Promise<{ reviewId: string; htmlUrl: string }>;
}
```

### 1.2 `host/github-auth.ts` — Token Resolution Rules
Implement `resolveGithubToken(settingsRepo): Promise<{ token: string | null; mode: 'pat' | 'gh_cli' | 'none' }>`:
1. If `githubAuthMode === 'pat'` is configured, decrypt and read the PAT from the DB; if present, return `{ token, mode: 'pat' }`.
2. If `githubAuthMode === 'gh_cli'` is configured (or when the mode is `'none'` and the frontend explicitly triggers detection), execute the child process `execFile('gh', ['auth', 'token'], { timeout: 5000 })`; if the trimmed output is non-empty, return `{ token, mode: 'gh_cli' }`.
3. Never print plaintext `token` values in any logs, error messages, or API responses.

### 1.3 `host/github.provider.ts` — Key Implementation Details
* **Fetching Existing Comments** (`listPullRequestComments`): Fetch both categories of comments in parallel and merge the results (for UI display and for feeding to the AI to avoid duplicates):
  1. `octokit.pulls.listReviewComments({ owner, repo, pull_number, per_page: 100 })` (code line-level review comments; extract `path`, `side`, `line ?? original_line`, `body`).
  2. `octokit.issues.listComments({ owner, repo, issue_number: prNumber, per_page: 100 })` (top-level PR comments; set `filePath = null`).
* **Publishing an Official Review (`publishReview`) — Must Strictly Follow GitHub REST API Rules**:
  * Call `octokit.pulls.createReview`:
    * `commit_id`: The current `headSha`.
    * `event`:
      * If `input.event === 'PENDING_DRAFT'`: **never pass the `event` field** (per the GitHub API specification, omitting `event` creates a Pending Review draft that the user can double-check and submit on the GitHub web UI).
      * Otherwise, pass `'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'`.
    * `body`: If `input.body?.trim()` is non-empty, pass that string; if empty while `comments.length > 0` and `event === 'COMMENT' || event === 'APPROVE'`, pass `undefined` or `''` (GitHub allows posting one or more inline comments without a top-level summary; note that `REQUEST_CHANGES` requires at least one of `body` or `comments` to be non-empty on GitHub, which must be caught by pre-flight validation).
    * `comments` array mapping:
      * **Single-line comment** (`subjectType === 'line'` and no `startLine` or `startLine === line`): `{ path, side, line, body }` (**never pass `start_line` equal to `line`**, or GitHub will return 422!).
      * **Multi-line comment** (`startLine < line`): `{ path, side, line, start_line: startLine, start_side: startSide ?? side, body }`.
      * **File-level fallback comment** (`subjectType === 'file'`): `{ path, subject_type: 'file', body }` (omit `line` and `side`).
  * If the call returns 422, parse `err.response?.data?.errors`, wrap it as `GITHUB_API_ERROR`, and return it to the frontend so it clearly displays which comment failed.

---

## 2. Local Git Managed Cache Engine (`packages/server/src/git/`)

### 2.1 `git/exec.ts` — Safe Subprocess Wrapper
* Always use `child_process.spawn` (**never use `exec` with string interpolation to prevent command injection**), passing an argument array `args: string[]`.
* Always inject environment variables: `GIT_TERMINAL_PROMPT=0` (prevents git from hanging while waiting for password prompts) and `LC_ALL=C` (ensures English output for reliable parsing).
* **Secure Authentication Injection for Private Repositories**:
  ```ts
  export function buildGitAuthArgs(token: string | null): string[] {
    if (!token) return [];
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    return ['-c', `http.extraHeader=AUTHORIZATION: basic ${basic}`];
  }
  ```
  * These arguments are only passed at runtime as CLI flags to `git clone`/`git fetch` and are **never written to `.git/config`**; whenever logging debug output, `AUTHORIZATION: basic ...` must be sanitized and replaced with `[REDACTED]`.
* Concurrency locking: Maintain an in-memory `Promise` mutex queue keyed by `${host}/${owner}/${repo}` to prevent concurrent `fetch` / `worktree add` operations on the same repository from causing `.git/index.lock` conflicts.

### 2.2 `git/cache-manager.ts` — Bare Repo + Worktree Full Lifecycle
Path helper functions (strictly validate that `cacheDir` is configured and non-empty, otherwise throw `CACHE_DIR_NOT_CONFIGURED`):
* `getBareRepoDir(cacheDir, host, owner, repo)` → `path.join(cacheDir, 'repos', host, owner, `${repo}.git`)`
* `getWorktreeDir(cacheDir, host, owner, repo, prNumber)` → `path.join(cacheDir, 'worktrees', host, owner, repo, `pr-${prNumber}`)`

**Exact Steps for Core Method `ensurePrWorktree(params, onProgress)`**:
1. **Prepare Directories**: Run `fs.mkdir(path.dirname(bareDir), { recursive: true })` and `fs.mkdir(path.dirname(worktreeDir), { recursive: true })`.
2. **Step 1 — Ensure the Bare Repository Exists**:
   * Check whether `path.join(bareDir, 'HEAD')` exists.
   * If not, emit progress `stage: 'clone'` and execute:
     ```text
     git [...authArgs] clone --bare --filter=blob:none https://github.com/<owner>/<repo>.git <bareDir>
     ```
3. **Step 2 — Fetch PR Head and Base**:
   * Emit progress `stage: 'fetch'` and execute:
     ```text
     git -C <bareDir> [...authArgs] fetch --no-tags origin \
       +refs/pull/<prNumber>/head:refs/deepviewer/pr/<prNumber>/head \
       <baseSha>
     ```
   * Fallback: If the target repository disables fetching directly by SHA and `<baseSha>` fails, fall back to `fetch --no-tags origin +refs/pull/<prNumber>/head:refs/deepviewer/pr/<prNumber>/head +refs/heads/<baseRef>:refs/deepviewer/pr/<prNumber>/base`.
4. **Step 3 — Create or Update Detached Worktree**:
   * Emit progress `stage: 'checkout'`.
   * Run `git -C <bareDir> worktree prune` to clean up stale metadata.
   * If `<worktreeDir>/.git` already exists:
     * Check whether the current `HEAD` equals `<headSha>`; if not, run `git -C <worktreeDir> checkout --detach --force <headSha>` and `git -C <worktreeDir> clean -fd`.
   * If `<worktreeDir>` does not exist (or is corrupted / missing `.git`):
     * If a residual directory exists, first run `fs.rm(worktreeDir, { recursive: true, force: true })`, then execute:
       `git -C <bareDir> worktree add --detach --force <worktreeDir> <headSha>`
5. **Step 4 — Record Last Access Timestamp**: Write `<worktreeDir>/.deepviewer-atime` (or update the timestamp in the DB), and return `{ bareDir, worktreeDir, headSha, mergeBaseSha }`.
   * Compute `mergeBaseSha` via `git -C <bareDir> merge-base <baseSha> <headSha>` (falling back to `baseSha` on failure) to generate an accurate three-dot Diff.

**Cache Statistics and Cleanup Methods**:
* `getCacheStats(cacheDir)`: Scan `<cacheDir>/repos` and `<cacheDir>/worktrees`, aggregating total byte size, repository count, and the list of worktrees (including path, size, and last access time).
* `pruneCache(cacheDir, { olderThanDays?: number; targetWorktreePath?: string })`: Remove each target worktree via `git -C <bareDir> worktree remove --force <wt>` (falling back directly to `fs.rm` if the bare repo does not exist), and finish with `worktree prune`.

---

## 3. Unified Diff Parser and Valid GitHub Line Number Index (`git/diff-parser.ts`)

### 3.1 Exact Git Commands for Generating Raw Diffs
Run against `bareDir` (or `worktreeDir`):
```text
git -C <bareDir> diff --unified=3 --no-color --no-ext-diff -M --raw --patch <mergeBaseSha> <headSha>
```
In practice, splitting into two commands is recommended for clarity and reliability:
1. Metadata and Blob SHAs: `git -C <bareDir> diff --raw -z -M --no-abbrev <mergeBaseSha> <headSha>`
   * Accurately retrieves `oldBlobSha`, `newBlobSha`, `status` (`A`/`M`/`D`/`Rxxx`), `oldPath`, and `newPath` for each file (`-z` prevents escaping issues with non-ASCII characters or spaces in filenames).
2. Full Patch: `git -C <bareDir> diff --unified=3 --no-color --no-ext-diff -M <mergeBaseSha> <headSha>`

### 3.2 Patch State-Machine Parsing Rules (Never Cut Corners with Fragile Regex Splitting)
Scan the Patch output line by line on `\n`, maintaining `currentFile` and `currentHunk`:
1. **File Header**: When a line starts with `diff --git `, start a new file block; parse `--- a/...` / `+++ b/...` / `rename from ` / `rename to ` / `Binary files ... differ` (setting `isBinary = true`).
2. **Hunk Header**: Match the regular expression:
   ```ts
   const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
   ```
   * `oldStart = Number(m[1])`, `oldLines = m[2] !== undefined ? Number(m[2]) : 1`
   * `newStart = Number(m[3])`, `newLines = m[4] !== undefined ? Number(m[4]) : 1`
   * Initialize cursors: `oldCur = oldStart`, `newCur = newStart`.
3. **Hunk Line Contents**:
   * Leading character `' '` (context line):
     `{ type: 'context', content: line.slice(1), oldLine: oldCur, newLine: newCur }`; then `oldCur++`, `newCur++`.
   * Leading character `'-'` (deleted line):
     `{ type: 'delete', content: line.slice(1), oldLine: oldCur, newLine: null }`; then `oldCur++`.
   * Leading character `'+'` (added line):
     `{ type: 'add', content: line.slice(1), oldLine: null, newLine: newCur }`; then `newCur++`.
   * Leading character `'\\'` (e.g., `\ No newline at end of file`): skip without incrementing line numbers.
4. **Hash Computation**:
   * `hunkHash = sha256(hunk.header + '\n' + hunk.lines.map(l => l.type[0] + l.content).join('\n')).slice(0, 16)`
   * `fileHunkHash = sha256(file.hunks.map(h => h.hunkHash).join('|')).slice(0, 16)`
5. **Valid Line Number Set Extraction (Exact GitHub API Definition)**:
   * `legalLeftLines`: Deduplicated ascending list of all line numbers where `oldLine !== null` across all hunks of the file (including both `delete` and `context` lines).
   * `legalRightLines`: Deduplicated ascending list of all line numbers where `newLine !== null` across all hunks of the file (including both `add` and `context` lines).
6. **Filtering and Business-Relevance Tagging**:
   * Using `minimatch(file.path, pattern, { dot: true })`:
     * Matches any pattern in `settings.ignorePatterns` → `isIgnored = true`
     * Matches any pattern in `settings.nonBusinessPatterns` → `isNonBusiness = true`

---

## 4. GitHub Review Line Number Validator and Line Number Correction (`git/line-validator.ts`)

When generating review comments, AI occasionally drifts by 1–3 lines or spans across hunk boundaries. **Every AI-generated review comment must pass through `validateAndClampAnchor(diffFiles, candidate)` both before database persistence and before publishing**:

```ts
export interface AnchorCandidate {
  filePath: string;
  side: 'LEFT' | 'RIGHT';
  startLine: number | null;
  endLine: number | null;
}

export interface ValidatedAnchor {
  anchorType: 'line' | 'file';
  side: 'LEFT' | 'RIGHT';
  startLine: number | null;
  endLine: number | null;
  lineAdjustedNote: string | null; // null if unchanged; human-readable explanation when corrected or downgraded
}
```

### Exact Line Number Correction Algorithm (Execute in Order; Do Not Omit Any Step)
1. Look up `file = diffFiles.find(f => f.path === candidate.filePath)`. If the file is not found, or `file.isBinary`, or `file.hunks.length === 0` → return a file-level downgrade: `{ anchorType: 'file', side: 'RIGHT', startLine: null, endLine: null, lineAdjustedNote: 'Target line is outside the Diff change range; automatically downgraded to a file-level comment' }`.
2. Normalize inputs:
   * If `endLine === null && startLine !== null`, set `endLine = startLine`.
   * If `startLine === null && endLine !== null`, set `startLine = endLine`.
   * If both are `null`, directly return a file-level comment (`lineAdjustedNote: null`).
   * If `startLine > endLine`, swap them.
3. Select the valid line list `legal = candidate.side === 'LEFT' ? file.legalLeftLines : file.legalRightLines`; if `legal.length === 0` (for example, the AI mistakenly marked `LEFT` on a newly added file, or `RIGHT` on a deleted file), attempt to switch to the opposite side; if both sides are empty, downgrade to a file-level comment.
4. **Find a Matching Hunk**:
   * For each `hunk`, extract its ascending array of valid line numbers `hunkLines` on the selected `side`.
   * If `endLine` itself is present in some `hunkLines`:
     * If `startLine` is also in **the same `hunkLines`** → **fully valid**! Return `{ anchorType: 'line', side, startLine, endLine, lineAdjustedNote: null }` unchanged.
     * If `startLine` is not in the same hunk (the AI selected lines across hunks, which causes GitHub to return 422): clamp `startLine` to the smallest valid line of that hunk `Math.max(startLine, hunkLines[0])`, and record `lineAdjustedNote: 'Multi-line comment spanned multiple hunks; automatically clamped within a single Diff hunk'`.
5. **±3-Line Nearest-Neighbor Snapping**:
   * If `endLine` is not in any `hunkLines`, find the valid line `nearestEnd` in the file-wide `legal` set with the smallest absolute difference from `endLine`.
   * If `Math.abs(nearestEnd - endLine) <= 3`:
     * Locate the hunk containing `nearestEnd` and clamp `startLine` into that hunk's valid line set as well (if `startLine > nearestEnd`, set `startLine = nearestEnd`).
     * Return `anchorType: 'line'` and set `lineAdjustedNote: \`Original line L${candidate.endLine} is outside the Diff context; automatically corrected to nearest valid line L${nearestEnd}\``.
6. **Fallback Downgrade**: If the nearest valid line is more than 3 lines away (`> 3`), do not force a misplaced attachment; directly downgrade to `{ anchorType: 'file', side, startLine: null, endLine: null, lineAdjustedNote: \`Original line L${candidate.endLine} is too far from any Diff hunk; downgraded to a file-level comment\` }`.
