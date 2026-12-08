# DeepViewer 产品需求与技术架构设计文档

> **项目定位**：开源（Public）、本地优先、以自定义 Agent API 与全仓跨文件上下文为核心的 PR 代码理解与检视工作台。
> **核心理念**：先帮人真正读懂代码，再辅助产出高质量、低噪音的人工可控 Review。

---

## 1. 产品设计原则

1. **导读与检视彻底解耦**：代码导读（给自己看，本地持久化）与检视意见（给作者看，审阅后发布）相互独立，可单独触发、独立重跑，不强耦合。
2. **全仓跨文件上下文为底线**：不提供“仅靠 Diff 盲猜”的阉割模式。第一版即通过用户指定的本地托管缓存目录检出真实代码树，让 Agent 具备跨文件读代码与查引用的能力。
3. **Human-in-the-Loop（绝对人工可控）**：AI 生成的所有检视意见默认**全部不勾选**，支持分级筛选、手动编辑、与 AI 深度追问核实、人工划行补充意见，最终由人决定发布内容与 Review 结论。
4. **本地优先与开箱体验**：全栈 TypeScript 单仓分发，本地启动 Web 服务并通过本机 Chrome/Edge `--app` 模式打开独立应用窗口（自动降级默认浏览器）；所有 Token、代码缓存与分析记录均留在本地。
5. **面向未来扩展的抽象边界**：v0.1 聚焦 GitHub + 内置轻量 Agent，但从第一天就抽象 `GitHostProvider` 与 `AgentProvider` 接口，平滑演进至 GitLab/Gitee、本地 CLI Agent 与自定义 HTTP Agent。

---

## 2. 核心用户流程与页面规格

### 2.1 全局导航与启动体验
* **启动方式**：运行本地 CLI 命令（如 `deepviewer`），后端自动选择可用本地端口启动服务，并调用本机 Chrome / Edge 的 `--app=http://localhost:<port>` 打开无地址栏独立窗口（若未检测到 Chromium 系浏览器则降级打开默认浏览器；支持 `--browser` 参数强制在普通浏览器打开）。
* **全局布局**：
  * **左侧栏**：关注仓库列表（支持添加/移除 GitHub 仓库）、本地缓存状态指示、全局设置入口。
  * **顶部快捷入口**：支持在任意页面直接粘贴完整 GitHub PR URL 或输入 `owner/repo#number` 快速直达。

### 2.2 仓库 PR 列表页
* 选中关注列表中的某个仓库后，展示该仓库的 **Open PR 列表**（支持切换 Open / Closed / All，按作者、`Review requested` 筛选，以及按 PR 号/标题搜索）。
* 列表项标注本地分析状态（如：`已缓存概览`、`已导读`、`有 N 条待发布意见`、`PR 有新提交`）。
* 顶部提供直接输入 PR 号跳转的快捷框。

### 2.3 PR 概览页
* **PR 基本信息区**：标题、作者、分支流向（`head -> base`）、Commit 数、变更文件/增删行数、当前 `head_sha`、GitHub 原链接、同步状态（检测到新 Commit 时展示“更新至最新提交”按钮）。
* **AI 概括栏**：
  * 语言切换器：**中文 / English / 双语**（不同语言结果分别持久化缓存，切换不丢失）。
  * 结构化高度总结：**PR 动机（Why）**、**核心改动点（What）**、**潜在影响范围（Impact）**。
  * **建议阅读顺序（Guided Reading Order）**：AI 按逻辑依赖给变更文件排序并附一句话理由（如：类型定义 → 核心逻辑 → 适配层 → 测试与文档）。
* **主操作按钮**：点击「进入详情分析」进入 PR 详情工作台（后台若尚未准备本地 Worktree，展示清晰拉取进度）。

### 2.4 PR 详情页（核心工作台）
* **顶部 PR 级导航栏**：
  * 返回概览、PR 标题与 Commit 同步状态。
  * 文件目录抽屉（支持切换 `建议阅读顺序` / `文件树视图`，并显示各文件导读与检视完成进度）。
  * **视图过滤器**：`全部` / `仅导读` / `仅检视` / `仅已勾选` + 严重级别筛选。
  * **两个独立 AI 操作按钮**（彼此解耦，可随时取消或针对单文件重跑）：
    * `AI 代码导读`：按配置的粒度策略逐文件流式生成分块讲解。
    * `AI 代码检视`：由 Agent 结合全仓上下文进行深度缺陷与设计审查。
* **主内容区（类 GitHub Files Changed 双栏布局）**：
  * **左侧：代码 Diff 视图**
    * 支持 Unified / Split 切换，展示行号（区分 `LEFT` 旧代码 / `RIGHT` 新代码）、语法高亮与上下文折叠展开。
    * 支持鼠标划选任意 Diff 行，**手动新建一条检视意见**。
    * 轻量展示该 PR 在 GitHub 上已有的历史评论（区分“已有远程评论”与“本地待发草稿”），避免重复评审。
  * **右侧：讲解与检视卡片区**
    * 导读卡片与检视卡片按对应代码行范围在右侧堆叠排列，与左侧代码**双向点击锚定高亮**。
    * **默认导读粒度（提示词可配置）**：
      * 非业务文件（测试、文档、配置、脚本等）：默认**文件级**简明讲解。
      * 业务代码：默认按**语义修改块**（软参考 3~10 行逻辑单元）拆解修改内容与业务意义。
    * **每条检视意见卡片能力**：
      * 严重级别标签：`Blocker` / `Bug` / `Suggestion` / `Nitpick` / `Question`（以及 PR 更新后的 `Outdated` 过期标记）。
      * **勾选框**（默认全部不勾选，勾选表示纳入本次发布）。
      * **手动编辑**意见标题与正文（Markdown 预览/编辑）。
      * **「与 AI 讨论」按钮**：点击后从页面右侧滑出独立**讨论抽屉（Drawer）**（避免原地展开撑乱左右代码对齐），支持围绕该条意见进行多轮追问（Agent 可继续查仓核实），并支持「将结论更新到检视意见」。
* **右下角悬浮操作栏**：
  * **「总结所有意见」按钮**：汇总当前已勾选的检视意见（若未勾选则提示），生成可编辑的 PR 顶层总结（Review Body）。
  * **「发布检视意见」按钮**：弹出发布确认框，展示本次待发布的勾选意见清单与可选总结（**支持无总结直接发布**），让用户选择 GitHub Review 类型（`Comment` / `Approve` / `Request Changes` 或保存为 `Pending Draft`），确认后调用 GitHub API 一次性提交正式 Review。

### 2.5 设置页
* **GitHub 认证**：配置 Fine-grained PAT，或一键检测/复用本机已登录的 `gh` CLI（`gh auth token`）。
* **托管缓存目录**：用户指定本地缓存根目录（如 `~/DeepViewerCache`），展示磁盘占用、支持手动清理及自动过期回收天数配置。
* **AI 模型与 Agent 配置**：支持配置多个 Provider Profile（Base URL、API Key、Model、协议类型 OpenAI/Anthropic、温度与最大 Tool 步数），支持分别指定导读模型与检视模型。
* **提示词与过滤规则**：可自定义概览摘要 Prompt、代码导读粒度 Prompt、代码检视规则 Prompt，以及默认忽略文件规则（如 lockfile、自动生成代码、构建产物）。

---

## 3. 系统架构与技术栈选型

### 3.1 技术栈清单（全栈 TypeScript）

| 层级 | 选型 | 选型理由 |
| :--- | :--- | :--- |
| **工程管理** | `pnpm` Workspace Monorepo + TypeScript 5 | 前后端共享 Schema/DTO 类型，单仓维护与 CLI 分发极轻 |
| **前端应用** | React 19 + Vite + Tailwind CSS + Zustand + TanStack Query | 开发体验与生态成熟，适合高频交互的 Diff 与流式卡片 UI |
| **代码 Diff 渲染** | `@pierre/diffs` 或 `shiki` + 自研行锚定虚拟列表 | 精准控制左右行号锚定、划行建评与右侧卡片高度对齐 |
| **后端服务** | Node.js (>=20) + Hono + Zod | 极轻高性能，原生支持 SSE 流式输出，与 TypeScript/Zod 契合度极高 |
| **本地数据库** | SQLite (`better-sqlite3`) + Drizzle ORM | 零外部数据库依赖，单文件持久化，支持强类型查询与平滑迁移 |
| **GitHub 接入** | `@octokit/rest` + 可选复用 `gh auth token` | 官方类型完备，覆盖 PR 列表、已有评论与正式 Review 提交 |
| **本地代码检索** | 本地 `git` + `ripgrep` (`rg`，缺失时降级 `git grep`) | 毫秒级跨文件全文搜索与定义/调用方查找 |
| **窗口启动器** | Node CLI 探测本机 Chrome / Edge `--app` 模式 | 独立窗口观感 + 零 Electron/Rust 打包签名成本 |

### 3.2 Monorepo 目录规划

```text
DeepViewer/
├── packages/
│   ├── shared/              # 前后端共享的 Zod Schema、DTO、Agent 协议与常量
│   ├── server/              # Hono 本地服务、SQLite、GitHub 适配、Git 缓存与 Agent 引擎
│   │   ├── src/
│   │   │   ├── db/          # Drizzle Schema、迁移脚本与本地数据访问层
│   │   │   ├── git/         # Bare Repo / Partial Clone / Worktree 托管缓存管理
│   │   │   ├── host/        # GitHostProvider 接口与 GitHub 实现
│   │   │   ├── agent/       # AgentProvider 接口、内置 Agent Loop、只读工具箱与行号校验器
│   │   │   └── routes/      # REST API + SSE 任务流接口
│   ├── web/                 # React + Vite 单页应用（构建后由 server 托管静态资源）
│   └── cli/                 # 启动入口（端口探测、拉起 server、启动 Chrome/Edge --app 窗口）
└── docs/
    └── design.md            # 本设计文档
```

### 3.3 独立窗口启动机制（Chrome / Edge `--app`）
1. CLI 启动本地 Hono 服务（默认绑定 `127.0.0.1`，仅本机可访问，随机空闲端口或用户指定 `--port`）。
2. 按操作系统探测本机浏览器可执行路径（macOS 检查 `/Applications/Google Chrome.app`、`Microsoft Edge.app`、`Brave Browser.app` 等；Windows 检查注册表/常见安装目录；Linux 检查 `google-chrome`、`chromium`、`microsoft-edge`）。
3. 使用 `--app=http://127.0.0.1:<port> --window-size=1440,960`（配合独立 `--user-data-dir` 可选或默认 profile）拉起独立窗口；若未检测到 Chromium 浏览器或用户指定 `--browser`，自动降级调用系统默认浏览器打开。
4. 开发模式下，前后端独立热更新（Vite dev server 代理 API 到 Hono）；发布/本地运行时，Hono 直接托管 `web/dist` 静态产物，一条命令即开即用。

---

## 4. 本地 Git 自动托管缓存与跨文件上下文引擎

第一版强制走用户指定的本地缓存目录（`<cache_dir>`），确保所有分析任务都在真实、完整的代码树上执行。

### 4.1 缓存目录布局（Bare Repo + Worktree）

```text
<cache_dir>/
├── repos/
│   └── github.com/
│       └── <owner>/
│           └── <repo>.git/            # 共享 Bare 仓库（Partial Clone，极省空间）
└── worktrees/
    └── github.com/
        └── <owner>/
            └── <repo>/
                └── pr-<number>/       # 当前 PR 对应的独立 detached worktree
```

### 4.2 同步与检出流程
1. **首次缓存仓库**：
   ```bash
   git clone --bare --filter=blob:none <repo_url> <bare_repo_dir>
   ```
   使用 blobless partial clone，仅拉取提交图与目录树，按需拉取文件内容，大仓库首次准备也能在数秒内完成。
2. **拉取任意 PR（天然兼容外部 Fork PR）**：
   ```bash
   git -C <bare_repo_dir> fetch origin \
     +refs/pull/<pr_number>/head:refs/deepviewer/pr/<pr_number>/head \
     <base_sha_or_ref>
   ```
   GitHub 服务端统一暴露 `refs/pull/<N>/head`，因此来自外部 fork 的 PR 无需额外配置 remote 即可完整检出。
3. **创建/更新 Worktree**：
   * 首次：`git -C <bare_repo_dir> worktree add --detach <worktree_dir> <head_sha>`
   * PR 有新 Commit 时：先 `fetch` 更新 ref，再在 `<worktree_dir>` 执行 `git checkout --detach <new_head_sha>`。
4. **私有仓鉴权安全**：
   * 严禁将 GitHub PAT 写入 `.git/config` 的 remote URL。
   * 每次执行 `git clone/fetch` 时，通过临时环境变量或 `git -c http.extraHeader="AUTHORIZATION: basic <base64>"`（配合子进程 stdin/env 传递，不打入日志）完成鉴权，磁盘零明文残留。
5. **本地 Diff 与文件读取**：
   * 变更文件清单与 Diff 直接由本地 `git diff <base_sha>...<head_sha>` 生成，零 GitHub API 速率限制。
   * 当用户触发清理或超出自动回收天数（如默认 14 天未访问）时，通过 `git worktree remove --force` + `git worktree prune` 安全回收磁盘空间。

---

## 5. Agent 引擎与 `AgentProvider` 扩展架构

### 5.1 统一 `AgentProvider` 契约
为兼顾 v0.1 稳定性与未来“自定义 Agent API”的开放性，所有 AI 任务统一经由 `AgentProvider` 抽象调用：

```ts
export type AgentTaskKind =
  | 'pr_summary'         // PR 概览摘要 + 建议阅读顺序
  | 'file_explanation'   // 单文件细粒度/文件级代码导读
  | 'pr_review'          // 基于全仓上下文的深度代码检视
  | 'comment_discuss'    // 针对单条检视意见的多轮追问
  | 'review_summary';    // 基于已勾选意见生成发布总评

export interface AgentProvider {
  readonly id: string;
  readonly kind: 'builtin_llm' | 'http_agent' | 'cli_agent';
  runTask(input: AgentTaskInput, signal: AbortSignal): AsyncIterable<AgentStreamEvent>;
}
```

* **v0.1 主力实现 (`builtin_llm`)**：内置可控 Agent Loop，兼容 OpenAI-compatible（含 OpenAI / DeepSeek / Ollama / vLLM / 企业中转网关）与 Anthropic API。
* **v0.2 扩展实现**：
  * `http_agent`：按标准 JSON/SSE 契约对接用户自研 Agent 服务。
  * `cli_agent`：封装本地 CLI Agent（如 Claude Code、Codex CLI 等），复用订阅额度。

### 5.2 内置 Agent 的只读代码探索工具箱
所有工具均严格沙箱化到当前 PR 的 `<worktree_dir>`（禁止路径穿越 `..`，禁止任何写操作与任意 shell 执行）：

| 工具名 | 作用 | 实现方式 |
| :--- | :--- | :--- |
| `get_file_diff` | 获取指定文件的精确 Diff 与合法行号表 | 本地 `git diff` 解析 |
| `read_file` | 读取仓库**任意文件**指定行区间（支持跨文件追踪） | 本地 fs 只读 + 行数上限截断 |
| `search_code` | 在全仓检索符号定义、调用方、配置项 | `rg`（降级 `git grep`） |
| `find_files` / `list_dir` | 探索目录结构、查找关联测试/类型文件 | 本地目录遍历（自动尊重 `.gitignore`） |
| `git_show_base` | 读取某文件在 `base_sha` 时的旧版本内容 | `git show <base_sha>:<path>` |
| `git_blame` | 查看某段代码的历史提交背景与动机 | `git blame -L` |

### 5.3 任务编排、流式体验与行号校验机制
1. **代码导读（`file_explanation`）**：
   * 按默认忽略规则（lockfile、生成物等）过滤后，优先按“建议阅读顺序”并发受控（如并发 2~3 文件）流式生成并实时落库；支持单文件随时重跑或中途取消。
   * Prompt 注入用户自定义粒度策略：非业务文件（测试/文档/配置）输出文件级概览；业务文件按语义块（软参考 3~10 行）输出 `{ startLine, endLine, side, title, explanation, significance }`。
2. **代码检视（`pr_review`）**：
   * 检视前注入两类关键上下文：变更 Diff + GitHub 已有评论（防重复吐槽）。
   * Agent 通过只读工具跨文件验证调用链、边界条件、并发/资源安全、错误处理与架构一致性，最终以严格 JSON Schema 输出检视条目列表。
3. **GitHub Review 行号合法性校验与纠偏（防 422 报错）**：
   * GitHub Pull Request Review API 严格限制：行内评论的 `(side, start_line, line)` 必须落在 Diff Hunk 实际覆盖的行号内。
   * 后端解析 `git diff` 生成每个文件的**合法可评论行集合**（区分 `LEFT` 删除行与 `RIGHT` 新增/上下文行）。
   * AI 输出每条检视意见后，经行号校验器检查：
     * 合法：直接锚定；
     * 轻微越界（如偏移 1~3 行）：自动吸附到同一 Hunk 内最近合法行并记录修正；
     * 无法锚定到 Diff 行：自动降级为**文件级评论**（UI 清晰标识），确保点击“发布检视意见”时 100% 符合 GitHub API 规范。

---

## 6. 本地持久化数据模型（SQLite）

SQLite 数据文件存放在 `<app_data_dir>/deepviewer.db`（或跟随用户配置目录），核心表结构设计如下：

| 表名 | 核心字段 | 说明 |
| :--- | :--- | :--- |
| `app_settings` | `key`, `value_json`, `updated_at` | 缓存根目录、GitHub 认证方式、默认忽略规则、自定义 Prompts、默认语言 |
| `agent_providers` | `id`, `name`, `kind`, `base_url`, `model`, `api_key_enc`, `config_json` | 多套模型/Agent 配置（支持导读与检视分选不同模型） |
| `watched_repos` | `id`, `host`, `owner`, `repo`, `default_branch`, `last_synced_at` | 用户关注的仓库列表 |
| `pull_requests` | `id`, `repo_id`, `pr_number`, `title`, `author`, `state`, `base_sha`, `head_sha`, `url`, `updated_at` | PR 基础元信息与当前最新 commit 指针 |
| `pr_summaries` | `id`, `pr_id`, `head_sha`, `lang` (`zh`/`en`/`bilingual`), `summary_json`, `reading_order_json`, `created_at` | 概览摘要与建议阅读顺序（按 `head_sha + lang` 缓存） |
| `file_explanations` | `id`, `pr_id`, `head_sha`, `file_path`, `file_blob_sha`, `hunk_hash`, `granularity_mode`, `blocks_json`, `status`, `created_at` | 文件级/分块级导读持久化；**按 `file_blob_sha` 与 `hunk_hash` 复用未改动文件缓存** |
| `review_comments` | `id`, `pr_id`, `head_sha`, `file_path`, `side`, `start_line`, `end_line`, `severity`, `source` (`ai`/`manual`), `title`, `body`, `selected_for_publish` (默认 `0`), `is_outdated` (默认 `0`), `published_review_id`, `updated_at` | 每条检视意见的完整生命周期（AI 生成、人工编辑、勾选发布、历史归档） |
| `comment_threads` | `id`, `comment_id`, `role` (`user`/`assistant`), `content`, `tool_trace_json`, `created_at` | 单条检视意见对应的 AI 讨论抽屉多轮记录 |
| `review_drafts` | `id`, `pr_id`, `head_sha`, `summary_body`, `event_type`, `published_at` | 右下角「总结所有意见」结果及已发布 Review 记录 |

### PR 更新（新 Commit）时的增量复用策略
1. 打开已分析过的 PR 时，拉取最新 `head_sha` 与本地记录比对；若有更新，在导航栏展示温和的「检测到新提交」提示，不强行覆盖当前阅读视图。
2. 用户点击「同步到最新提交」后：
   * 更新本地 Worktree 到新 `head_sha`；
   * 对比新旧 Diff：对 `file_blob_sha` + `hunk_hash` 未变化的文件，**直接继承已有导读缓存**，仅对变更文件触发增量重算；
   * 对未发布的检视意见，校验其行号在新 Diff 中是否仍然有效：有效则保留勾选状态，失效则自动标记 `is_outdated = 1` 并取消勾选，避免把旧意见误发到错行。

---

## 7. 前后端通信、安全护栏与分阶段路线图

### 7.1 核心 API 与流式事件（Hono REST + SSE）
* **配置与仓库**：
  * `GET/PUT /api/settings`、`GET/POST/DELETE /api/providers`、`GET /api/github/auth-status`
  * `GET/POST/DELETE /api/repos`、`GET /api/repos/:id/prs`、`POST /api/cache/prune`
* **PR 工作流**：
  * `GET /api/prs/:repoId/:prNumber`（元信息 + 本地同步状态 + 已有远程评论）
  * `POST /api/prs/:repoId/:prNumber/sync`（SSE：Bare Repo Fetch + Worktree 检出实时进度）
  * `GET /api/prs/:repoId/:prNumber/diff`（本地解析的结构化 Diff + 合法行号范围）
  * `POST /api/prs/:repoId/:prNumber/summary`（SSE：生成中/英/双语摘要与建议阅读顺序）
  * `POST /api/prs/:repoId/:prNumber/explain`（SSE：按文件流式生成/重跑导读，支持单文件与取消）
  * `POST /api/prs/:repoId/:prNumber/review`（SSE：Agent 深度检视，流式返回工具调用进度与检视意见）
* **检视意见、讨论与发布**：
  * `POST/PATCH/DELETE /api/comments`（手动划行新建、编辑、勾选/取消勾选）
  * `POST /api/comments/:id/discuss`（SSE：单条意见 AI 讨论抽屉，支持查仓工具）
  * `POST /api/prs/:repoId/:prNumber/summarize-review`（总结所有已勾选意见）
  * `POST /api/prs/:repoId/:prNumber/publish-review`（向 GitHub 提交正式 Review 或 Pending Draft）

### 7.2 成本、性能与安全护栏
1. **大 PR 防护**：默认内置可配置忽略规则（`*.lock`、`package-lock.json`、`pnpm-lock.yaml`、构建产物、二进制、超长单行压缩文件）；发起全量导读或检视前在 UI 展示改动文件数、有效变更行数与预估 Token 范围。
2. **Agent 循环限额**：每次任务内置 `maxToolSteps`（如单次检视最多 25~40 次工具调用）、单次 `read_file` 行数上限与总 Token 上限，并全程支持前端一键 `Abort` 中止。
3. **本机安全**：
   * 服务默认仅监听 `127.0.0.1`（不暴露局域网），避免他人访问本机代码与 Token。
   * GitHub Token 与 LLM API Key 仅存本机（优先加密存储，绝不写入 `.git/config` 或前端日志）。
   * Agent 工具集严格只读且路径强校验 `resolvedPath.startsWith(worktreeRoot)`，绝不执行任意终端命令。

### 7.3 分阶段研发路线图

#### Milestone 1：v0.1 核心闭环（可用、好用、完整跑通）
* Monorepo 骨架搭建（`shared` / `server` / `web` / `cli`）+ SQLite 持久化 + Chrome/Edge `--app` 独立窗口启动器。
* 设置页：GitHub 鉴权（PAT / 自动复用 `gh auth token`）、指定本地托管缓存目录、LLM Provider 配置、自定义导读/检视 Prompt。
* 仓库关注列表 + Open PR 列表 + PR 号/URL 直达。
* 自动托管缓存引擎（Bare Partial Clone + `refs/pull/<N>/head` + Worktree + 缓存清理）。
* PR 概览页：元信息 + 中文/英文/双语 AI 摘要 + 建议阅读顺序。
* PR 详情页：
  * 左侧 Diff 视图（含 GitHub 已有评论展示 + 人工划行新建意见）；
  * 右侧导读卡片与检视卡片堆叠 + 双向高亮 + 视图过滤；
  * 独立触发「AI 导读」与「AI 检视」（基于 Worktree 只读工具箱跨文件检索）；
  * 单条检视意见：严重级别分级、手动编辑、默认不勾选、右侧「与 AI 讨论」抽屉；
  * 右下角「总结所有意见」+「发布检视意见」（支持有/无总结，支持 `Comment` / `Approve` / `Request Changes` / `Pending Draft`）。

#### Milestone 2：v0.2 体验深化与开放 Agent 生态
* 新 Commit 增量同步（未改动文件自动复用导读缓存、失效意见自动标记 `Outdated`）。
* `AgentProvider` 扩展：`cli_agent`（支持调用本机 Claude Code / Codex CLI 等）与 `http_agent`（对接自定义 HTTP Agent API）。
* 跨仓库首页仪表盘（汇总所有关注仓库中“待我 Review 的 PR”）。
* 导出 Markdown 评审报告与自定义 Prompt 预设模板库（按语言/团队规范切换）。

#### Milestone 3：v0.3 多平台扩展
* 基于 `GitHostProvider` 抽象扩展 GitLab、Gitee、Bitbucket 支持。
* 可选支持更多交互增强（如键盘快捷键全流程 Review、Split Diff 细节优化）。
