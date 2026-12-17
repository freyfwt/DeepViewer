import Cocoa
import WebKit

struct LauncherConfig: Decodable {
    let nodePath: String
    let cliEntry: String
    let webDistDir: String?
}

struct RuntimeInfo: Decodable {
    let pid: Int32
    let port: Int
    let url: String
    let startedAt: String?
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var serverProcess: Process?
    private var serverURL: URL?

    private var appSupportDir: URL {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("DeepViewer", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupWindow()
        NSApp.activate(ignoringOtherApps: true)
        startBackendAndLoad()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            window.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(2.0)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
    }

    private func setupWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1440, height: 920)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "DeepViewer"
        window.center()
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(red: 0.051, green: 0.063, blue: 0.090, alpha: 1.0)
        window.setFrameAutosaveName("DeepViewerMainWindow")

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: window.contentView!.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) {
            webView.isInspectable = true
        }

        let loadingHTML = """
        <!doctype html><html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1017;color:#94a3b8;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:14px;">
        <div style="text-align:center"><div style="font-size:16px;font-weight:600;color:#e2e8f0;margin-bottom:8px;">DeepViewer</div><div>Starting local server…</div></div>
        </body></html>
        """
        webView.loadHTMLString(loadingHTML, baseURL: nil)

        window.contentView = webView
        window.makeKeyAndOrderFront(nil)
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App menu
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "DeepViewer")
        appMenu.addItem(withTitle: "About DeepViewer", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Hide DeepViewer", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit DeepViewer", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // Edit menu (ensures Cmd+C / Cmd+V / Cmd+A / Cmd+Z work properly in WKWebView)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // View menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Reload", action: #selector(reloadPage), keyEquivalent: "r")
        viewMenu.addItem(NSMenuItem.separator())
        viewMenu.addItem(withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // Window menu
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "Window")
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = winMenu
    }

    @objc private func reloadPage() {
        webView.reload()
    }

    private func loadConfig() -> LauncherConfig? {
        // Priority 1: Self-contained bundle layout inside Contents/Resources/
        if let resURL = Bundle.main.resourceURL {
            let bundledNode = resURL.appendingPathComponent("runtime/bin/node").path
            let bundledCli = resURL.appendingPathComponent("app/dist/index.js").path
            let bundledWeb = resURL.appendingPathComponent("app/web-dist").path
            let fm = FileManager.default
            if fm.isExecutableFile(atPath: bundledNode) && fm.fileExists(atPath: bundledCli) {
                let webDir = fm.fileExists(atPath: bundledWeb) ? bundledWeb : nil
                return LauncherConfig(nodePath: bundledNode, cliEntry: bundledCli, webDistDir: webDir)
            }
        }
        // Priority 2: Dev / source-installed config.json
        guard let url = Bundle.main.url(forResource: "config", withExtension: "json"),
              let data = try? Data(contentsOf: url) else {
            return nil
        }
        return try? JSONDecoder().decode(LauncherConfig.self, from: data)
    }

    private func probeHealth(urlStr: String) -> Bool {
        guard let url = URL(string: "\(urlStr)/api/health") else { return false }
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200,
               let data = data,
               let text = String(data: data, encoding: .utf8),
               text.contains("\"ok\":true") {
                ok = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 1.2)
        return ok
    }

    private func isServerStale(info: RuntimeInfo, cfg: LauncherConfig) -> Bool {
        guard let startedStr = info.startedAt else { return true }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let startedDate = iso.date(from: startedStr) ?? ISO8601DateFormatter().date(from: startedStr)
        guard let started = startedDate else { return true }

        let cliURL = URL(fileURLWithPath: cfg.cliEntry)
        let devServerAppURL = cliURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("server/dist/app.js")
        let bundledServerAppURL = cliURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("node_modules/@deepviewer/server/dist/app.js")
        var checkURLs = [cliURL, devServerAppURL, bundledServerAppURL]
        if let exeURL = Bundle.main.executableURL {
            checkURLs.append(exeURL)
        }
        for fileURL in checkURLs {
            if let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
               let mtime = attrs[.modificationDate] as? Date,
               mtime > started {
                return true
            }
        }
        return false
    }

    private func shutdownExistingServer(info: RuntimeInfo) {
        if let url = URL(string: "\(info.url)/api/shutdown") {
            let sem = DispatchSemaphore(value: 0)
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 1.5
            URLSession.shared.dataTask(with: req) { _, _, _ in sem.signal() }.resume()
            _ = sem.wait(timeout: .now() + 1.8)
        }
        let deadline = Date().addingTimeInterval(2.0)
        while Date() < deadline {
            if !probeHealth(urlStr: info.url) { return }
            Thread.sleep(forTimeInterval: 0.1)
        }
        kill(info.pid, SIGTERM)
        Thread.sleep(forTimeInterval: 0.2)
    }

    private func readExistingRuntime() -> RuntimeInfo? {
        let runtimeFile = appSupportDir.appendingPathComponent("server.json")
        guard let data = try? Data(contentsOf: runtimeFile),
              let info = try? JSONDecoder().decode(RuntimeInfo.self, from: data),
              probeHealth(urlStr: info.url) else {
            return nil
        }
        return info
    }

    private func readExistingHealthyURL() -> URL? {
        guard let info = readExistingRuntime() else { return nil }
        return URL(string: info.url)
    }

    private func startBackendAndLoad() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }

            guard let cfg = self.loadConfig() else {
                self.showFatalError("Missing bundled runtime or Contents/Resources/config.json. Please reinstall DeepViewer.")
                return
            }

            if let existing = self.readExistingRuntime() {
                if self.isServerStale(info: existing, cfg: cfg) {
                    self.shutdownExistingServer(info: existing)
                } else if let url = URL(string: existing.url) {
                    DispatchQueue.main.async {
                        self.serverURL = url
                        self.webView.load(URLRequest(url: url))
                    }
                    return
                }
            }

            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: cfg.nodePath)
            proc.arguments = [cfg.cliEntry, "--no-open", "--port", "3456"]

            var env = ProcessInfo.processInfo.environment
            let nodeDir = URL(fileURLWithPath: cfg.nodePath).deletingLastPathComponent().path
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            let currentPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
            env["PATH"] = "\(nodeDir):/opt/homebrew/bin:/usr/local/bin:\(home)/.local/bin:\(currentPath)"
            if let webDistDir = cfg.webDistDir {
                env["DEEPVIEWER_WEB_DIST"] = webDistDir
            }
            proc.environment = env

            let logURL = self.appSupportDir.appendingPathComponent("server.log")
            if !FileManager.default.fileExists(atPath: logURL.path) {
                FileManager.default.createFile(atPath: logURL.path, contents: nil)
            }
            if let fh = try? FileHandle(forWritingTo: logURL) {
                fh.seekToEndOfFile()
                proc.standardOutput = fh
                proc.standardError = fh
            }

            do {
                try proc.run()
                self.serverProcess = proc
            } catch {
                self.showFatalError("Failed to start local server: \(error.localizedDescription)")
                return
            }

            let deadline = Date().addingTimeInterval(12.0)
            while Date() < deadline {
                if !proc.isRunning {
                    self.showFatalError("Local server exited unexpectedly. Please check logs: ~/Library/Application Support/DeepViewer/server.log")
                    return
                }
                if let ready = self.readExistingHealthyURL() {
                    DispatchQueue.main.async {
                        self.serverURL = ready
                        self.webView.load(URLRequest(url: ready))
                    }
                    return
                }
                Thread.sleep(forTimeInterval: 0.15)
            }

            self.showFatalError("Timed out waiting for local server to become ready. Please check logs: ~/Library/Application Support/DeepViewer/server.log")
        }
    }

    private func showFatalError(_ message: String) {
        DispatchQueue.main.async {
            let alert = NSAlert()
            alert.alertStyle = .critical
            alert.messageText = "DeepViewer Failed to Start"
            alert.informativeText = message
            alert.addButton(withTitle: "Quit")
            alert.runModal()
            NSApp.terminate(nil)
        }
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url,
           let host = url.host,
           host != "127.0.0.1" && host != "localhost" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "DeepViewer"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "DeepViewer"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webViewDidClose(_ webView: WKWebView) {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
