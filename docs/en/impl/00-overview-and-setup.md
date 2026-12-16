# 00. Implementation Overview, Project Structure & Development Standards

> **Audience**: The Implementation Agent responsible for writing the DeepViewer v0.1 codebase.
> **Mandatory Requirement**: Strictly adhere to all file paths, type names, API contracts, SQLite column names, and boundary constraints specified in this document and sub-documents `01`–`06`. **Do not invent unspecified interface fields, skip validation logic, or alter data flows.**

---

## 1. Implementation Document Index & Reading Order

This implementation design is split into 7 standalone documents ordered by module dependencies. Before starting any implementation task, read this document first, followed by the relevant module document(s):

| Document | Scope | Target Package(s) |
| :--- | :--- | :--- |
| [00-overview-and-setup.md](./00-overview-and-setup.md) | Directory tree, monorepo configuration, dependency list, coding & error standards | Root configuration |
| [01-shared-contracts-and-db.md](./01-shared-contracts-and-db.md) | Full Zod schemas/TS types, default prompts, SQLite schema & DAOs | `packages/shared`, `packages/server/src/db` |
| [02-git-cache-and-github.md](./02-git-cache-and-github.md) | GitHub integration, Bare+Worktree Managed Cache, Diff parsing & Line Number Correction algorithm | `packages/server/src/host`, `packages/server/src/git` |
| [03-agent-engine-and-prompts.md](./03-agent-engine-and-prompts.md) | `AgentProvider`, OpenAI/Anthropic tool loops, read-only toolbox, 5 complete prompts | `packages/server/src/agent` |
| [04-backend-api-and-cli.md](./04-backend-api-and-cli.md) | Full Hono REST + SSE endpoints, task abort registry, Chrome/Edge `--app` CLI launcher | `packages/server/src/routes`, `packages/cli` |
| [05-frontend-ui-and-interactions.md](./05-frontend-ui-and-interactions.md) | Page routing, Zustand state, SSE stream consumption, Diff anchoring & full review workbench components | `packages/web` |
| [06-execution-plan-and-tests.md](./06-execution-plan-and-tests.md) | 8-phase dependency-ordered atomic development checklist, test cases & acceptance commands | Repo-wide testing & acceptance |

---

## 2. Runtime Environment & Global Technical Conventions

* **Node.js**: `>= 20.11.0` (LTS)
* **Package Manager**: `pnpm >= 9.0.0`
* **Required System Commands**: `git >= 2.30` must be installed locally; `rg` (ripgrep) is optional (used for fast cross-file search; automatically falls back to `git grep` if absent); `gh` (GitHub CLI) is optional (used for one-click session reuse).
* **Module Standard**: **ESM** across the entire repository (every `package.json` sets `"type": "module"`).
* **Naming Conventions**:
  * TypeScript code and REST/SSE JSON payloads: **`camelCase`** throughout.
  * SQLite table names and column names: **`snake_case`** throughout (Drizzle ORM maps them to TS `camelCase` properties).
  * URL path segments and query parameters: `kebab-case` for paths, `camelCase` for parameters.
* **Unified Error Response Format** (must be followed by all non-2xx REST responses):
  ```json
  {
    "error": {
      "code": "GITHUB_AUTH_REQUIRED",
      "message": "Please configure a GitHub Token in Settings or sign in with the gh CLI first",
      "details": {}
    }
  }
  ```
* **Standard Error Code Enum**:
  `VALIDATION_ERROR` (400), `NOT_FOUND` (404), `CONFLICT` (409), `GITHUB_AUTH_REQUIRED` (401), `GITHUB_API_ERROR` (502), `CACHE_DIR_NOT_CONFIGURED` (400), `GIT_SYNC_ERROR` (500), `LLM_PROVIDER_NOT_CONFIGURED` (400), `LLM_API_ERROR` (502), `TASK_ABORTED` (499), `INTERNAL_ERROR` (500).

---

## 3. Complete Target Repository Directory Tree

The Implementation Agent must create directories and files strictly matching the following paths:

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

## 4. Root & Package Configuration Specifications

### 4.1 `pnpm-workspace.yaml`
```yaml
packages:
  - 'packages/*'
```

### 4.2 Root `package.json`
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
> Note: `packages/web/tsconfig.json` overrides `"module": "ESNext"`, `"moduleResolution": "Bundler"`, `"jsx": "react-jsx"`, and `"noEmit": true`. In contrast, `shared` / `server` / `cli` inherit `NodeNext`, so **all relative imports must include the `.js` extension** (e.g., `import { db } from './client.js'`); otherwise Node will throw an error when executing compiled output.

### 4.4 Package Dependency Lists

1. **`@deepviewer/shared`** (`packages/shared/package.json`)
   * `dependencies`: `zod@^3.24.1`, `minimatch@^10.0.1`
   * `main` & `exports`: point to `./dist/index.js`; `types`: `./dist/index.d.ts`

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
     * `shiki@^1.24.2` (syntax highlighting with on-demand language loading)
     * `clsx@^2.1.1`, `tailwind-merge@^2.5.5`
   * `devDependencies`: `vite@^6.0.3`, `@vitejs/plugin-react@^4.3.4`, `tailwindcss@^4.0.0`, `@tailwindcss/vite@^4.0.0`, `@types/react@^19.0.0`, `@types/react-dom@^19.0.0`
   * `vite.config.ts`: dev server fixed on port `5173`, proxying `/api` to `http://127.0.0.1:3456` (`changeOrigin: true`, with buffering disabled to ensure real-time SSE stream delivery).

4. **`@deepviewer/cli`** (`packages/cli/package.json`)
   * `bin`: `{ "deepviewer": "./dist/index.js" }`
   * `dependencies`: `@deepviewer/server`: `workspace:*`, `commander@^13.0.0`
   * The entry file must begin with `#!/usr/bin/env node`.

---

## 5. Local Data Directory Resolution (`packages/server/src/config/paths.ts`)

* Application config and SQLite database directory `getAppDataDir()`:
  1. Prefer reading the `DEEPVIEWER_DATA_DIR` environment variable (CLI `--data-dir` injects this variable; test environments can point it to a temporary directory).
  2. Otherwise fall back to platform defaults:
     * macOS: `~/Library/Application Support/DeepViewer`
     * Windows: `%APPDATA%\DeepViewer`
     * Linux: `$XDG_CONFIG_HOME/deepviewer` or `~/.config/deepviewer`
* Files stored in this directory:
  * `deepviewer.db` (SQLite database)
  * `.secret.key` (32-byte random AES-256 key with file mode `0o600`, used solely for local encryption/decryption of stored tokens and API keys)
* **Managed Git Cache Directory** is not hardcoded by default; the user configures it explicitly on the Settings page (the UI suggests `path.join(os.homedir(), 'DeepViewerCache')` by default and validates write permissions before saving).
