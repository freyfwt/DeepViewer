# 06. 分阶段原子实施计划、测试矩阵与避坑检查清单

> **给派发者（用户）的使用建议**：将下方 **Phase 1 ~ Phase 8** 按顺序逐个派发给实现 Agent。每次派发时，只要求它完成当前 Phase，并在结束前必须跑通对应的验证命令，再进入下一个 Phase。

---

## 1. 八阶段原子实施计划

### Phase 1：Monorepo 骨架与 `@deepviewer/shared`
* **必读文档**：`00-overview-and-setup.md`、`01-shared-contracts-and-db.md`（第 1 节）
* **产出文件**：
  * 根目录 `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`.gitignore`
  * `packages/shared/**`（全部 7 个 schema 文件、`defaults/prompts.ts`、`defaults/ignore.ts`、`utils/pr-url.ts`、`index.ts`）
  * 空骨架 `packages/server/package.json`、`packages/web/package.json`、`packages/cli/package.json`
* **验收标准**：`pnpm install && pnpm --filter @deepviewer/shared build && pnpm test` 通过（含 `parsePrReference` 与 Schema 校验单测）。

### Phase 2：SQLite 数据层与本地加密 (`server/src/db/`)
* **必读文档**：`00`（第 5 节）、`01-shared-contracts-and-db.md`（第 2 节）
* **产出文件**：`server/src/config/paths.ts`、`server/src/db/{client,schema,migrate,crypto}.ts` 及 6 个 `repositories/*.repo.ts`。
* **验收标准**：
  * 单测使用临时 `DEEPVIEWER_DATA_DIR` 验证：表迁移幂等、`crypto.ts` 加解密往返一致、AI 意见入库强制 `selectedForPublish === false`、`inheritUnchangedExplanations` 与 `reconcileCommentsOnNewCommit` 行为精确。

### Phase 3：本地 Git 托管缓存、Diff 解析与行号纠偏 (`server/src/git/`)
* **必读文档**：`02-git-cache-and-github.md`（第 2~4 节）
* **产出文件**：`server/src/git/{exec,cache-manager,diff-parser,line-validator}.ts`
* **验收标准**：
  * 单元测试覆盖：本地临时 git repo 模拟 bare clone → worktree 检出 → 新 commit 切换；Diff 解析器覆盖新增/修改/删除/重命名/二进制/无换行符结尾；行号纠偏器覆盖完全合法、跨 hunk 夹紧、±3 行吸附、远距离降级文件级、反向侧切换。

### Phase 4：GitHub Host Provider 与认证 (`server/src/host/`)
* **必读文档**：`02-git-cache-and-github.md`（第 1 节）
* **产出文件**：`server/src/host/{types,github-auth,github.provider}.ts`
* **验收标准**：
  * Mock Octokit 单测覆盖：`PENDING_DRAFT` 绝不传 `event`；单行评论绝不传 `start_line === line`；多行评论传 `start_line + start_side`；文件级评论传 `subject_type: 'file'` 且不含 `line`；`listPullRequestComments` 合并行级与顶层评论。

### Phase 5：Agent 引擎、只读工具沙箱与 5 大任务 (`server/src/agent/`)
* **必读文档**：`03-agent-engine-and-prompts.md`
* **产出文件**：`server/src/agent/{types,registry,tools,json-repair,builtin.provider}.ts`、`llm-clients/{openai,anthropic}.client.ts`、`tasks/*.task.ts`。
* **验收标准**：
  * 单测覆盖：`assertSafeWorktreePath` 拦截 `../` 与符号链接越狱；`read_file` / `search_code` / `git_show_base` / `git_blame` 正常输出与截断；Anthropic 连续多条 tool 结果合并为单条 `user` 消息；`json-repair` 在首次非法 JSON 时触发 1 次自动修复重试；`AbortSignal` 立即中断循环。

### Phase 6：Hono REST/SSE 路由、发布服务与 CLI 窗口启动器
* **必读文档**：`04-backend-api-and-cli.md`
* **产出文件**：`server/src/{app,index}.ts`、`server/src/services/*.ts`、`server/src/routes/*.routes.ts`、`packages/cli/src/{index,browser}.ts`。
* **验收标准**：
  * 用 Hono `app.request()` 编写端到端 API 测试：设置保存（校验缓存目录可写）、Provider 增删改（不回传明文 `apiKey`）、PR 列表叠加本地状态、SSE 流正确输出 `task_started`/`done`、`POST /api/tasks/:id/cancel` 生效、`publish-review` 拦截过期意见并正确回写 `published_review_id`。
  * `node packages/cli/dist/index.js --no-open --port 0` 可干净启动并响应 `/api/health`，`SIGINT` 正常退出。

### Phase 7：前端基础框架、设置页、仓库列表与 PR 概览页
* **必读文档**：`05-frontend-ui-and-interactions.md`（第 1、2、4 节）
* **产出文件**：`packages/web` 完整配置、`lib/{api,sse,query-keys}.ts`、`stores/workbench.store.ts`、`components/layout/AppShell.tsx`、`pages/{WelcomePage,SettingsPage,RepoPrListPage,PrOverviewPage}.tsx`。
* **验收标准**：
  * `pnpm --filter @deepviewer/web build` 零 TS 错误；`consumeSsePost` 单元测试验证分片 chunk 拼接与 `AbortController` 取消；可在浏览器完整跑通设置 → 加关注仓 → 进 PR 概览 → 切换中/英/双语摘要 → 查看建议阅读顺序。

### Phase 8：前端 PR 详情工作台与全流程联调验收
* **必读文档**：`05-frontend-ui-and-interactions.md`（第 3 节）
* **产出文件**：`pages/PrDetailPage.tsx`、`components/pr/PrDetailNavbar.tsx`、`components/diff/DiffViewer.tsx`、`components/cards/{FileCardsColumn,ExplanationCard,ReviewCommentCard}.tsx`、`components/drawer/CommentDiscussionDrawer.tsx`、`components/modals/{ReviewSummaryModal,PublishReviewModal}.tsx`。
* **验收标准**：
  * 完整端到端人工/脚本验收（见下方第 2 节）。

---

## 2. 端到端功能验收清单（交付前逐项核对）

1. **启动体验**：运行 `pnpm build && pnpm start`，自动在 Chrome/Edge `--app` 独立窗口打开应用，无地址栏；关闭或 `Ctrl+C` 干净退出。
2. **首次配置**：在设置页配置 GitHub PAT（或一键复用 `gh auth token`）、指定托管缓存目录、配置至少 1 个 LLM Provider 并点击「测试连接」通过。
3. **关注与进入**：添加公开/私有 GitHub 仓库至关注列表 → 查看 Open PR 列表 → 输入 PR 号或粘贴 PR URL 直达概览页。
4. **概览摘要与多语言**：本地托管缓存自动拉取完成 → 分别切换 中文 / English / 双语 摘要，验证切换后秒级读取本地缓存，并展示建议阅读顺序。
5. **详情导读持久化**：点击「进入详情分析」→ 点击「AI 代码导读」，验证非业务文件（测试/文档）按文件级讲解，业务代码按语义块讲解 → 点击返回概览再进详情，讲解完整保留不消失。
6. **导读与检视解耦**：对一个全新 PR，不点「AI 代码导读」直接点「AI 代码检视」，可独立完成跨文件检索并产出检视意见；验证所有 AI 生成意见默认**全部不勾选**。
7. **单条意见全生命周期**：
   * 点击检视意见卡片，左侧对应代码行高亮并平滑定位；
   * 点击「与 AI 讨论」，右侧抽屉滑出（不打乱主画布左右行对齐），提问触发跨文件查仓并可一键将修订建议回填到检视意见；
   * 手动编辑某条检视意见正文并保存；
   * 在左侧代码 Diff 划选多行手动新建一条检视意见。
8. **总结与发布 Review**：
   * 勾选若干条检视意见 → 点击右下角「总结所有意见」生成并编辑总结；
   * 测试**无总结直接发布**与**带总结发布**（可先选 `PENDING_DRAFT` 验证 GitHub PR 页面出现 Pending Draft，再验证正式 `COMMENT` 提交），确认无 422 报错且本地已发布意见状态更新。
9. **质量命令全绿**：
   ```bash
   pnpm typecheck
   pnpm test
   pnpm build
   ```

---

## 3. 给实现 Agent 的高频避坑清单（Mandatory Self-Check）

在每次提交代码前，实现 Agent 必须逐条自查以下 10 条铁律：

1. **NodeNext ESM 导入扩展名**：`shared` / `server` / `cli` 内所有本地相对路径 `import` 必须带 `.js` 后缀（例如 `from './client.js'`），即使源文件是 `.ts`。
2. **严禁明文泄露密钥**：`GET /api/settings`、`GET /api/providers`、错误日志、Git 命令日志中严禁出现 `githubPat`、`apiKey`、`http.extraHeader` 原文；严禁把 Token 写入 `.git/config`。
3. **默认不勾选铁律**：AI 检视意见落库时 `selected_for_publish` 必须强制为 `0`（`false`），前端也禁止自动勾选。
4. **GitHub API 防 422 铁律**：
   * 单行评论**不可**传 `start_line === line`；
   * `PENDING_DRAFT` 必须**完全省略 `event` 字段**；
   * 每条行内评论入库与发布前必须经过 `validateAndClampAnchor`。
5. **Anthropic 协议交替约束**：多条 `tool_result` 必须合并在一条 `role: 'user'` 消息中，严禁连续发送两条 `user` 消息。
6. **POST-SSE 流消费**：前端必须使用 `fetch` + `ReadableStream` 解析 SSE，不要误用只支持 `GET` 的 `new EventSource(...)`。
7. **前端流式更新防闪烁**：SSE 推送每条 `file_explanation` / `review_comment` 时，用 `queryClient.setQueryData` 原地增量更新，不要每次事件都触发全页 `invalidateQueries`。
8. **右抽屉不撑乱对齐**：单条意见 AI 讨论必须渲染在 `fixed` 右侧抽屉内，严禁在行间卡片原地展开导致左侧 Diff 与右侧卡片高度错位。
9. **工具沙箱严格只读**：Agent 工具仅允许在 `worktreeDir` 内只读访问，必须过 `assertSafeWorktreePath` 防 `../` 与符号链接穿越，严禁开放任意 shell 执行工具。
10. **Vite 开发代理 SSE 不缓冲**：`packages/web/vite.config.ts` 中 `/api` 代理不得开启 gzip 压缩缓冲导致 SSE 卡顿。
