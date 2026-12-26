# DeepViewer

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](./LICENSE)

[English](./README.md) | **简体中文**

> **源码可用（Source-Available）、本地优先、以自定义 Agent API 与全仓跨文件上下文为核心的 PR 代码理解与检视工作台。**

DeepViewer 把**“帮人读懂代码（私密、本地持久化）”**与**“生成检视意见（人工审阅、筛选后再发）”**彻底解耦：通过本地 Bare Repo + Detached Worktree 托管缓存，让 AI Agent 能够跨文件查调用方、读完整源码、查 `git blame`，而不是只看 Diff 盲猜；所有检视意见默认全部不勾选，支持逐条编辑、右侧抽屉与 AI 深度追问核实，最终由你决定是否汇总并向 GitHub 提交正式 Review。

---

## 核心特性

* **仓库关注与 PR 直达**：关注常用 GitHub 仓库查看 Open PR 列表，或直接粘贴任意 GitHub PR URL / `owner/repo#123` 一步进入。
* **多语言 PR 概览**：支持 **English / 中文** AI 动机与变更总结（各自持久化缓存），并给出 AI 建议的**导读阅读顺序**。
* **解耦的细粒度代码导读**：类 GitHub Files Changed 双栏工作台，左侧代码 Diff（Unified / Split + Shiki 语法高亮），右侧分块讲解（默认非业务文件按文件级、业务代码按语义修改块，提示词完全可配），落盘到 SQLite 永久保留。
* **全仓跨文件 AI 代码检视**：可独立于导读单独触发；内置只读 Worktree 工具箱（`read_file`、`search_code`、`git_show_base`、`git_blame` 等）与 GitHub 行号合法性自动纠偏（防 422 报错）。
* **绝对人工可控（Human-in-the-Loop）**：
  * 所有 AI 意见默认**全部不勾选**，支持严重级别筛选与手动编辑；
  * 支持鼠标点击/Shift 划选代码行手动新建意见；
  * 针对每条意见可呼出右侧 **AI 讨论抽屉**现场查仓辩论，并一键更新意见正文；
  * 右下角支持**总结所有已勾选意见**，以及**有/无总结直接发布**正式 Review（`Comment` / `Approve` / `Request Changes` / `Pending Draft`）。
* **本地优先与隐私安全**：服务仅监听 `127.0.0.1`，Token 与 API Key 本地 AES-256-GCM 加密存储，绝不写入 `.git/config`。

---

## 快速安装（推荐 —— 无需 Node.js / pnpm / 第三方浏览器）

自包含交付包已内置便携版 Node.js 运行时与原生桌面窗口（**macOS 原生 `WKWebView`** / **Windows 原生 `WebView2`**，零 Electron 体积膨胀）。本机仅需 **`git >= 2.30`**（*可选*：`gh` 用于一键复用 GitHub 登录态，`rg` 用于加速跨文件代码搜索）。

前往 **[GitHub Releases](https://github.com/freyfwt/DeepViewer/releases)** 下载对应平台的最新版本压缩包：

### macOS（Apple Silicon / `arm64`）
1. 下载 `deepviewer-v*-macos-arm64.tar.gz` 并解压（任意目录均可）。
2. 打开「终端」，在解压目录内执行：
   ```bash
   sh ./install.sh
   ```
   *（小技巧：在终端任意路径输入 `sh ` 带一个空格，把 `install.sh` 拖进终端窗口按回车即可。）*
3. 在 **应用程序 / 启动台 / Spotlight** 直接点击 **DeepViewer** 打开（原生暗色 `WKWebView` 窗口，扩展坞常驻图标，支持 `Cmd+Tab` 切换与 `Cmd+Q` 优雅停服）。

### Windows（`x64`）
1. 下载 `deepviewer-v*-windows-x64.zip` 并右键「全部解压缩」（任意目录均可）。
2. 双击运行 `install.bat`（默认安装至 `%LOCALAPPDATA%\Programs\DeepViewer`），或通过命令行指定自定义安装路径：
   ```bat
   install.bat --dir "D:\Apps\DeepViewer"
   ```
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 --dir "D:\Apps\DeepViewer"
   ```
3. 双击 **桌面** 或 **开始菜单** 中的 **DeepViewer** 图标打开（原生 `WebView2` 独立窗口，无 cmd 黑框闪现，不依赖 Chrome/Edge）。

> **升级、清理与卸载说明**：
> * **装完即可删除下载包**：安装完成后程序已完整拷贝至 `/Applications/DeepViewer.app`（macOS）或 `%LOCALAPPDATA%\Programs\DeepViewer`（Windows），下载的压缩包和解压目录可直接删除。
> * **升级版本**：下载新版压缩包重新执行 `install.sh` / `install.bat` 即可，脚本会自动优雅停服并覆盖更新，本地数据库、加密 Token 与设置全部保留。
> * **卸载应用**：macOS 运行 `sh ./uninstall.sh`（或直接把 `DeepViewer.app` 拖入废纸篓）；Windows 运行 `uninstall.bat` 或在系统 **设置 → 应用** 中卸载（均默认保留本地数据）。

---

## 从源码安装（Linux / Intel Mac / 开发者）

如果你在 Linux、Intel Mac 平台，或希望从源码构建开发，请先确保本机已安装 **Node.js `>= 20.11`**、**pnpm `>= 9.0`** 和 **git `>= 2.30`**：

```bash
# 1. 克隆仓库并进入目录
git clone https://github.com/freyfwt/DeepViewer.git
cd DeepViewer

# 2. 安装依赖
pnpm install

# 3. 编译并一键安装桌面应用图标
pnpm install-app
```

| 平台 | 安装位置 | 说明 |
| :--- | :--- | :--- |
| **macOS** | `/Applications/DeepViewer.app`（或 `~/Applications/DeepViewer.app`） | 自动用系统 `swiftc` 编译原生 `WKWebView` 窗口（无 `swiftc` 降级 Chrome `--app`） |
| **Windows** | **桌面** 与 **开始菜单** 快捷方式 | 静默启动并打开独立窗口 |
| **Linux** | `~/.local/share/applications/deepviewer.desktop` | 在系统应用启动器中点击 DeepViewer 打开 |

> **源码模式提示**：
> * **退出后台服务**：在应用左侧边栏底部点击「**退出后台服务**」，或在终端运行 `pnpm stop-app`。
> * **更新版本**：在项目目录执行 `git pull && pnpm install && pnpm build` 即可。
> * **卸载桌面图标**：运行 `pnpm uninstall-app`（保留本地数据）；源码安装模式下请勿删除或移动项目目录。
> * **本地构建自包含交付包**：在 macOS arm64 或 Windows x64 下运行 `pnpm bundle:release`，产物将输出至 `release/`。

---

## 命令行启动与开发模式（可选）

如果不想安装桌面图标，也可以直接在终端启动：

```bash
# 编译并启动（默认以 Chrome/Edge --app 独立窗口打开）
pnpm build
pnpm start

# 强制在普通浏览器标签页打开 / 仅启动服务不弹窗口
pnpm start -- --browser
pnpm start -- --no-open --port 3456

# 开发热更新模式（前端 http://localhost:5173 + 后端 http://127.0.0.1:3456）
pnpm dev
```

---

## 首次使用配置（约 1 分钟）

打开 DeepViewer 后，点击左侧边栏底部 **「设置」** 完成以下 3 项配置即可开始检视 PR：

1. **GitHub 认证**：填入 Fine-grained PAT，或直接点击「一键复用本机 `gh` CLI」。
2. **托管缓存目录**：指定本地 Git 缓存目录（如 `~/DeepViewerCache`），点击「保存并校验」。
3. **AI 模型与 Agent**：添加一个 OpenAI 兼容或 Anthropic 模型 Provider，测试连通性后，在上方分别指定「默认导读与摘要模型」和「默认检视与讨论模型」。

---

## 故障排查与数据位置

* **本地数据库与日志目录**：
  * macOS: `~/Library/Application Support/DeepViewer`
  * Windows: `%APPDATA%\DeepViewer`
  * Linux: `~/.config/deepviewer`
* 若点击桌面图标无法打开，可查看上述目录下的 `launcher.log` 与 `server.log`，或确认已在项目目录成功执行 `pnpm build`。

---

## 设计与实现文档

* [产品需求与技术架构设计文档](./docs/zh/design.md)
* [分模块实现规范索引（00 ~ 06）](./docs/zh/impl/00-overview-and-setup.md)

---

## 许可协议

本项目采用 **MIT + No Capture License（`MITNC-1.1`）**（`LicenseRef-MITNC-1.1`，Source-Available 协议），详见 [LICENSE](./LICENSE)。
