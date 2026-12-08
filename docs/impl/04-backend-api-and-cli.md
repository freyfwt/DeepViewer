# 04. 后端 REST/SSE 接口规范与 CLI 独立窗口启动器

> 本模块涵盖 `packages/server/src/app.ts`、`routes/*`、`services/*` 以及 `packages/cli/src/*`。所有接口必须用 `@deepviewer/shared` 的 Zod Schema 做入参校验，并严格遵守本篇定义的路径、方法、状态码与 SSE 帧格式。

---

## 1. Hono 服务骨架与中间件 (`server/src/app.ts` & `index.ts`)

1. **绑定地址**：默认严格监听 `127.0.0.1`（禁止默认监听 `0.0.0.0`），端口优先取 `PORT` 环境变量，默认 `3456`。
2. **全局异常处理 (`app.onError`)**：
   * 识别自定义 `AppError(status, code, message, details?)` → 返回对应 HTTP status 与 `{ error: { code, message, details } }`。
   * 识别 `ZodError` → 返回 `400` 与 `code: 'VALIDATION_ERROR'`。
   * 未捕获异常 → 打印脱敏堆栈到 stderr，返回 `500` 与 `code: 'INTERNAL_ERROR'`。
3. **静态资源托管（生产/CLI 模式）**：
   * 若存在 `packages/web/dist`（相对于 server 编译产物解析，或通过 `DEEPVIEWER_WEB_DIST` 指定）：
     * 对 `/assets/*` 及静态文件使用 `@hono/node-server/serve-static` 返回。
     * 对所有非 `/api/*` 的 GET 请求回退返回 `index.html`（支持 React Router History 路由直接刷新）。
4. **导出函数**：`packages/server/src/index.ts` 既支持直接运行（`tsx watch src/index.ts`），也导出 `startServer({ port, host, webDistDir }): Promise<{ port: number; url: string; close: () => Promise<void> }>` 供 `@deepviewer/cli` 直接编程调用。

---

## 2. 运行中任务注册表与 SSE 辅助 (`services/task-registry.ts`)

* 所有耗时操作（`sync`、`summary`、`explain`、`review`、`discuss`）均通过 `taskRegistry` 注册：
  ```ts
  class TaskRegistry {
    create(kind: string): { taskId: string; controller: AbortController };
    cancel(taskId: string): boolean; // 调用 controller.abort() 并从 Map 移除
    finish(taskId: string): void;
  }
  ```
* **SSE 响应规范**（使用 Hono `streamSSE`）：
  * 响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`、`X-Accel-Buffering: no`。
  * 每条消息格式：
    ```text
    event: message
    data: {"type":"progress","taskId":"tsk_xxx","stage":"fetch","current":1,"total":3,"message":"正在拉取 PR 分支..."}

    ```
  * 客户端断开连接（`stream.onAbort`）时，自动调用 `controller.abort()` 停止后台 LLM/Git 子进程，避免浪费 Token。
  * 流内发生业务错误时不抛未处理异常，而是发送 `{ type: 'error', taskId, code, message }` 后正常关闭流。

---

## 3. 全量 REST 与 SSE 接口清单

### 3.1 系统设置、鉴权与缓存管理 (`settings.routes.ts`, `providers.routes.ts`)
| 方法与路径 | 入参 / Query | 响应（200 JSON） | 说明 |
| :--- | :--- | :--- | :--- |
| `GET /api/health` | 无 | `{ ok: true, version: "0.1.0" }` | 启动探活用 |
| `GET /api/settings` | 无 | `AppSettings` | 返回当前配置（不含明文 PAT） |
| `PUT /api/settings` | `UpdateSettingsInputSchema` | `AppSettings` | 若修改 `cacheDir`，先 `fs.mkdir(..., { recursive: true })` 并检测写权限 |
| `POST /api/settings/reset-prompts` | `{ keys?: string[] }` | `AppSettings` | 一键恢复默认提示词 |
| `GET /api/github/auth-status` | 无 | `{ authenticated, mode, username?, ghCliAvailable: boolean }` | 检查当前配置与本机 `gh` CLI 可用性 |
| `GET /api/cache/stats` | 无 | `{ cacheDir, totalBytes, repoCount, worktrees: [...] }` | 展示缓存目录磁盘占用 |
| `POST /api/cache/prune` | `{ olderThanDays?: number, targetWorktreePath?: string }` | `{ removedCount, freedBytes }` | 清理过期或指定 PR Worktree |
| `GET /api/providers` | 无 | `AgentProviderConfig[]` | 列表（不含明文 `apiKey`） |
| `POST /api/providers` | `UpsertProviderInputSchema` | `AgentProviderConfig` (201) | 新建 Provider（`apiKey` 加密存库） |
| `PUT /api/providers/:id` | `UpsertProviderInputSchema.partial()` | `AgentProviderConfig` | 更新 Provider；`apiKey` 未传则保留旧值 |
| `DELETE /api/providers/:id` | 无 | `{ deleted: true }` | 若被设为默认导读/检视模型，同步置 `null` |
| `POST /api/providers/:id/test` | 无 | `{ ok: boolean, latencyMs: number, message?: string }` | 发送最小测试请求验证连通性与 Key |

### 3.2 关注仓库与 PR 列表 (`repos.routes.ts`, `prs.routes.ts`)
| 方法与路径 | 入参 / Query | 响应 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET /api/repos` | 无 | `WatchedRepo[]` | 关注仓库列表 |
| `POST /api/repos` | `{ input: string }`（支持 `owner/repo` 或 GitHub URL） | `WatchedRepo` (201) | 调 GitHub 校验仓库存在性与权限后入库 |
| `DELETE /api/repos/:id` | 无 | `{ deleted: true }` | 移出关注列表（级联清理 DB 记录；可选 `deleteCache=true` 删磁盘缓存） |
| `GET /api/repos/:id/prs` | `?state=open&author=&reviewRequested=false&page=1` | `{ items: PrListItem[], hasNextPage: boolean }` | 拉取 GitHub PR 列表并叠加本地 SQLite 状态 |
| `POST /api/prs/resolve` | `{ input: string, fallbackRepoId?: string }` | `{ repoId: string, prNumber: number }` | 解析任意 GitHub PR URL / `owner/repo#123` / `#123`；若仓库不在关注列表自动校验并加入（或标记临时） |
| `GET /api/prs/:repoId/:prNumber` | 无 | `{ meta: PrDetailMeta, summaries: Record<SummaryLang, PrSummary \| null>, remoteComments: RemotePrComment[], draftSummary: string }` | 概览页与详情页主数据接口 |
| `POST /api/prs/:repoId/:prNumber/sync` | `{ force?: boolean }` | **SSE 流** | 执行 Bare Clone / Fetch / Worktree Checkout；若 `headSha` 变更自动执行导读增量继承与旧意见过期检测 |
| `GET /api/prs/:repoId/:prNumber/diff` | 无 | `{ headSha, mergeBaseSha, files: DiffFile[], explanations: FileExplanation[], comments: ReviewComment[] }` | 要求本地 Worktree 已就绪；直接返回完整工作台数据 |

### 3.3 AI 导读、检视与任务取消 (`ai.routes.ts`)
| 方法与路径 | 入参 | 响应 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST /api/prs/:repoId/:prNumber/summary` | `{ lang: SummaryLang, providerId?: string, force?: boolean }` | **SSE 流** | 未就绪时自动先触发 sync；生成摘要并写入 `pr_summaries`；推送 `pr_summary` + `done` |
| `POST /api/prs/:repoId/:prNumber/explain` | `{ filePaths?: string[], providerId?: string, force?: boolean }` | **SSE 流** | 逐文件流式导读（默认并发 2）；每完成一个文件立即落库并推 `file_explanation` 事件 |
| `POST /api/prs/:repoId/:prNumber/review` | `{ filePaths?: string[], providerId?: string, clearPreviousAi?: boolean }` | **SSE 流** | `clearPreviousAi=true` 时仅清除未发布的旧 AI 意见（保留人工新建与已发布记录）；新 AI 意见行号经纠偏后入库，`selectedForPublish=false`，逐条推 `review_comment` |
| `POST /api/tasks/:taskId/cancel` | 无 | `{ cancelled: boolean }` | 立即中止对应 `AbortController` |

### 3.4 检视意见 CRUD、AI 讨论与发布 Review (`comments.routes.ts`)
| 方法与路径 | 入参 | 响应 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST /api/prs/:repoId/:prNumber/comments` | `{ filePath, side, startLine, endLine, severity, title, body }` | `ReviewComment` (201) | 人工划行新建意见（`source='manual'`, `selectedForPublish=false`）；同样过行号校验 |
| `PATCH /api/comments/:id` | `{ title?, body?, severity?, selectedForPublish? }` | `ReviewComment` | 编辑意见或切换发布勾选框 |
| `POST /api/prs/:repoId/:prNumber/comments/batch-select` | `{ selected: boolean, onlyValid?: boolean }` | `{ updatedCount: number }` | 批量全选/全不选（`onlyValid=true` 时跳过 `isOutdated` 与已发布意见） |
| `DELETE /api/comments/:id` | 无 | `{ deleted: true }` | 删除意见及其讨论记录 |
| `GET /api/comments/:id/threads` | 无 | `CommentThreadMsg[]` | 获取某条检视意见的历史 AI 讨论记录 |
| `POST /api/comments/:id/discuss` | `{ message: string, providerId?: string }` | **SSE 流** | 写入用户消息 → 调 Agent（带 Worktree 只读工具）流式推 `tool_call` + `text_delta` → 完整回复与 `suggestedRevision` 落库并推 `discussion_message` + `done` |
| `POST /api/prs/:repoId/:prNumber/summarize-review` | `{ commentIds?: string[], providerId?: string }` | **SSE 流** | 默认汇总当前 `selectedForPublish=true` 且未过期的意见；流式生成总结并存入 `review_drafts`，推 `review_summary` + `done` |
| `PUT /api/prs/:repoId/:prNumber/draft-summary` | `{ summaryBody: string }` | `{ summaryBody: string }` | 保存用户手动编辑的顶层 Review 总结正文 |
| `POST /api/prs/:repoId/:prNumber/publish-review` | `PublishReviewInputSchema` | `{ reviewId: string, htmlUrl: string, publishedCount: number }` | 校验所选意见均未过期、对 `REQUEST_CHANGES` 校验至少有总结或评论之一 → 调 `githubProvider.publishReview` → 成功后更新 `review_comments.published_review_id` 与 `review_drafts.published_at` |

---

## 4. CLI 入口与 Chrome/Edge `--app` 独立窗口启动器 (`packages/cli/`)

### 4.1 `cli/src/index.ts` — 命令行参数与生命周期
使用 `commander` 解析参数：
* `-p, --port <number>`：指定监听端口（默认尝试 `3456`，若被占用自动递增探寻下一个空闲端口，或传 `0` 随机端口）。
* `--browser`：强制使用系统默认浏览器普通标签页打开（不走 `--app` 独立窗口）。
* `--no-open`：仅启动本地服务，不自动弹窗口（便于自动化测试或远程调试）。
* `--data-dir <path>`：覆盖 `DEEPVIEWER_DATA_DIR`。

启动流程：
1. 探测可用端口（使用 `net.createServer().listen(port, '127.0.0.1')` 验证）。
2. 调用 `startServer({ port, host: '127.0.0.1', webDistDir })`。
3. 终端打印：`DeepViewer running at http://127.0.0.1:<port>`。
4. 若未传 `--no-open`，调用 `openAppWindow(url, { preferAppWindow: !opts.browser })`。
5. 监听 `SIGINT` 与 `SIGTERM`，收到信号后先取消 `taskRegistry` 中所有活跃任务，再关闭 HTTP Server 与 SQLite 连接后优雅退出。

### 4.2 `cli/src/browser.ts` — 跨平台 Chrome/Edge `--app` 探测与启动
1. **探测顺序（按平台）**：
   * **macOS (`darwin`)**：依次检查文件存在性：
     1. `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
     2. `/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`
     3. `/Applications/Chromium.app/Contents/MacOS/Chromium`
     4. `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`
   * **Windows (`win32`)**：依次检查 `PROGRAMFILES`、`PROGRAMFILES(X86)`、`LOCALAPPDATA` 下的 `Google\Chrome\Application\chrome.exe` 与 `Microsoft\Edge\Application\msedge.exe`。
   * **Linux (`linux`)**：通过 `which` 依次检查 `google-chrome`, `google-chrome-stable`, `microsoft-edge`, `chromium`, `chromium-browser`。
2. **启动独立窗口**：
   * 若找到 Chromium 系可执行文件 `binPath` 且 `preferAppWindow === true`：
     ```ts
     spawn(binPath, [`--app=${url}`, '--window-size=1440,960'], {
       detached: true,
       stdio: 'ignore',
     }).unref();
     ```
   * 若未找到或 `preferAppWindow === false`（优雅降级系统默认浏览器）：
     * macOS: `spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()`
     * Windows: `spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()`
     * Linux: `spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()`
