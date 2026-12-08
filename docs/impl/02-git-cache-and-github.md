# 02. GitHub 接入、本地 Git 托管缓存与 Diff 行号纠偏规范

> 本模块负责两件事：(1) 通过 `GitHostProvider` 与 GitHub 通信；(2) 在用户指定的本地缓存目录中维护 Bare Repo + Detached Worktree，并精确解析 Diff 与 GitHub 合法评论行号。

---

## 1. Git 托管平台抽象与 GitHub 实现 (`packages/server/src/host/`)

### 1.1 `host/types.ts` — `GitHostProvider` 接口
```ts
export interface GitHostProvider {
  readonly host: 'github';
  getAuthStatus(): Promise<{ authenticated: boolean; mode: 'pat' | 'gh_cli' | 'none'; username?: string; scopes?: string[] }>;
  getRepoMeta(owner: string, repo: string): Promise<{ defaultBranch: string; isPrivate: boolean; cloneUrl: string }>;
  listPullRequests(owner: string, repo: string, opts: {
    state: 'open' | 'closed' | 'all';
    author?: string;
    reviewRequested?: boolean; // 为 true 时按当前登录用户过滤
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
      line?: number;          // 行级评论必填；文件级评论不传 line/start_line
      startLine?: number;     // 仅多行且 startLine < line 时传
      startSide?: 'LEFT' | 'RIGHT';
      subjectType?: 'line' | 'file';
    }>;
  }): Promise<{ reviewId: string; htmlUrl: string }>;
}
```

### 1.2 `host/github-auth.ts` — Token 解析规则
实现 `resolveGithubToken(settingsRepo): Promise<{ token: string | null; mode: 'pat' | 'gh_cli' | 'none' }>`：
1. 若设置 `githubAuthMode === 'pat'`，从 DB 解密读取 PAT；若存在则返回 `{ token, mode: 'pat' }`。
2. 若设置 `githubAuthMode === 'gh_cli'`（或模式为 `'none'` 时可由前端主动调用检测），执行子进程 `execFile('gh', ['auth', 'token'], { timeout: 5000 })`，trim 输出非空则返回 `{ token, mode: 'gh_cli' }`。
3. 严禁在任何日志、错误信息或 API 响应中打印 `token` 明文。

### 1.3 `host/github.provider.ts` — 关键接口实现细节
* **获取已有评论**（`listPullRequestComments`）：同时拉取两类评论并合并返回（用于展示与喂给 AI 防重复）：
  1. `octokit.pulls.listReviewComments({ owner, repo, pull_number, per_page: 100 })`（代码行级评论，取 `path`, `side`, `line ?? original_line`, `body`）
  2. `octokit.issues.listComments({ owner, repo, issue_number: prNumber, per_page: 100 })`（PR 顶层评论，`filePath = null`）
* **发布正式 Review（`publishReview`）—— 必须精确遵循 GitHub REST API 规则**：
  * 调用 `octokit.pulls.createReview`：
    * `commit_id`: 当前 `headSha`。
    * `event`:
      * 若 `input.event === 'PENDING_DRAFT'`：**绝对不要传 `event` 字段**（GitHub API 规定省略 `event` 即创建一个 Pending Review 草稿，用户可去 GitHub 网页二次确认提交）。
      * 否则传 `'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'`。
    * `body`: 若 `input.body?.trim()` 非空则传该字符串；若为空且 `comments.length > 0` 且 `event === 'COMMENT' || event === 'APPROVE'`，可传 `undefined` 或 `''`（GitHub 允许无总评直接发单条或多条行评；注意 `REQUEST_CHANGES` 在 GitHub 上要求 `body` 或 `comments` 至少有一项非空，前置校验拦截）。
    * `comments` 数组映射：
      * **行级单行评论**（`subjectType === 'line'` 且无 `startLine` 或 `startLine === line`）：`{ path, side, line, body }`（**不能传 `start_line` 等于 `line`**，GitHub 会报 422！）。
      * **行级多行评论**（`startLine < line`）：`{ path, side, line, start_line: startLine, start_side: startSide ?? side, body }`。
      * **文件级降级评论**（`subjectType === 'file'`）：`{ path, subject_type: 'file', body }`（不传 `line` / `side`）。
  * 若调用返回 422，解析 `err.response?.data?.errors` 包装为 `GITHUB_API_ERROR` 返回给前端明确展示哪条评论失败。

---

## 2. 本地 Git 托管缓存引擎 (`packages/server/src/git/`)

### 2.1 `git/exec.ts` — 安全子进程封装
* 统一使用 `child_process.spawn`（**禁止 `exec` 字符串拼接防命令注入**），传参数数组 `args: string[]`。
* 固定注入环境变量：`GIT_TERMINAL_PROMPT=0`（防止 git 卡死等待密码输入）、`LC_ALL=C`（确保输出为英文便于解析）。
* **私有仓安全鉴权注入**：
  ```ts
  export function buildGitAuthArgs(token: string | null): string[] {
    if (!token) return [];
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    return ['-c', `http.extraHeader=AUTHORIZATION: basic ${basic}`];
  }
  ```
  * 该参数仅在运行时作为 CLI 参数传给 `git clone`/`git fetch`，**永不写入 `.git/config`**；记录调试日志时必须将 `AUTHORIZATION: basic ...` 脱敏替换为 `[REDACTED]`。
* 封装并发锁：按 `${host}/${owner}/${repo}` 维护内存级 `Promise` 互斥队列，防止同仓库并发 `fetch` / `worktree add` 导致 `.git/index.lock` 冲突。

### 2.2 `git/cache-manager.ts` — Bare Repo + Worktree 全生命周期
路径函数（严格校验 `cacheDir` 已配置且非空，否则抛 `CACHE_DIR_NOT_CONFIGURED`）：
* `getBareRepoDir(cacheDir, host, owner, repo)` → `path.join(cacheDir, 'repos', host, owner, `${repo}.git`)`
* `getWorktreeDir(cacheDir, host, owner, repo, prNumber)` → `path.join(cacheDir, 'worktrees', host, owner, repo, `pr-${prNumber}`)`

**核心方法 `ensurePrWorktree(params, onProgress)` 精确步骤**：
1. **准备目录**：`fs.mkdir(path.dirname(bareDir), { recursive: true })` 与 `fs.mkdir(path.dirname(worktreeDir), { recursive: true })`。
2. **Step 1 — 确保 Bare 仓库存在**：
   * 检查 `path.join(bareDir, 'HEAD')` 是否存在。
   * 若不存在，通知进度 `stage: 'clone'`，执行：
     ```text
     git [...authArgs] clone --bare --filter=blob:none https://github.com/<owner>/<repo>.git <bareDir>
     ```
3. **Step 2 — 拉取 PR Head 与 Base**：
   * 通知进度 `stage: 'fetch'`，执行：
     ```text
     git -C <bareDir> [...authArgs] fetch --no-tags origin \
       +refs/pull/<prNumber>/head:refs/deepviewer/pr/<prNumber>/head \
       <baseSha>
     ```
   * 兜底：若目标仓库禁用按 SHA 直接 fetch 导致 `<baseSha>` 失败，则改为 `fetch --no-tags origin +refs/pull/<prNumber>/head:refs/deepviewer/pr/<prNumber>/head +refs/heads/<baseRef>:refs/deepviewer/pr/<prNumber>/base`。
4. **Step 3 — 创建或更新 Detached Worktree**：
   * 通知进度 `stage: 'checkout'`。
   * 执行 `git -C <bareDir> worktree prune` 清理残留元数据。
   * 若 `<worktreeDir>/.git` 已存在：
     * 检查当前 `HEAD` 是否等于 `<headSha>`；若不等，执行 `git -C <worktreeDir> checkout --detach --force <headSha>` 并 `git -C <worktreeDir> clean -fd`。
   * 若 `<worktreeDir>` 不存在（或损坏无 `.git`）：
     * 若目录残留先 `fs.rm(worktreeDir, { recursive: true, force: true })`，再执行：
       `git -C <bareDir> worktree add --detach --force <worktreeDir> <headSha>`
5. **Step 4 — 记录最近访问时间戳**：写入 `<worktreeDir>/.deepviewer-atime`（或在 DB 更新时间戳），返回 `{ bareDir, worktreeDir, headSha, mergeBaseSha }`。
   * `mergeBaseSha` 通过 `git -C <bareDir> merge-base <baseSha> <headSha>` 计算（失败则回退 `baseSha`），用于生成精准三点 Diff。

**缓存统计与清理方法**：
* `getCacheStats(cacheDir)`：扫描 `<cacheDir>/repos` 与 `<cacheDir>/worktrees`，统计总字节数、仓库数、Worktree 列表（含路径、大小、最后访问时间）。
* `pruneCache(cacheDir, { olderThanDays?: number; targetWorktreePath?: string })`：逐个执行 `git -C <bareDir> worktree remove --force <wt>`（若 bare 不存在则直接 `fs.rm`），最后 `worktree prune`。

---

## 3. Unified Diff 解析器与 GitHub 合法行号索引 (`git/diff-parser.ts`)

### 3.1 生成原始 Diff 的精确 Git 命令
在 `bareDir`（或 `worktreeDir`）上执行：
```text
git -C <bareDir> diff --unified=3 --no-color --no-ext-diff -M --raw --patch <mergeBaseSha> <headSha>
```
实际实现推荐分两步更清晰可靠：
1. 元信息与 Blob SHA：`git -C <bareDir> diff --raw -z -M --no-abbrev <mergeBaseSha> <headSha>`
   * 精确拿到每个文件的 `oldBlobSha`、`newBlobSha`、`status`（`A`/`M`/`D`/`Rxxx`）、`oldPath`、`newPath`（`-z` 避免中文/空格文件名转义问题）。
2. 完整 Patch：`git -C <bareDir> diff --unified=3 --no-color --no-ext-diff -M <mergeBaseSha> <headSha>`

### 3.2 Patch 状态机解析规则（严禁偷懒用不稳定正则拆分）
按 `\n` 逐行扫描 Patch 输出，维护当前 `currentFile` 与 `currentHunk`：
1. **文件头**：以 `diff --git ` 开头时，开启新文件块；解析 `--- a/...` / `+++ b/...` / `rename from ` / `rename to ` / `Binary files ... differ`（置 `isBinary = true`）。
2. **Hunk 头**：匹配正则：
   ```ts
   const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
   ```
   * `oldStart = Number(m[1])`，`oldLines = m[2] !== undefined ? Number(m[2]) : 1`
   * `newStart = Number(m[3])`，`newLines = m[4] !== undefined ? Number(m[4]) : 1`
   * 初始化游标：`oldCur = oldStart`，`newCur = newStart`。
3. **Hunk 行内容**：
   * 首字符为 `' '`（上下文行）：
     `{ type: 'context', content: line.slice(1), oldLine: oldCur, newLine: newCur }`；然后 `oldCur++`, `newCur++`。
   * 首字符为 `'-'`（删除行）：
     `{ type: 'delete', content: line.slice(1), oldLine: oldCur, newLine: null }`；然后 `oldCur++`。
   * 首字符为 `'+'`（新增行）：
     `{ type: 'add', content: line.slice(1), oldLine: null, newLine: newCur }`；然后 `newCur++`。
   * 首字符为 `'\\'`（如 `\ No newline at end of file`）：跳过，不递增行号。
4. **哈希计算**：
   * `hunkHash = sha256(hunk.header + '\n' + hunk.lines.map(l => l.type[0] + l.content).join('\n')).slice(0, 16)`
   * `fileHunkHash = sha256(file.hunks.map(h => h.hunkHash).join('|')).slice(0, 16)`
5. **合法行号集合提取（GitHub API 精确定义）**：
   * `legalLeftLines`: 该文件所有 hunk 中 `oldLine !== null` 的行号（包含 `delete` 与 `context` 行）去重升序排列。
   * `legalRightLines`: 该文件所有 hunk 中 `newLine !== null` 的行号（包含 `add` 与 `context` 行）去重升序排列。
6. **过滤与业务属性标记**：
   * 使用 `minimatch(file.path, pattern, { dot: true })`：
     * 命中任一 `settings.ignorePatterns` → `isIgnored = true`
     * 命中任一 `settings.nonBusinessPatterns` → `isNonBusiness = true`

---

## 4. GitHub Review 行号合法性校验与纠偏器 (`git/line-validator.ts`)

AI 输出检视意见时，偶尔会把行号写偏 1~3 行或跨 Hunk。**所有 AI 生成的检视意见在入库前、以及发布前，都必须经过 `validateAndClampAnchor(diffFiles, candidate)`**：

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
  lineAdjustedNote: string | null; // 未修改为 null；纠偏或降级时给出可读说明
}
```

### 精确纠偏算法（按顺序执行，不得省略）
1. 查找 `file = diffFiles.find(f => f.path === candidate.filePath)`。若找不到文件或 `file.isBinary` 或 `file.hunks.length === 0` → 返回文件级降级：`{ anchorType: 'file', side: 'RIGHT', startLine: null, endLine: null, lineAdjustedNote: '目标行不在 Diff 变更范围内，已自动降级为文件级评论' }`。
2. 规范化输入：
   * 若 `endLine === null && startLine !== null`，令 `endLine = startLine`。
   * 若 `startLine === null && endLine !== null`，令 `startLine = endLine`。
   * 若两者皆 `null`，直接返回文件级评论（`lineAdjustedNote: null`）。
   * 若 `startLine > endLine`，交换两者。
3. 选定合法行列表 `legal = candidate.side === 'LEFT' ? file.legalLeftLines : file.legalRightLines`；若 `legal.length === 0`（例如纯新增文件 AI 误标 `LEFT`，或纯删除文件误标 `RIGHT`），尝试切换到另一侧；若两侧均空则降级为文件级。
4. **寻找匹配 Hunk**：
   * 对每个 `hunk`，提取其在该 `side` 上的合法行号数组 `hunkLines`（升序）。
   * 若 `endLine` 本身就在某个 `hunkLines` 中：
     * 若 `startLine` 也在**同一个 `hunkLines`** 中 → **完全合法**！原样返回 `{ anchorType: 'line', side, startLine, endLine, lineAdjustedNote: null }`。
     * 若 `startLine` 不在同一 hunk（AI 跨 hunk 圈行，GitHub 会报 422）：将 `startLine` 夹紧到该 hunk 的最小合法行 `Math.max(startLine, hunkLines[0])`，记录 `lineAdjustedNote: '多行评论跨 Hunk，已自动收束至同一 Diff 块内'`。
5. **±3 行近邻吸附**：
   * 若 `endLine` 不在任何 `hunkLines` 中，在全文件 `legal` 集合中找与 `endLine` 绝对差最小的合法行 `nearestEnd`。
   * 若 `Math.abs(nearestEnd - endLine) <= 3`：
     * 取 `nearestEnd` 所在的 hunk，把 `startLine` 也夹紧到该 hunk 合法行集合内（若 `startLine > nearestEnd` 则 `startLine = nearestEnd`）。
     * 返回 `anchorType: 'line'`，并设置 `lineAdjustedNote: \`原始行号 L${candidate.endLine} 不在 Diff 上下文内，已自动纠偏至最近合法行 L${nearestEnd}\``。
6. **兜底降级**：若最近合法行距离 `> 3`，不强行错贴，直接降级为 `{ anchorType: 'file', side, startLine: null, endLine: null, lineAdjustedNote: \`原始行号 L${candidate.endLine} 远离 Diff 变更块，已降级为文件级评论\` }`。
