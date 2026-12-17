using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace DeepViewerNative
{
    internal sealed class LauncherConfig
    {
        public string NodePath;
        public string CliEntry;
        public string WebDistDir;
    }

    internal sealed class RuntimeInfo
    {
        public int Pid;
        public int Port;
        public string Url;
        public string StartedAt;
    }

    internal static class NativeMethods
    {
        internal const int SW_RESTORE = 9;
        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;

        [DllImport("user32.dll", SetLastError = true)]
        internal static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);

        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        internal static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll")]
        internal static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("dwmapi.dll")]
        internal static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        internal static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    SetProcessDPIAware();
                }
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }
        }

        internal static void EnableDarkTitleBar(IntPtr hwnd)
        {
            try
            {
                int useDark = 1;
                if (DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref useDark, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, ref useDark, sizeof(int));
                }
            }
            catch { }
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly WebView2 webView;
        private readonly HttpClient httpClient;
        private readonly object logLock = new object();
        private Process serverProcess;
        private string activeServerUrl;
        private bool isClosing;

        public MainForm()
        {
            Text = "DeepViewer";
            Width = 1440;
            Height = 920;
            MinimumSize = new Size(960, 600);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(13, 16, 23);

            try
            {
                Icon exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (exeIcon != null) Icon = exeIcon;
            }
            catch { }

            httpClient = new HttpClient();
            httpClient.Timeout = TimeSpan.FromMilliseconds(1500);

            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            webView.DefaultBackgroundColor = Color.FromArgb(13, 16, 23);
            Controls.Add(webView);

            HandleCreated += OnHandleCreated;
            Load += OnFormLoad;
            FormClosing += OnFormClosing;
        }

        private void OnHandleCreated(object sender, EventArgs e)
        {
            NativeMethods.EnableDarkTitleBar(Handle);
        }

        private static string GetAppDataDir()
        {
            string overrideDir = Environment.GetEnvironmentVariable("DEEPVIEWER_DATA_DIR");
            if (!string.IsNullOrWhiteSpace(overrideDir))
            {
                return Path.GetFullPath(overrideDir.Trim());
            }
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            string dir = Path.Combine(appData, "DeepViewer");
            Directory.CreateDirectory(dir);
            return dir;
        }

        private static string GetWebViewUserDataDir()
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string dir = Path.Combine(localAppData, "DeepViewer", "WebView2");
            Directory.CreateDirectory(dir);
            return dir;
        }

        private static LauncherConfig LoadConfig()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            // Priority 1: Self-contained bundle layout next to DeepViewer.exe
            string bundledNode = Path.Combine(baseDir, "runtime", "node.exe");
            string bundledCli = Path.Combine(baseDir, "app", "dist", "index.js");
            string bundledWeb = Path.Combine(baseDir, "app", "web-dist");
            if (File.Exists(bundledNode) && File.Exists(bundledCli))
            {
                return new LauncherConfig
                {
                    NodePath = bundledNode,
                    CliEntry = bundledCli,
                    WebDistDir = Directory.Exists(bundledWeb) ? bundledWeb : null
                };
            }

            // Priority 2: Dev / source-installed config.json next to DeepViewer.exe
            string cfgPath = Path.Combine(baseDir, "config.json");
            if (!File.Exists(cfgPath)) return null;
            try
            {
                string raw = File.ReadAllText(cfgPath);
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> dict = js.Deserialize<Dictionary<string, object>>(raw);
                if (dict == null) return null;
                string nodePath = dict.ContainsKey("nodePath") ? Convert.ToString(dict["nodePath"]) : null;
                string cliEntry = dict.ContainsKey("cliEntry") ? Convert.ToString(dict["cliEntry"]) : null;
                string webDistDir = dict.ContainsKey("webDistDir") ? Convert.ToString(dict["webDistDir"]) : null;
                if (string.IsNullOrWhiteSpace(nodePath) || string.IsNullOrWhiteSpace(cliEntry)) return null;
                return new LauncherConfig
                {
                    NodePath = nodePath,
                    CliEntry = cliEntry,
                    WebDistDir = string.IsNullOrWhiteSpace(webDistDir) ? null : webDistDir
                };
            }
            catch
            {
                return null;
            }
        }

        private RuntimeInfo ReadExistingRuntime()
        {
            string runtimeFile = Path.Combine(GetAppDataDir(), "server.json");
            if (!File.Exists(runtimeFile)) return null;
            try
            {
                string raw = File.ReadAllText(runtimeFile);
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> dict = js.Deserialize<Dictionary<string, object>>(raw);
                if (dict == null || !dict.ContainsKey("url") || !dict.ContainsKey("pid")) return null;
                RuntimeInfo info = new RuntimeInfo
                {
                    Pid = Convert.ToInt32(dict["pid"]),
                    Port = dict.ContainsKey("port") ? Convert.ToInt32(dict["port"]) : 3456,
                    Url = Convert.ToString(dict["url"]),
                    StartedAt = dict.ContainsKey("startedAt") ? Convert.ToString(dict["startedAt"]) : null
                };
                if (string.IsNullOrWhiteSpace(info.Url)) return null;
                return ProbeHealthSync(info.Url) ? info : null;
            }
            catch
            {
                return null;
            }
        }

        private bool ProbeHealthSync(string baseUrl)
        {
            try
            {
                HttpResponseMessage resp = httpClient.GetAsync(baseUrl.TrimEnd('/') + "/api/health").GetAwaiter().GetResult();
                if (!resp.IsSuccessStatusCode) return false;
                string body = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                return body != null && body.Contains("\"ok\":true");
            }
            catch
            {
                return false;
            }
        }

        private static bool IsServerStale(RuntimeInfo info, LauncherConfig cfg)
        {
            if (string.IsNullOrWhiteSpace(info.StartedAt)) return true;
            DateTimeOffset started;
            if (!DateTimeOffset.TryParse(info.StartedAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out started))
            {
                return true;
            }

            List<string> checkPaths = new List<string>();
            checkPaths.Add(cfg.CliEntry);
            checkPaths.Add(Application.ExecutablePath);
            try
            {
                string cliDir = Path.GetDirectoryName(cfg.CliEntry);
                if (!string.IsNullOrEmpty(cliDir))
                {
                    checkPaths.Add(Path.GetFullPath(Path.Combine(cliDir, "..", "node_modules", "@deepviewer", "server", "dist", "app.js")));
                    checkPaths.Add(Path.GetFullPath(Path.Combine(cliDir, "..", "..", "server", "dist", "app.js")));
                }
            }
            catch { }

            foreach (string p in checkPaths)
            {
                try
                {
                    if (File.Exists(p))
                    {
                        DateTimeOffset mtime = new DateTimeOffset(File.GetLastWriteTimeUtc(p), TimeSpan.Zero);
                        if (mtime > started) return true;
                    }
                }
                catch { }
            }
            return false;
        }

        private void ShutdownExistingServer(RuntimeInfo info)
        {
            try
            {
                httpClient.PostAsync(info.Url.TrimEnd('/') + "/api/shutdown", null).GetAwaiter().GetResult();
            }
            catch { }

            DateTime deadline = DateTime.UtcNow.AddSeconds(2.0);
            while (DateTime.UtcNow < deadline)
            {
                if (!ProbeHealthSync(info.Url)) return;
                Thread.Sleep(120);
            }

            try
            {
                Process existing = Process.GetProcessById(info.Pid);
                if (!existing.HasExited) existing.Kill();
            }
            catch { }
        }

        private void AppendServerLog(string line)
        {
            if (line == null) return;
            try
            {
                string logPath = Path.Combine(GetAppDataDir(), "server.log");
                lock (logLock)
                {
                    File.AppendAllText(logPath, line + Environment.NewLine);
                }
            }
            catch { }
        }

        private string EnsureBackendRunning(LauncherConfig cfg)
        {
            RuntimeInfo existing = ReadExistingRuntime();
            if (existing != null)
            {
                if (IsServerStale(existing, cfg))
                {
                    ShutdownExistingServer(existing);
                }
                else
                {
                    return existing.Url;
                }
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = cfg.NodePath;
            psi.Arguments = string.Format("\"{0}\" --no-open --port 3456", cfg.CliEntry);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;

            string nodeDir = Path.GetDirectoryName(cfg.NodePath);
            string currentPath = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            if (!string.IsNullOrEmpty(nodeDir))
            {
                psi.EnvironmentVariables["PATH"] = nodeDir + ";" + currentPath;
            }
            if (!string.IsNullOrEmpty(cfg.WebDistDir))
            {
                psi.EnvironmentVariables["DEEPVIEWER_WEB_DIST"] = cfg.WebDistDir;
            }

            Process proc = new Process();
            proc.StartInfo = psi;
            proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { AppendServerLog(e.Data); };
            proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { AppendServerLog(e.Data); };
            proc.Start();
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            serverProcess = proc;

            DateTime deadline = DateTime.UtcNow.AddSeconds(15.0);
            while (DateTime.UtcNow < deadline)
            {
                if (proc.HasExited)
                {
                    throw new InvalidOperationException(
                        "Local server exited unexpectedly. Check logs: " + Path.Combine(GetAppDataDir(), "server.log"));
                }
                RuntimeInfo ready = ReadExistingRuntime();
                if (ready != null) return ready.Url;
                Thread.Sleep(150);
            }

            throw new TimeoutException(
                "Timed out waiting for local server to become ready. Check logs: " + Path.Combine(GetAppDataDir(), "server.log"));
        }

        private static bool IsLocalUrl(string url)
        {
            Uri uri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out uri)) return true;
            if (uri.Scheme == "about" || uri.Scheme == "data" || uri.Scheme == "blob") return true;
            return string.Equals(uri.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
                || string.Equals(uri.Host, "localhost", StringComparison.OrdinalIgnoreCase);
        }

        private static void OpenExternalUrl(string url)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(url);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch { }
        }

        private async void OnFormLoad(object sender, EventArgs e)
        {
            LauncherConfig cfg = LoadConfig();
            if (cfg == null)
            {
                MessageBox.Show(
                    "Missing bundled runtime or config.json. Please reinstall DeepViewer.",
                    "DeepViewer Failed to Start",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                Close();
                return;
            }

            Task<string> serverTask = Task.Run(delegate { return EnsureBackendRunning(cfg); });

            bool webViewReady = false;
            try
            {
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, GetWebViewUserDataDir());
                await webView.EnsureCoreWebView2Async(env);
                webViewReady = true;

                webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                webView.CoreWebView2.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs args)
                {
                    args.Handled = true;
                    if (!string.IsNullOrEmpty(args.Uri)) OpenExternalUrl(args.Uri);
                };
                webView.CoreWebView2.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs args)
                {
                    if (!string.IsNullOrEmpty(args.Uri) && !IsLocalUrl(args.Uri))
                    {
                        args.Cancel = true;
                        OpenExternalUrl(args.Uri);
                    }
                };
                webView.CoreWebView2.WindowCloseRequested += delegate(object s, object args)
                {
                    BeginInvoke(new Action(Close));
                };

                string loadingHtml =
                    "<!doctype html><html><body style=\"margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1017;color:#94a3b8;font-family:'Segoe UI',sans-serif;font-size:14px;\">" +
                    "<div style=\"text-align:center\"><div style=\"font-size:16px;font-weight:600;color:#e2e8f0;margin-bottom:8px;\">DeepViewer</div><div>Starting local server&#8230;</div></div>" +
                    "</body></html>";
                webView.NavigateToString(loadingHtml);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                webViewReady = false;
            }
            catch (Exception ex)
            {
                AppendServerLog("[WebView2] Init failed: " + ex.Message);
                webViewReady = false;
            }

            try
            {
                activeServerUrl = await serverTask;
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "DeepViewer Failed to Start", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
                return;
            }

            if (isClosing) return;

            if (webViewReady && webView.CoreWebView2 != null)
            {
                webView.CoreWebView2.Navigate(activeServerUrl);
            }
            else
            {
                DialogResult choice = MessageBox.Show(
                    "Microsoft Edge WebView2 Runtime was not detected on this machine.\n\n" +
                    "Click Yes to open DeepViewer in your default browser right now, or No to open the official WebView2 download page.",
                    "DeepViewer",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Information);
                if (choice == DialogResult.Yes)
                {
                    OpenExternalUrl(activeServerUrl);
                }
                else
                {
                    OpenExternalUrl("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
                }
                // Keep server alive if user chose browser fallback
                if (choice == DialogResult.Yes) serverProcess = null;
                Close();
            }
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            isClosing = true;
            if (serverProcess != null)
            {
                try
                {
                    if (!serverProcess.HasExited && !string.IsNullOrEmpty(activeServerUrl))
                    {
                        httpClient.PostAsync(activeServerUrl.TrimEnd('/') + "/api/shutdown", null).Wait(1500);
                        serverProcess.WaitForExit(2000);
                    }
                    if (!serverProcess.HasExited)
                    {
                        serverProcess.Kill();
                    }
                }
                catch { }
            }
            try { httpClient.Dispose(); } catch { }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            bool createdNew;
            using (Mutex mutex = new Mutex(true, "Local\\DeepViewerNativeWindowMutex", out createdNew))
            {
                if (!createdNew)
                {
                    IntPtr existingHwnd = NativeMethods.FindWindow(null, "DeepViewer");
                    if (existingHwnd != IntPtr.Zero)
                    {
                        if (NativeMethods.IsIconic(existingHwnd))
                        {
                            NativeMethods.ShowWindow(existingHwnd, NativeMethods.SW_RESTORE);
                        }
                        NativeMethods.SetForegroundWindow(existingHwnd);
                    }
                    return;
                }

                NativeMethods.EnableDpiAwareness();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }
    }
}
