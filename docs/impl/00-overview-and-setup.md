# 00. 实现总览、工程结构与开发环境规范

> **受众**：负责编写 DeepViewer v0.1 代码的实现 Agent。
> **强制要求**：严格遵守本文档及 `01`~`06` 子文档中的文件路径、类型命名、API 契约、SQLite 字段名与边界约束。**不要自行发明未约定的接口字段、不要跳过校验逻辑、不要更改数据流向。**

---

## 1. 实现文档索引与阅读顺序

本实现设计拆分为 7 篇独立文档，按模块依赖顺序组织。任何实现任务都应先读本篇，再读对应模块文档：

| 文档 | 内容范围 | 对应代码包 |
| :--- | :--- | :--- |
| [00-overview-and-setup.md](./00-overview-and-setup.md) | 目录树、Monorepo 配置、依赖清单、编码与错误规范 | 根目录配置 |
| [01-shared-contracts-and-db.md](./01-shared-contracts-and-db.md) | 全量 Zod Schema/TS 类型、默认 Prompt、SQLite 表结构与 DAO | `packages/shared`, `packages/server/src/db` |
| [02-git-cache-and-github.md](./02-git-cache-and-github.md) | GitHub 接入、Bare+Worktree 托管缓存、Diff 解析与行号纠偏算法 | `packages/server/src/host`, `packages/server/src/git` |
| [03-agent-engine-and-prompts.md](./03-agent-engine-and-prompts.md) | `AgentProvider`、OpenAI/Anthropic 工具循环、只读工具箱、5 套完整 Prompt | `packages/server/src/agent` |
| [04-backend-api-and-cli.md](./04-backend-api-and-cli.md) | Hono REST + SSE 全量接口、任务中断注册表、Chrome/Edge `--app` CLI 启动器 | `packages/server/src/routes`, `packages/cli` |
| [05-frontend-ui-and-interactions.md](./05-frontend-ui-and-interactions.md) | 页面路由、Zustand 状态、SSE 流消费、Diff 锚定与检视工作台全套组件 | `packages/web` |
| [06-execution-plan-and-tests.md](./06-execution-plan-and-tests.md) | 按依赖拆分的 8 阶段原子开发任务清单、测试用例与验收命令 | 全仓测试与验收 |

---

## 2. 运行环境与全局技术约定

* **Node.js**: `>= 20.11.0`（LTS）
* **包管理器**: `pnpm >= 9.0.0`
* **系统前置命令**: 本机必须已安装 `git >= 2.30`；可选安装 `rg`（ripgrep，用于快速跨文件检索，若缺失自动降级为 `git grep`）；可选安装 `gh`（GitHub CLI，用于一键复用登录态）。
* **模块规范**: 全仓使用 **ESM**（所有 `package.json` 均设 `"type": "module"`）。
* **命名规范**:
  * TypeScript 代码与 REST/SSE JSON 载荷：统一 **`camelCase`**。
  * SQLite 数据库表名与列名：统一 **`snake_case`**（Drizzle ORM 负责映射为 TS `camelCase` 属性）。
  * URL 路径参数与 Query 参数：路径用 `kebab-case`，参数用 `camelCase`。
* **统一错误响应格式**（所有非 2xx REST 响应必须遵循）：
  ```json
  {
    "error": {
      "code": "GITHUB_AUTH_REQUIRED",
      "message": "请先在设置页配置 GitHub Token 或登录 gh CLI",
      "details": {}
    }
  }
  ```
* **标准错误码枚举**：
  `VALIDATION_ERROR` (400)、`NOT_FOUND` (404)、`CONFLICT` (409)、`GITHUB_AUTH_REQUIRED` (401)、`GITHUB_API_ERROR` (502)、`CACHE_DIR_NOT_CONFIGURED` (400)、`GIT_SYNC_ERROR` (500)、`LLM_PROVIDER_NOT_CONFIGURED` (400)、`LLM_API_ERROR` (502)、`TASK_ABORTED` (499)、`INTERNAL_ERROR` (500)。

---

## 3. 目标仓库完整目录树

实现 Agent 必须严格按以下路径创建目录与文件：

```text
DeepViewer/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .gitignore
├── docs/
│   ├── design.md
│   └── impl/
│       ├── 00-overview-and-setup.md
│       └── ...
└── packages/
    ├── shared/
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       ├── index.ts
    │       ├── schemas/
    │       │   ├── settings.ts
    │       │   ├── provider.ts
    │       │   ├── repo.ts
    │       │   ├── diff.ts
    │       │   ├── analysis.ts
    │       │   ├── comment.ts
    │       │   └── sse.ts
    │       ├── defaults/
    │       │   ├── prompts.ts
    │       │   └── ignore.ts
    │       └── utils/
    │           └── pr-url.ts
    ├── server/
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       ├── index.ts
    │       ├── app.ts
    │       ├── config/
    │       │   └── paths.ts
    │       ├── db/
    │       │   ├── client.ts
    │       │   ├── schema.ts
    │       │   ├── migrate.ts
    │       │   ├── crypto.ts
    │       │   └── repositories/
    │       │       ├── settings.repo.ts
    │       │       ├── providers.repo.ts
    │       │       ├── repos.repo.ts
    │       │       ├── prs.repo.ts
    │       │       ├── explanations.repo.ts
    │       │       └── comments.repo.ts
    │       ├── host/
    │       │   ├── types.ts
    │       │   ├── github-auth.ts
    │       │   └── github.provider.ts
    │       ├── git/
    │       │   ├── exec.ts
    │       │   ├── cache-manager.ts
    │       │   ├── diff-parser.ts
    │       │   └── line-validator.ts
    │       ├── agent/
    │       │   ├── types.ts
    │       │   ├── registry.ts
    │       │   ├── tools.ts
    │       │   ├── json-repair.ts
    │       │   ├── llm-clients/
    │       │   │   ├── openai.client.ts
    │       │   │   └── anthropic.client.ts
    │       │   ├── builtin.provider.ts
    │       │   └── tasks/
    │       │       ├── pr-summary.task.ts
    │       │       ├── file-explain.task.ts
    │       │       ├── pr-review.task.ts
    │       │       ├── comment-discuss.task.ts
    │       │       └── review-summary.task.ts
    │       ├── services/
    │       │   ├── task-registry.ts
    │       │   ├── pr-sync.service.ts
    │       │   └── review-publish.service.ts
    │       └── routes/
    │           ├── settings.routes.ts
    │           ├── providers.routes.ts
    │           ├── repos.routes.ts
    │           ├── prs.routes.ts
    │           ├── ai.routes.ts
    │           └── comments.routes.ts
    ├── web/
    │   ├── package.json
    │   ├── tsconfig.json
    │   ├── vite.config.ts
    │   ├── index.html
    │   └── src/
    │       ├── main.tsx
    │       ├── App.tsx
    │       ├── index.css
    │       ├── lib/
    │       │   ├── api.ts
    │       │   ├── sse.ts
    │       │   └── query-keys.ts
    │       ├── stores/
    │       │   └── workbench.store.ts
    │       ├── components/
    │       │   ├── layout/
    │       │   ├── pr/
    │       │   ├── diff/
    │       │   ├── cards/
    │       │   ├── drawer/
    │       │   └── modals/
    │       └── pages/
    │           ├── WelcomePage.tsx
    │           ├── RepoPrListPage.tsx
    │           ├── PrOverviewPage.tsx
    │           ├── PrDetailPage.tsx
    │           └── SettingsPage.tsx
    └── cli/
        ├── package.json
        ├── tsconfig.json
        └── src/
            ├── index.ts
            └── browser.ts
```

---

## 4. 根目录与各包配置文件规范

### 4.1 `pnpm-workspace.yaml`
```yaml
packages:
  - 'packages/*'
```

### 4.2 根 `package.json`
```json
{
  "name": "deepviewer",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "pnpm --parallel --filter @deepviewer/server --filter @deepviewer/web dev",
    "build": "pnpm --filter @deepviewer/shared build && pnpm --filter @deepviewer/web build && pnpm --filter @deepviewer/server build && pnpm --filter @deepviewer/cli build",
    "typecheck": "pnpm -r typecheck",
    "test": "vitest run",
    "start": "node packages/cli/dist/index.js"
  },
  "devDependencies": {
    "typescript": "^5.7.2",
    "vitest": "^2.1.8",
    "@types/node": "^22.10.1"
  }
}
```

### 4.3 `tsconfig.base.json`
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "isolatedModules": true,
    "noUncheckedIndexedAccess": true
  }
}
```
> 注意：`packages/web/tsconfig.json` 覆盖 `"module": "ESNext"`, `"moduleResolution": "Bundler"`, `"jsx": "react-jsx"`, `"noEmit": true`。而 `shared` / `server` / `cli` 继承 `NodeNext`，**所有相对导入必须带 `.js` 扩展名**（如 `import { db } from './client.js'`），否则 Node 运行编译产物会报错。

### 4.4 各子包依赖清单

1. **`@deepviewer/shared`** (`packages/shared/package.json`)
   * `dependencies`: `zod@^3.24.1`, `minimatch@^10.0.1`
   * `main` & `exports`: 指向 `./dist/index.js`，`types`: `./dist/index.d.ts`

2. **`@deepviewer/server`** (`packages/server/package.json`)
   * `dependencies`:
     * `@deepviewer/shared`: `workspace:*`
     * `hono@^4.6.14`
     * `@hono/node-server@^1.13.7`
     * `better-sqlite3@^11.7.0`
     * `drizzle-orm@^0.38.2`
     * `@octokit/rest@^21.0.2`
     * `zod@^3.24.1`
     * `nanoid@^5.0.9`
     * `p-limit@^6.2.0`
   * `devDependencies`: `@types/better-sqlite3@^7.6.12`, `tsx@^4.19.2`
   * `scripts`: `"dev": "tsx watch src/index.ts"`, `"build": "tsc"`, `"typecheck": "tsc --noEmit"`

3. **`@deepviewer/web`** (`packages/web/package.json`)
   * `dependencies`:
     * `@deepviewer/shared`: `workspace:*`
     * `react@^19.0.0`, `react-dom@^19.0.0`
     * `react-router-dom@^7.1.1`
     * `@tanstack/react-query@^5.62.7`
     * `zustand@^5.0.2`
     * `lucide-react@^0.468.0`
     * `react-markdown@^9.0.1`, `remark-gfm@^4.0.0`
     * `shiki@^1.24.2`（代码语法高亮，按需加载语言）
     * `clsx@^2.1.1`, `tailwind-merge@^2.5.5`
   * `devDependencies`: `vite@^6.0.3`, `@vitejs/plugin-react@^4.3.4`, `tailwindcss@^4.0.0`, `@tailwindcss/vite@^4.0.0`, `@types/react@^19.0.0`, `@types/react-dom@^19.0.0`
   * `vite.config.ts`: 开发服务器固定端口 `5173`，将 `/api` 代理到 `http://127.0.0.1:3456`（`changeOrigin: true`，且禁用缓冲以保证 SSE 流实时送达）。

4. **`@deepviewer/cli`** (`packages/cli/package.json`)
   * `bin`: `{ "deepviewer": "./dist/index.js" }`
   * `dependencies`: `@deepviewer/server`: `workspace:*`, `commander@^13.0.0`
   * 入口文件顶部必须含 `#!/usr/bin/env node`。

---

## 5. 本地数据目录解析规范 (`packages/server/src/config/paths.ts`)

* 应用配置与 SQLite 数据库目录 `getAppDataDir()`:
  1. 优先读取环境变量 `DEEPVIEWER_DATA_DIR`（CLI `--data-dir` 会注入此变量，测试环境可指向临时目录）。
  2. 否则按平台默认：
     * macOS: `~/Library/Application Support/DeepViewer`
     * Windows: `%APPDATA%\DeepViewer`
     * Linux: `$XDG_CONFIG_HOME/deepviewer` 或 `~/.config/deepviewer`
* 该目录下存放：
  * `deepviewer.db`（SQLite 数据库）
  * `.secret.key`（32 字节随机 AES-256 密钥，文件权限 `0o600`，仅用于本地加解密存储的 Token 与 API Key）
* **托管 Git 缓存目录**不默认写死，由用户在设置页显式配置（UI 建议默认填 `path.join(os.homedir(), 'DeepViewerCache')`，保存前校验可写权限）。
