# 05. 前端 UI、状态管理与交互实现规范 (`packages/web`)

> 前端为纯 React 19 + Vite + Tailwind CSS v4 应用。设计风格定位为**高信息密度的现代开发者工具（类 Linear / GitHub Dark-Light 自适应风格）**：克制、紧凑、高对比度代码可读性，避免浮夸装饰。

---

## 1. 路由表、API 层与 POST-SSE 流客户端

### 1.1 路由定义 (`App.tsx`)
使用 `BrowserRouter`：
* `/` → `WelcomePage`（未选中仓库时的引导页；若存在前置未配置项——如未设 `cacheDir`、未认证 GitHub、未配 LLM Provider——显示 3 步快速配置检查清单）
* `/repos/:repoId` → `RepoPrListPage`（选中关注仓库后的 Open PR 列表与 PR 号直达）
* `/repos/:repoId/pr/:prNumber` → `PrOverviewPage`（PR 概览页）
* `/repos/:repoId/pr/:prNumber/detail` → `PrDetailPage`（PR 详情工作台）
* `/settings` → `SettingsPage`（4 Tab 设置页）

### 1.2 POST-SSE 流式客户端 (`lib/sse.ts`)
> **关键注意点**：浏览器原生 `EventSource` 仅支持 `GET`，而本项目的 AI/同步流接口均为 `POST`。**必须使用 `fetch` + `response.body.getReader()` + `TextDecoder` 实现 `consumeSsePost()`**。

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
实现要点：
1. 发送 `POST` 请求，Headers 带 `Content-Type: application/json`、`Accept: text/event-stream`。
2. 若 `!res.ok`，解析统一 JSON 错误 `{ error: { message } }` 并抛错。
3. 维护行缓冲 `buffer`，按 `\n\n` 切分完整 SSE 块，提取 `data: ` 行拼接后 `JSON.parse` 交给 `onEvent`。
4. 当收到 `type === 'task_started'` 时，前端把 `taskId` 存入 `workbench.store`，点击「取消」按钮时同时触发本地 `abortController.abort()` 与 `POST /api/tasks/:taskId/cancel`。

### 1.3 工作台状态管理 (`stores/workbench.store.ts`)
使用 Zustand 管理纯 UI 交互态（服务端持久化数据一律走 TanStack Query，并在 SSE 增量事件到达时用 `queryClient.setQueryData` 原地热更新，**避免反复全量 refetch 造成页面抖动**）：

```ts
interface WorkbenchState {
  diffLayout: 'unified' | 'split';
  viewFilter: 'all' | 'explanations' | 'reviews' | 'selected';
  severityFilter: CommentSeverity | 'all';
  fileOrderMode: 'reading_order' | 'file_tree';
  fileDrawerOpen: boolean;
  // 双向锚定高亮态
  activeAnchor: { filePath: string; side: DiffSide; startLine: number | null; endLine: number | null; cardId?: string } | null;
  // 人工划行新建意见态
  draftLineSelection: { filePath: string; side: DiffSide; startLine: number; endLine: number } | null;
  // 右侧单条意见 AI 讨论抽屉
  activeDiscussionCommentId: string | null;
  // 当前进行中的流式任务（导读 / 检视 / 同步彼此独立）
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

## 2. 核心页面与组件精确交互规格

### 2.1 全局壳层 (`components/layout/AppShell.tsx`)
* **左侧边栏（固定宽 `240px`，在详情页允许一键折叠以释放代码宽度）**：
  * 顶部 Logo（DeepViewer）与「+ 添加关注仓库」按钮（弹窗支持粘贴 `owner/repo` 或 GitHub URL）。
  * 关注仓库列表：展示 `owner/repo`、私有锁图标、删除悬停按钮；点击高亮并跳转 `/repos/:repoId`。
  * 底部固定入口：「设置」（若缺少必要配置显示橙色提示点）。
* **全局顶部快捷跳转栏（高度 `48px`）**：
  * 放置一个直达输入框：`输入 GitHub PR URL 或 owner/repo#123 回车直达`，回车调用 `POST /api/prs/resolve` 并直接导航到 `/repos/:repoId/pr/:prNumber`。

### 2.2 仓库 PR 列表页 (`pages/RepoPrListPage.tsx`)
* 顶部工具栏：仓库全名、状态过滤（`Open` / `Closed` / `All`）、`仅看请求我 Review` 开关、PR 号直达输入框（输入数字回车直接进该仓库对应 PR 概览页）。
* PR 列表卡片：显示 `#prNumber`、标题、Draft 徽章、作者、分支流向、更新时间，以及来自 `localStatus` 的醒目徽章：
  * `已导读`（绿） / `待发布 N 条`（蓝） / `有新提交`（琥珀色）。

### 2.3 PR 概览页 (`pages/PrOverviewPage.tsx`)
* **头部信息卡**：PR 标题、状态徽章、`headRef -> baseRef`、Commit 数、变更文件数与 `+additions / -deletions`、外链「在 GitHub 打开」。
* **缓存与同步状态条**：
  * 若 `!worktreeReady`：进入页面时自动触发 `POST .../sync` 并展示进度条（Clone → Fetch → Checkout）。
  * 若 `hasNewCommits`：展示黄色横幅「检测到 PR 有新提交（本地缓存基于旧 Commit），点击同步最新代码」，同步完成后提示复用了多少个未改动文件的导读缓存、有多少条旧意见标记为过期。
* **AI 概括栏（核心区域）**：
  * 顶部右侧提供 3 段式语言切换器：`中文` | `English` | `双语` + 「重新生成」按钮。
  * 切换语言时优先读取 `summaries[lang]` 本地缓存；若该语言尚未生成，自动触发 `POST .../summary`（或在未配置模型时给出跳转设置提示）并流式展示进度（含 Agent `tool_call` 状态微提示）。
  * 展示 3 个清晰区块：**PR 动机（Why）**、**核心修改点（What）**、**影响与风险（Impact）**。
* **建议阅读顺序区**：按 `readingOrder` 渲染带类别标签（`core`/`adapter`/`test`/`docs`）的文件列表及一句话理由；点击任意文件可直接带 `?file=<path>` 进入详情页并定位到该文件。
* **底部/右上角主 CTA 按钮**：大号主按钮 **「进入详情分析 →」**，跳转 `/repos/:repoId/pr/:prNumber/detail`。

---

## 3. PR 详情工作台 (`pages/PrDetailPage.tsx`) — 核心体验规格

### 3.1 顶部 Sticky PR 级导航栏 (`components/pr/PrDetailNavbar.tsx`，高度 `56px`)
从左到右严格布局：
1. **返回概览**按钮（`< 概览`，点击返回后所有讲解与检视保留在本地 SQLite，再次进入瞬间恢复）+ `#prNumber` 简短标题。
2. **文件目录开关**按钮（显示当前文件进度，如 `12 文件`，点击展开左侧滑出文件列表，支持切换 `建议阅读顺序` / `目录树`，每项显示 `+add/-del`、导读状态点、检视意见计数）。
3. **视图过滤分段控件**：`全部` | `仅导读` | `仅检视` | `仅已勾选(N)` + 严重级别下拉过滤。
4. **Diff 模式开关**：`Unified` | `Split`。
5. **右侧两个解耦的 AI 核心按钮**：
   * **`AI 代码导读` 按钮**：点击调用 `POST .../explain`（仅对未完成文件生成；旁设小下拉支持「强制全量重新导读」）；运行中变为进度胶囊 + 红色「取消」图标。
   * **`AI 代码检视` 按钮**：点击调用 `POST .../review`（可独立于导读单独运行；运行中实时显示 Agent 正在执行的跨文件工具如 `search_code ...` + 「取消」按钮）。

### 3.2 双栏核心画布（左侧代码 Diff + 右侧导读/检视堆叠卡片）
按文件垂直排列每个 `FileSection`（默认跳过 `isIgnored` 文件，底部提供折叠区“已忽略 N 个生成/锁文件，点击展开”）。每个 `FileSection` 包含：
* **文件头 Sticky Bar**：文件路径、状态徽章（`M`/`A`/`D`/`R`）、非业务标记（如 `测试/文档 · 文件级导读`）、`+add / -del`、单文件「重新导读」与「单文件检视」小图标按钮、折叠/展开按钮。
* **主体双栏布局（Grid: 左侧 `minmax(0, 1.35fr)`，右侧 `minmax(360px, 0.85fr)`，间距 `16px`）**：
  * **左侧：代码 Diff 视图 (`components/diff/DiffViewer.tsx`)**
    * 使用 `shiki`（异步缓存高亮 token）渲染等宽代码（`JetBrains Mono / Menlo / monospace`, `12.5px`, `line-height: 1.55`）。
    * 新增行淡绿背景、删除行淡红背景；每行显示双列行号（旧行号 `LEFT` / 新行号 `RIGHT`）。
    * **人工划行新建意见**：鼠标移到行号列显示 `+` 图标；点击单行，或按住 `Shift` 点击起止两行，即弹出轻巧的内联表单（选择严重级别、输入标题与 Markdown 正文、提交调 `POST .../comments`）。
    * **远程已有评论提示**：若该文件/行存在 GitHub 远程评论，在行下方或文件头显示淡灰色「GitHub 已有评论 (author)」折叠条，与本地检视意见清晰区分。
    * **锚定高亮**：当 `activeAnchor` 命中当前文件行区间时，给对应行加醒目左侧蓝/琥珀色竖条与柔和背景高亮，并 `scrollIntoView({ behavior: 'smooth', block: 'center' })`。
  * **右侧：导读与检视堆叠区 (`components/cards/FileCardsColumn.tsx`)**
    * **排序与堆叠规则**：
      1. 顶置文件级导读卡片（`granularity === 'file'`）与文件级检视意见（`anchorType === 'file'`）。
      2. 其余所有分块导读卡片（`ExplanationBlock`）与行级检视意见卡片（`ReviewComment`）**按锚定起始行号升序混排堆叠**（同一起止行时，导读卡片在上，检视意见紧跟其下，通过视觉颜色清晰区分：导读卡片为中性蓝灰边框 + 书本图标；检视意见按严重级别带色条边框 + 勾选框）。
      3. 根据 `viewFilter`（`all` / `explanations` / `reviews` / `selected`）与 `severityFilter` 实时过滤展示。
    * **双向交互**：点击右侧任意卡片 → 设置 `activeAnchor` 高亮并滚动左侧对应代码行；点击左侧被卡片覆盖的代码块 → 高亮右侧对应卡片。

### 3.3 检视意见卡片 (`components/cards/ReviewCommentCard.tsx`)
每条检视意见必须具备以下完整能力：
1. **顶部栏**：
   * **发布勾选框**（`<input type="checkbox">`，**AI 生成后默认全部不勾选**；若 `isOutdated === true` 或 `publishedReviewId !== null` 则禁用勾选并给出 tooltip 说明）。
   * 严重级别徽章（`Blocker` 红 / `Bug` 橙红 / `Suggestion` 蓝 / `Nitpick` 灰 / `Question` 紫）。
   * 行号定位徽章（如 `R:42-48` 或 `文件级`；若 `lineAdjustedNote` 非空，显示微调提示图标 hover 展示原因）。
   * 来源标记（`AI` / `手动`）+ 状态标记（`已过期` / `已发布`）。
2. **正文区**：展示标题与 Markdown 渲染正文；点击「编辑」切换为标题输入框 + Markdown `textarea` + 「保存 / 取消」（保存调 `PATCH /api/comments/:id`）。
3. **底部操作栏**：
   * **「与 AI 讨论 (N)」**按钮（N 为已有对话条数，点击打开右侧讨论抽屉）。
   * 「编辑」、「删除」按钮。

### 3.4 右侧 AI 讨论抽屉 (`components/drawer/CommentDiscussionDrawer.tsx`)
* 当 `activeDiscussionCommentId !== null` 时从屏幕右侧滑出（宽度 `460px`，固定定位 `fixed right-0 top-0 bottom-0 z-40`，**绝不挤压或破坏主画布左右行对齐**）。
* 顶部展示被讨论的检视意见摘要卡片（文件、行号、标题、正文）。
* 中间为多轮对话流（读取 `GET /api/comments/:id/threads`）：
  * 展示 AI 现场调用只读工具的折叠轨迹（如 `已查阅 src/service.ts:40-90`）。
  * 若某条助手回复含 `suggestedRevision`，卡片底部高亮渲染 **「一键更新到检视意见」**按钮（点击直接调 `PATCH /api/comments/:id` 替换标题与正文并弹成功 Toast）。
* 底部多行输入框（`Cmd/Ctrl + Enter` 发送，调 `POST /api/comments/:id/discuss` 流式渲染 `text_delta`）。

### 3.5 右下角悬浮双按钮与发布弹窗 (`components/modals/`)
在详情页右下角固定悬浮一组双按钮栏（`fixed right-6 bottom-6 z-30`）：
1. **「总结所有意见」按钮**（显示当前已勾选数量，如 `总结所有意见 (3)`）：
   * 点击打开总结弹窗：若已有 `draftSummary` 直接回显；提供「AI 生成/重新总结」按钮（调 `POST .../summarize-review` 流式填充 Markdown 编辑器）及手动编辑保存（`PUT .../draft-summary`）与「清空总结」按钮。
2. **「发布检视意见」主按钮**：
   * 点击打开 **发布 Review 确认弹窗**：
     * 选择 Review 类型单选组：`Comment（普通评论）`、`Approve（批准）`、`Request Changes（要求修改）`、`Pending Draft（存为 GitHub 草稿）`。
     * 展示可选总结预览框（允许直接编辑或留空，明确提示“GitHub 允许不填总结直接发布行内评论”）。
     * 展示本次将发布的已勾选意见清单（每项可临时取消勾选，标明文件名与行号）。
     * 校验拦截：若选择 `REQUEST_CHANGES` 且总结为空且勾选意见数为 0，禁用提交并提示；其余合法组合点击「确认发布到 GitHub」调 `POST .../publish-review`，成功后弹出 GitHub Review 直达链接并刷新本地已发布状态。

---

## 4. 设置页 (`pages/SettingsPage.tsx`)
分为 4 个清晰 Tab：
1. **GitHub 认证**：切换 `个人访问令牌 (PAT)` / `复用本机 gh CLI`；展示当前登录用户名与连接测试按钮；保存 PAT 时输入框留空不覆盖旧值。
2. **托管缓存目录**：路径输入框（附建议默认值）、磁盘占用统计（总大小、仓库数、Worktree 列表）、自动回收天数配置、单条/批量「清理缓存」按钮。
3. **AI 模型与 Agent**：Provider 卡片列表（新增/编辑/删除/连通性测试弹窗），以及下拉分别指定「默认导读与摘要模型」「默认检视与讨论模型」。
4. **提示词与过滤规则**：4 个提示词富文本框（摘要、导读粒度、代码检视、意见总结）+ 「恢复默认」按钮；以及 `ignorePatterns` 与 `nonBusinessPatterns` 换行列表编辑器。
