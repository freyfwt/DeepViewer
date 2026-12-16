# DeepViewer

**English** | [简体中文](./README.zh-CN.md)

> **An open-source, local-first PR code comprehension and review workbench centered on custom Agent APIs and repository-wide cross-file context.**

DeepViewer completely decouples **"helping you understand the code (private, persisted locally)"** from **"producing review comments (human-reviewed and curated before publishing)"**. Powered by a local Bare Repo + Detached Worktree managed cache, the AI Agent can look up callers across files, read full source files, and inspect `git blame` instead of guessing blindly from diffs alone. All review comments are unchecked by default, support per-comment editing and in-depth AI follow-up in a side drawer, and let you decide whether to summarize and publish an official Review to GitHub.

---

## Core Features

* **Repository Watchlist & Direct PR Access**: Watch your frequently used GitHub repositories to browse Open PR lists, or paste any GitHub PR URL / `owner/repo#123` to jump straight in.
* **Multi-Language PR Overview**: Generate AI motivation and change summaries in **Chinese / English / Bilingual** (each persisted and cached independently), complete with an AI-recommended **Guided Reading Order**.
* **Decoupled Fine-Grained Code Walkthrough**: A GitHub Files Changed-style split workbench with a code Diff on the left (Unified / Split + Shiki syntax highlighting) and block-by-block walkthroughs on the right (file-level for non-business files and Semantic Change Blocks for business code by default, with fully customizable prompts), permanently saved in SQLite.
* **Repository-Wide Cross-File AI Code Review**: Triggerable independently of the walkthrough; includes a built-in read-only Worktree toolbox (`read_file`, `search_code`, `git_show_base`, `git_blame`, etc.) and automatic GitHub line-number validation & correction (preventing HTTP 422 errors).
* **Full Human-in-the-Loop Control**:
  * All AI review comments are **unchecked by default**, with severity filtering and manual editing;
  * Click or Shift-select diff lines to manually create comments;
  * Open the right-side **AI Discussion Drawer** on any comment to debate and verify against the codebase on the fly, and update the comment body with one click;
  * In the bottom-right panel, **summarize all selected comments** and publish an official GitHub Review with or without a summary (`Comment` / `Approve` / `Request Changes` / `Pending Draft`).
* **Local-First & Privacy-Safe**: The server binds strictly to `127.0.0.1`, and tokens / API keys are stored locally with AES-256-GCM encryption—never written to `.git/config`.

---

## Prerequisites

* **Node.js** `>= 20.11`
* **pnpm** `>= 9.0` (if not installed, run `corepack enable` or `npm i -g pnpm`)
* **git** `>= 2.30`
* **Chrome** or **Microsoft Edge** recommended (for launching a chromeless standalone app window; falls back automatically to the system default browser if not installed)
* *Optional*: `gh` (GitHub CLI, for one-click reuse of your existing login), `rg` (ripgrep, for faster cross-file code search; automatically falls back to `git grep` if unavailable)

---

## Install Desktop App (One-Click Launch on macOS / Windows / Linux)

In just 3 steps, install **DeepViewer** as a native-icon desktop app on your machine (zero Electron bloat, no code-signing warnings):

```bash
# 1. Clone the repository and enter the directory
git clone https://github.com/freyfwt/DeepViewer.git
cd DeepViewer

# 2. Install dependencies
pnpm install

# 3. Build and install the desktop app icon
pnpm install-app
```

Once installed, open DeepViewer as follows:

| Platform | Install Location | Usage |
| :--- | :--- | :--- |
| **macOS** | `/Applications/DeepViewer.app` (falls back to `~/Applications/DeepViewer.app` if lacking permissions) | Automatically compiles an ultra-lightweight native `WKWebView` window (~150 KB) with system `swiftc` (falls back to Chrome `--app` if `swiftc` is unavailable); launch from Launchpad / Spotlight with a persistent Dock icon, `Cmd+Tab` switching, and graceful `Cmd+Q` shutdown |
| **Windows** | `DeepViewer` shortcuts on **Desktop** and **Start Menu** | Double-click the icon to start silently and open a standalone window (no flashing cmd console) |
| **Linux** | `~/.local/share/applications/deepviewer.desktop` and app icon | Search and click DeepViewer in your desktop application launcher |

> **Tips**:
> * The background server runs in **singleton mode**: clicking the app icon again opens a window instantly instead of spawning duplicate servers.
> * **Stop background server**: click **"Stop Background Service"** at the bottom of the left sidebar, or run `pnpm stop-app` in a terminal.
> * **Update DeepViewer**: run `git pull && pnpm install && pnpm build` inside the project directory (no need to reinstall the app icon).
> * **Uninstall desktop icon**: run `pnpm uninstall-app` (only removes shortcuts / app entry; your local database and settings are preserved).
> * **Do not delete or move the project directory**: the desktop icon points to build artifacts inside this directory. If you move it, simply run `pnpm install-app` again.

---

## CLI Launch & Development Mode (Optional)

If you prefer not to install the desktop icon, you can start DeepViewer directly from the terminal:

```bash
# Build and start (opens in a Chrome/Edge --app standalone window by default)
pnpm build
pnpm start

# Force opening in a regular browser tab / start server only without opening a window
pnpm start -- --browser
pnpm start -- --no-open --port 3456

# Development hot-reload mode (Web http://localhost:5173 + Server http://127.0.0.1:3456)
pnpm dev
```

---

## First-Time Setup (~1 Minute)

After opening DeepViewer, click **"Settings"** at the bottom of the left sidebar and complete these 3 steps to start reviewing PRs:

1. **GitHub Authentication**: Enter a Fine-grained PAT, or click **"Reuse Local `gh` CLI"** for one-click setup.
2. **Managed Cache Directory**: Specify a local Git cache directory (e.g., `~/DeepViewerCache`) and click **"Save & Verify"**.
3. **AI Models & Agent**: Add an OpenAI-compatible or Anthropic model provider, test connectivity, and select your default models for **"Walkthrough & Summary"** and **"Review & Discussion"** at the top.

---

## Troubleshooting & Data Location

* **Local database & logs directory**:
  * macOS: `~/Library/Application Support/DeepViewer`
  * Windows: `%APPDATA%\DeepViewer`
  * Linux: `~/.config/deepviewer`
* If the desktop icon fails to open, check `launcher.log` and `server.log` in the directory above, or verify that `pnpm build` succeeded in the project directory.

---

## Documentation

* [Product Requirements & Technical Architecture Design](./docs/en/design.md)
* [Modular Implementation Specifications (00 – 06)](./docs/en/impl/00-overview-and-setup.md)

---

## License

See [LICENSE](./LICENSE).
