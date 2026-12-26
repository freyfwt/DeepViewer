# DeepViewer

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

> **A source-available, local-first PR code comprehension and review workbench centered on custom Agent APIs and repository-wide cross-file context.**

DeepViewer completely decouples **"helping you understand the code (private, persisted locally)"** from **"producing review comments (human-reviewed and curated before publishing)"**. Powered by a local Bare Repo + Detached Worktree managed cache, the AI Agent can look up callers across files, read full source files, and inspect `git blame` instead of guessing blindly from diffs alone. All review comments are unchecked by default, support per-comment editing and in-depth AI follow-up in a side drawer, and let you decide whether to summarize and publish an official Review to GitHub.

---

## Core Features

* **Repository Watchlist & Direct PR Access**: Watch your frequently used GitHub repositories to browse Open PR lists, or paste any GitHub PR URL / `owner/repo#123` to jump straight in.
* **Multi-Language PR Overview**: Generate AI motivation and change summaries in **English / Chinese** (each persisted and cached independently), complete with an AI-recommended **Guided Reading Order**.
* **Decoupled Fine-Grained Code Walkthrough**: A GitHub Files Changed-style split workbench with a code Diff on the left (Unified / Split + Shiki syntax highlighting) and block-by-block walkthroughs on the right (file-level for non-business files and Semantic Change Blocks for business code by default, with fully customizable prompts), permanently saved in SQLite.
* **Repository-Wide Cross-File AI Code Review**: Triggerable independently of the walkthrough; includes a built-in read-only Worktree toolbox (`read_file`, `search_code`, `git_show_base`, `git_blame`, etc.) and automatic GitHub line-number validation & correction (preventing HTTP 422 errors).
* **Full Human-in-the-Loop Control**:
  * All AI review comments are **unchecked by default**, with severity filtering and manual editing;
  * Click or Shift-select diff lines to manually create comments;
  * Open the right-side **AI Discussion Drawer** on any comment to debate and verify against the codebase on the fly, and update the comment body with one click;
  * In the bottom-right panel, **summarize all selected comments** and publish an official GitHub Review with or without a summary (`Comment` / `Approve` / `Request Changes` / `Pending Draft`).
* **Local-First & Privacy-Safe**: The server binds strictly to `127.0.0.1`, and tokens / API keys are stored locally with AES-256-GCM encryption—never written to `.git/config`.

---

## Quick Install (Recommended — No Node.js / pnpm / Browser Required)

Self-contained desktop bundles ship with a portable Node.js runtime and a native desktop window (**macOS `WKWebView`** / **Windows `WebView2`**). Only **`git >= 2.30`** is required on your machine *(optional: `gh` CLI for one-click GitHub login reuse, `rg` for faster code search)*.

Download the latest archive from **[GitHub Releases](https://github.com/freyfwt/DeepViewer/releases)**:

### macOS (Apple Silicon / `arm64`)
1. Download `deepviewer-v*-macos-arm64.tar.gz` and extract it (to any folder).
2. Open **Terminal** and run `install.sh` inside the extracted folder:
   ```bash
   sh ./install.sh
   ```
   *(Tip: you can type `sh ` with a trailing space in Terminal, drag `install.sh` into the window, and press Enter.)*
3. Launch **DeepViewer** from **Applications**, **Launchpad**, or **Spotlight** (native dark `WKWebView` window, Dock icon, `Cmd+Tab`, graceful `Cmd+Q` shutdown).

### Windows (`x64`)
1. Download `deepviewer-v*-windows-x64.zip` and extract all files (to any folder).
2. Double-click `install.bat` (installs to `%LOCALAPPDATA%\Programs\DeepViewer`), or specify a custom directory from Command Prompt / PowerShell:
   ```bat
   install.bat --dir "D:\Apps\DeepViewer"
   ```
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 --dir "D:\Apps\DeepViewer"
   ```
3. Double-click **DeepViewer** on your **Desktop** or **Start Menu** (native `WebView2` window, no flashing console window, no Chrome/Edge required).

> **Upgrade, Cleanup & Uninstall**:
> * **Safe to delete download**: Once installed (`/Applications/DeepViewer.app` on macOS, `%LOCALAPPDATA%\Programs\DeepViewer` on Windows), you can delete the downloaded archive and extracted folder.
> * **Upgrade**: Download the new archive and re-run `install.sh` / `install.bat` — it gracefully stops any running instance and preserves all local databases, tokens, and settings.
> * **Uninstall**: Run `sh ./uninstall.sh` (or drag `DeepViewer.app` to Trash) on macOS; run `uninstall.bat` or remove **DeepViewer** from Windows **Settings → Apps** on Windows.

---

## Install from Source (Linux / Intel Mac / Development)

If you are on Linux, Intel Mac, or want to build from source, make sure you have **Node.js `>= 20.11`**, **pnpm `>= 9.0`**, and **git `>= 2.30`** installed:

```bash
# 1. Clone the repository and enter the directory
git clone https://github.com/freyfwt/DeepViewer.git
cd DeepViewer

# 2. Install dependencies
pnpm install

# 3. Build and install the desktop app icon
pnpm install-app
```

| Platform | Install Location | Notes |
| :--- | :--- | :--- |
| **macOS** | `/Applications/DeepViewer.app` (or `~/Applications/DeepViewer.app`) | Compiles native `WKWebView` shell via `swiftc` (falls back to Chrome `--app`) |
| **Windows** | **Desktop** & **Start Menu** shortcuts | Opens in standalone window silently |
| **Linux** | `~/.local/share/applications/deepviewer.desktop` | Launches from your desktop app menu |

> **Source Mode Tips**:
> * **Stop background server**: click **"Stop Background Service"** at the bottom of the left sidebar, or run `pnpm stop-app`.
> * **Update**: run `git pull && pnpm install && pnpm build` inside the project directory.
> * **Uninstall icon**: run `pnpm uninstall-app` (preserves local data). Keep the project directory in place while using the source-installed icon.
> * **Build local self-contained bundle**: run `pnpm bundle:release` on macOS arm64 or Windows x64 to output an archive under `release/`.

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

Licensed under the **MIT + No Capture License (`MITNC-1.1`)** (`LicenseRef-MITNC-1.1`, source-available). See [LICENSE](./LICENSE) for details.
