using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace CfTunnelStudio.TrayHost
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                SetProcessDPIAware();
            }
            catch
            {
                // Ignore DPI awareness failures on older Windows versions.
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            CliOptions options;
            try
            {
                options = CliOptions.Parse(args);
            }
            catch (Exception ex)
            {
                MessageBox.Show("命令行参数无效：" + ex.Message, "CF Tunnel Studio",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }

            string dataDir = TrayPaths.NormalizeFullPath(options.DataDir);
            TrayPaths.EnsureDataDirectories(dataDir);

            if (options.Stop || options.StopTunnels)
            {
                return TrayHostContext.RunStopCommand(dataDir, options.StopTunnels) ? 0 : 1;
            }

            string mutexName = BuildMutexName(dataDir);
            Mutex mutex = null;
            bool ownsMutex = false;
            try
            {
                bool createdNew;
                mutex = new Mutex(true, mutexName, out createdNew);
                ownsMutex = createdNew;

                if (!createdNew)
                {
                    // Another tray instance for the same dataDir is already running.
                    if (!options.Background && !options.NoOpen)
                    {
                        RuntimeInfo existing = TrayPaths.ReadRuntime(dataDir);
                        if (existing != null)
                        {
                            TrayHostContext.TryOpenBrowserUrl(TrayHostContext.BuildConsoleUrl(existing));
                        }
                    }
                    return 0;
                }

                TrayHostContext context = new TrayHostContext(dataDir, options.Background || options.NoOpen);
                try
                {
                    Application.Run(context);
                }
                finally
                {
                    context.Cleanup();
                    context.Dispose();
                }
                Environment.Exit(0);
                return 0;
            }
            catch (Exception ex)
            {
                MessageBox.Show("CF Tunnel Studio 启动失败：\r\n" + ex.Message,
                    "CF Tunnel Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            finally
            {
                if (mutex != null)
                {
                    if (ownsMutex)
                    {
                        try { mutex.ReleaseMutex(); }
                        catch { }
                    }
                    mutex.Dispose();
                }
            }
        }

        private static string BuildMutexName(string dataDir)
        {
            return "Local\\CfTunnelStudio-" + TrayPaths.ComputeDataDirHash(dataDir);
        }
    }

    internal sealed class CliOptions
    {
        public bool Background;
        public bool NoOpen;
        public bool Stop;
        public bool StopTunnels;
        public string DataDir;

        public static CliOptions Parse(string[] args)
        {
            CliOptions opt = new CliOptions();
            opt.DataDir = null;
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i];
                    if (string.Equals(a, "--background", StringComparison.OrdinalIgnoreCase))
                    {
                        opt.Background = true;
                    }
                    else if (string.Equals(a, "--no-open", StringComparison.OrdinalIgnoreCase))
                    {
                        opt.NoOpen = true;
                    }
                    else if (string.Equals(a, "--stop", StringComparison.OrdinalIgnoreCase))
                    {
                        opt.Stop = true;
                    }
                    else if (string.Equals(a, "--stop-tunnels", StringComparison.OrdinalIgnoreCase))
                    {
                        opt.Stop = true;
                        opt.StopTunnels = true;
                    }
                    else if (string.Equals(a, "--data-dir", StringComparison.OrdinalIgnoreCase))
                    {
                        if (i + 1 >= args.Length)
                        {
                            throw new ArgumentException("--data-dir 需要一个路径参数");
                        }
                        opt.DataDir = args[++i].Trim('"');
                    }
                    else if (a != null && a.StartsWith("--data-dir=", StringComparison.OrdinalIgnoreCase))
                    {
                        opt.DataDir = a.Substring("--data-dir=".Length).Trim('"');
                    }
                }
            }

            if (string.IsNullOrWhiteSpace(opt.DataDir))
            {
                string env = Environment.GetEnvironmentVariable("CFTUNNEL_DATA_DIR");
                if (!string.IsNullOrWhiteSpace(env))
                {
                    opt.DataDir = env.Trim('"');
                }
            }
            if (string.IsNullOrWhiteSpace(opt.DataDir))
            {
                string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                opt.DataDir = Path.Combine(profile, ".cf-tunnel-studio");
            }
            opt.DataDir = TrayPaths.NormalizeFullPath(opt.DataDir);
            return opt;
        }
    }

    internal sealed class RuntimeInfo
    {
        public int Port;
        public string Url;
        public string Key;
        public int Pid;
        public string StartedAt;
        public DateTime FileWriteTimeUtc;
    }

    internal static class TrayPaths
    {
        public static string ComputeDataDirHash(string dataDir)
        {
            string normalized = Path.GetFullPath(dataDir).ToLowerInvariant();
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(normalized));
                StringBuilder sb = new StringBuilder(48);
                for (int i = 0; i < hash.Length; i++)
                {
                    sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                }
                return sb.ToString().Substring(0, 24);
            }
        }

        public static string GetExitEventName(string dataDir)
        {
            return "Local\\CfTunnelStudioExit-" + ComputeDataDirHash(dataDir);
        }

        public static string NormalizeFullPath(string path)
        {
            return Path.GetFullPath(Environment.ExpandEnvironmentVariables(path.Trim('"').Trim()));
        }

        public static string ExeDirectory
        {
            get { return Path.GetDirectoryName(Application.ExecutablePath); }
        }

        public static string BaseDirectory
        {
            get { return AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\'); }
        }

        public static string GetNodeExe(string exeDir)
        {
            string bundled = Path.Combine(exeDir, "runtime", "node.exe");
            if (File.Exists(bundled))
            {
                return bundled;
            }
            return "node.exe";
        }

        public static string GetServerScript(string exeDir)
        {
            return Path.GetFullPath(Path.Combine(exeDir, "app", "src", "server", "standalone-server.js"));
        }

        public static string GetRuntimeFile(string dataDir)
        {
            return Path.Combine(dataDir, "runtime.json");
        }

        public static string GetLogDir(string dataDir)
        {
            return Path.Combine(dataDir, "logs");
        }

        public static string GetLogFile(string dataDir)
        {
            return Path.Combine(GetLogDir(dataDir), "tray-node.log");
        }

        public static string GetOldLogFile(string dataDir)
        {
            return Path.Combine(GetLogDir(dataDir), "tray-node.old.log");
        }

        public static string GetStartupVbsPath()
        {
            string startup = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            return Path.Combine(startup, "CfTunnelStudio.vbs");
        }

        public static void EnsureDataDirectories(string dataDir)
        {
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(GetLogDir(dataDir));
        }

        public static string QuoteArg(string arg)
        {
            if (arg == null)
            {
                return "\"\"";
            }
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    // Double backslashes preceding a quote, then escape the quote itself.
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                // Trailing backslashes must be doubled so they do not escape the closing quote.
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        public static RuntimeInfo ReadRuntime(string dataDir)
        {
            string path = GetRuntimeFile(dataDir);
            string raw;
            DateTime writeTimeUtc;
            try
            {
                using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (MemoryStream ms = new MemoryStream())
                {
                    byte[] buf = new byte[4096];
                    int n;
                    while ((n = fs.Read(buf, 0, buf.Length)) > 0)
                    {
                        ms.Write(buf, 0, n);
                    }
                    raw = Encoding.UTF8.GetString(ms.ToArray());
                }
                writeTimeUtc = File.GetLastWriteTimeUtc(path);
            }
            catch
            {
                return null;
            }

            if (string.IsNullOrWhiteSpace(raw))
            {
                return null;
            }

            try
            {
                JavaScriptSerializer ser = new JavaScriptSerializer();
                Dictionary<string, object> dict = ser.Deserialize<Dictionary<string, object>>(raw);
                if (dict == null)
                {
                    return null;
                }
                RuntimeInfo rt = new RuntimeInfo();
                rt.Port = ReadInt(dict, "port");
                rt.Pid = ReadInt(dict, "pid");
                rt.Url = ReadString(dict, "url");
                rt.Key = ReadString(dict, "key");
                rt.StartedAt = ReadString(dict, "startedAt");
                rt.FileWriteTimeUtc = writeTimeUtc;

                if (string.IsNullOrWhiteSpace(rt.Url) && rt.Port > 0 && rt.Port <= 65535)
                {
                    rt.Url = "http://127.0.0.1:" + rt.Port.ToString(CultureInfo.InvariantCulture);
                }
                return rt;
            }
            catch
            {
                return null;
            }
        }

        public static string ReadRawRuntime(string dataDir)
        {
            try
            {
                string path = GetRuntimeFile(dataDir);
                if (!File.Exists(path))
                {
                    return string.Empty;
                }
                using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (StreamReader sr = new StreamReader(fs, Encoding.UTF8))
                {
                    return sr.ReadToEnd();
                }
            }
            catch
            {
                return string.Empty;
            }
        }

        public static bool IsRuntimeValid(RuntimeInfo rt)
        {
            return rt != null
                && rt.Port > 0
                && rt.Port <= 65535
                && !string.IsNullOrWhiteSpace(rt.Url)
                && !string.IsNullOrWhiteSpace(rt.Key);
        }

        private static string ReadString(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict.TryGetValue(key, out v) && v != null)
            {
                return Convert.ToString(v, CultureInfo.InvariantCulture);
            }
            return string.Empty;
        }

        private static int ReadInt(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict.TryGetValue(key, out v) && v != null)
            {
                try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); }
                catch { return 0; }
            }
            return 0;
        }

        public static string BuildConsoleUrl(RuntimeInfo rt)
        {
            if (rt == null)
            {
                return string.Empty;
            }
            string baseUrl = string.IsNullOrWhiteSpace(rt.Url)
                ? ("http://127.0.0.1:" + rt.Port.ToString(CultureInfo.InvariantCulture))
                : rt.Url.Trim();
            string sep;
            if (baseUrl.IndexOf('?') >= 0)
            {
                sep = baseUrl.EndsWith("?", StringComparison.Ordinal) || baseUrl.EndsWith("&", StringComparison.Ordinal) ? "" : "&";
            }
            else
            {
                baseUrl = baseUrl.TrimEnd('/');
                sep = "/?";
            }
            return baseUrl + sep + "key=" + Uri.EscapeDataString(rt.Key ?? string.Empty);
        }
    }

    internal sealed class TrayHostContext : ApplicationContext
    {
        private const long MaxLogBytes = 5L * 1024L * 1024L;
        private const int MaxRestartAttempts = 5;

        private readonly string dataDir;
        private readonly string baseDir;
        private readonly string exeDir;
        private readonly string logFilePath;
        private readonly bool suppressAutoOpen;
        private readonly object logLock = new object();
        private readonly object startLock = new object();

        private StreamWriter logWriter;
        private NotifyIcon notifyIcon;
        private ContextMenuStrip contextMenu;
        private ToolStripMenuItem statusItem;
        private ToolStripMenuItem openConsoleItem;
        private ToolStripMenuItem startAllItem;
        private ToolStripMenuItem stopAllItem;
        private ToolStripMenuItem autoStartItem;
        private ToolStripMenuItem exitKeepItem;
        private ToolStripMenuItem exitStopItem;
        private System.Windows.Forms.Timer watchdogTimer;
        private Control uiInvoker;

        private readonly object exitSync = new object();
        private bool exitStarted;
        private EventWaitHandle exitEvent;

        private volatile bool exiting;
        private volatile bool cleanupDone;
        private volatile Process child;
        private volatile bool launchWorkerActive;
        private volatile string lastLogLine = string.Empty;
        private volatile string lastErrorSummary = string.Empty;
        private volatile string lastStartError = string.Empty;
        private volatile string statusOverride = null;
        private volatile bool openConsoleWhenReady;
        private volatile int lastKnownPort;
        private volatile string lastKnownKey = string.Empty;

        private int restartAttempts;
        private bool restartScheduled;
        private bool restartExhaustedNotified;
        private DateTime lastStartupBalloonUtc = DateTime.MinValue;

        private readonly EventHandler onApplicationExitHandler;

        public TrayHostContext(string dataDir, bool suppressAutoOpen)
        {
            this.dataDir = TrayPaths.NormalizeFullPath(dataDir);
            this.exeDir = TrayPaths.ExeDirectory;
            this.baseDir = TrayPaths.BaseDirectory;
            this.logFilePath = TrayPaths.GetLogFile(this.dataDir);
            this.suppressAutoOpen = suppressAutoOpen;

            // Hidden control used only to marshal callbacks onto the WinForms UI thread.
            uiInvoker = new Control();
            IntPtr forceHandle = uiInvoker.Handle;

            OpenLogWriter();
            WriteTrayLog("=== 托盘宿主启动，dataDir=" + this.dataDir + " ===", false);

            BuildTrayComponents();
            StartExitSignalListener();

            onApplicationExitHandler = new EventHandler(OnApplicationExit);
            Application.ApplicationExit += onApplicationExitHandler;

            watchdogTimer = new System.Windows.Forms.Timer();
            watchdogTimer.Interval = 3000;
            watchdogTimer.Tick += OnWatchdogTick;
            watchdogTimer.Start();

            // Launch backend off the UI thread.
            QueueBackendLaunch(!this.suppressAutoOpen, false, true);
        }

        private void BuildTrayComponents()
        {
            contextMenu = new ContextMenuStrip();

            statusItem = new ToolStripMenuItem("后端未连接");
            statusItem.Enabled = false;
            contextMenu.Items.Add(statusItem);

            openConsoleItem = new ToolStripMenuItem("打开管理控制台");
            openConsoleItem.Font = new Font(openConsoleItem.Font, FontStyle.Bold);
            openConsoleItem.Click += OnOpenConsoleClick;
            contextMenu.Items.Add(openConsoleItem);

            contextMenu.Items.Add(new ToolStripSeparator());

            startAllItem = new ToolStripMenuItem("启动全部隧道");
            startAllItem.Click += OnStartAllClick;
            contextMenu.Items.Add(startAllItem);

            stopAllItem = new ToolStripMenuItem("停止全部隧道");
            stopAllItem.Click += OnStopAllClick;
            contextMenu.Items.Add(stopAllItem);

            autoStartItem = new ToolStripMenuItem("开机自动启动");
            autoStartItem.CheckOnClick = false;
            autoStartItem.Checked = File.Exists(TrayPaths.GetStartupVbsPath());
            autoStartItem.Click += OnAutoStartClick;
            contextMenu.Items.Add(autoStartItem);

            contextMenu.Opening += OnContextMenuOpening;
            contextMenu.Items.Add(new ToolStripSeparator());

            exitKeepItem = new ToolStripMenuItem("退出（隧道保持后台运行）");
            exitKeepItem.Click += OnExitKeepTunnelsClick;
            contextMenu.Items.Add(exitKeepItem);

            exitStopItem = new ToolStripMenuItem("退出并停止全部隧道");
            exitStopItem.Click += OnExitStopTunnelsClick;
            contextMenu.Items.Add(exitStopItem);

            notifyIcon = new NotifyIcon();
            notifyIcon.Icon = LoadTrayIcon();
            notifyIcon.Text = "CF Tunnel Studio";
            notifyIcon.ContextMenuStrip = contextMenu;
            notifyIcon.MouseDoubleClick += OnTrayDoubleClick;
            notifyIcon.Visible = true;

            RefreshStatusDisplay();
        }

        private Icon LoadTrayIcon()
        {
            string iconPath = Path.Combine(exeDir, "icon.ico");
            if (File.Exists(iconPath))
            {
                try
                {
                    using (FileStream fs = new FileStream(iconPath, FileMode.Open, FileAccess.Read, FileShare.Read))
                    using (Icon loaded = new Icon(fs))
                    {
                        return (Icon)loaded.Clone();
                    }
                }
                catch
                {
                    // Fall through to next icon source.
                }
            }

            try
            {
                Icon extracted = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (extracted != null)
                {
                    Icon copy = (Icon)extracted.Clone();
                    extracted.Dispose();
                    return copy;
                }
            }
            catch
            {
                // Fall back to system icon.
            }

            return (Icon)SystemIcons.Application.Clone();
        }

        private static bool IsProcessAlive(Process proc)
        {
            if (proc == null)
            {
                return false;
            }
            try
            {
                return !proc.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private void QueueBackendLaunch(bool openWhenReady, bool resetRestartCounter, bool showFailureBalloon)
        {
            if (exiting)
            {
                return;
            }
            if (resetRestartCounter)
            {
                lock (startLock)
                {
                    restartAttempts = 0;
                    restartExhaustedNotified = false;
                }
            }

            bool alreadyActive;
            lock (startLock)
            {
                alreadyActive = launchWorkerActive;
                if (!alreadyActive)
                {
                    launchWorkerActive = true;
                }
            }

            if (alreadyActive)
            {
                return;
            }

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    StartBackendWorker(openWhenReady, showFailureBalloon);
                }
                finally
                {
                    lock (startLock)
                    {
                        launchWorkerActive = false;
                    }
                }
            });
        }

        private void StartBackendWorker(bool openWhenReady, bool showFailureBalloon)
        {
            lock (startLock)
            {
                if (exiting)
                {
                    return;
                }

                try
                {
                    Process existing = child;
                    if (IsProcessAlive(existing))
                    {
                        // Backend process is alive; poll for its runtime.json readiness.
                        DateTime existingStartUtc = DateTime.UtcNow.AddSeconds(-25);
                        try { existingStartUtc = existing.StartTime.ToUniversalTime(); }
                        catch { }
                        if (PollUntilReady(existing, existingStartUtc, showFailureBalloon, openWhenReady))
                        {
                            return;
                        }
                        if (!IsProcessAlive(existing))
                        {
                            // Process exited while polling: continue below to start a fresh one once.
                        }
                        else
                        {
                            return;
                        }
                    }

                    if (exiting)
                    {
                        return;
                    }

                    Process oldProc = child;
                    child = null;
                    DisposeProcessQuietly(oldProc);

                    // Record old runtime.json content / startedAt / timestamp before spawning.
                    string oldRuntimeRaw = TrayPaths.ReadRawRuntime(dataDir);
                    RuntimeInfo oldRt = TrayPaths.ReadRuntime(dataDir);
                    string oldStartedAt = oldRt != null ? oldRt.StartedAt : null;
                    DateTime startUtc = DateTime.UtcNow;

                    string scriptPath = TrayPaths.GetServerScript(exeDir);
                    string nodePath = TrayPaths.GetNodeExe(exeDir);
                    string argsText = TrayPaths.QuoteArg(scriptPath) + " --headless --data-dir " + TrayPaths.QuoteArg(dataDir);

                    WriteTrayLog("启动后端：node=" + nodePath + " args=" + argsText
                        + " (旧 runtime startedAt=" + oldStartedAt + ", 旧内容长度=" + oldRuntimeRaw.Length + ")", false);

                    if (!File.Exists(scriptPath))
                    {
                        throw new FileNotFoundException("找不到后端入口脚本：" + scriptPath);
                    }

                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = nodePath;
                    psi.Arguments = argsText;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.WindowStyle = ProcessWindowStyle.Hidden;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    psi.StandardOutputEncoding = Encoding.UTF8;
                    psi.StandardErrorEncoding = Encoding.UTF8;
                    psi.WorkingDirectory = baseDir;

                    Process proc = new Process();
                    proc.StartInfo = psi;
                    try
                    {
                        if (!proc.Start())
                        {
                            proc.Dispose();
                            throw new InvalidOperationException("Process.Start 返回 false");
                        }
                    }
                    catch
                    {
                        proc.Dispose();
                        throw;
                    }

                    child = proc;
                    if (exiting)
                    {
                        // Exit was requested while this launch was starting: never leave a new backend running.
                        try { if (!proc.HasExited) proc.Kill(); } catch { }
                        try { proc.Dispose(); } catch { }
                        child = null;
                        return;
                    }
                    statusOverride = null;
                    lastStartError = string.Empty;
                    WriteTrayLog("后端进程已启动，PID=" + proc.Id.ToString(CultureInfo.InvariantCulture), false);

                    StartStreamReaderThread(proc.StandardOutput, "OUT", false);
                    StartStreamReaderThread(proc.StandardError, "ERR", true);

                    RunOnUiThread(delegate { RefreshStatusDisplay(); });

                    PollUntilReady(proc, startUtc, showFailureBalloon, openWhenReady);
                }
                catch (Exception ex)
                {
                    lastStartError = ex.Message;
                    WriteTrayLog("启动后端异常：" + ex, true);
                    statusOverride = "启动失败";
                    RunOnUiThread(delegate { RefreshStatusDisplay(); });
                    if (showFailureBalloon)
                    {
                        ReportStartupFailure("启动异常：" + ex.Message);
                    }
                }
            }
        }

        private bool PollUntilReady(Process proc, DateTime startUtc, bool showFailureBalloon, bool openWhenReady)
        {
            DateTime deadline = DateTime.UtcNow.AddSeconds(25);
            while (DateTime.UtcNow < deadline)
            {
                if (exiting)
                {
                    return false;
                }
                if (!IsProcessAlive(proc))
                {
                    string exitInfo = "后端进程在就绪前退出。";
                    try
                    {
                        exitInfo += " 退出码=" + proc.ExitCode.ToString(CultureInfo.InvariantCulture);
                    }
                    catch { }
                    lastStartError = exitInfo;
                    WriteTrayLog(exitInfo, true);
                    break;
                }

                RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
                if (TrayPaths.IsRuntimeValid(rt))
                {
                    bool pidMatch = rt.Pid > 0 && rt.Pid == SafePid(proc);
                    bool freshFile = rt.FileWriteTimeUtc >= startUtc.AddSeconds(-2);
                    if (pidMatch || freshFile)
                    {
                        lastStartError = string.Empty;
                        statusOverride = null;
                        lastKnownPort = rt.Port;
                        lastKnownKey = rt.Key;
                        WriteTrayLog("后端就绪：port=" + rt.Port.ToString(CultureInfo.InvariantCulture)
                            + " pid=" + rt.Pid.ToString(CultureInfo.InvariantCulture), false);
                        RunOnUiThread(delegate { RefreshStatusDisplay(); });
                        if ((openWhenReady || openConsoleWhenReady) && !exiting)
                        {
                            openConsoleWhenReady = false;
                            RunOnUiThread(delegate { OpenConsoleSafe(); });
                        }
                        return true;
                    }
                }

                Thread.Sleep(200);
            }

            if (!exiting)
            {
                string reason = string.IsNullOrWhiteSpace(lastStartError)
                    ? "等待后端就绪超时（25 秒）。"
                    : lastStartError;
                if (!string.IsNullOrWhiteSpace(lastErrorSummary))
                {
                    reason += "\n最后错误：" + lastErrorSummary;
                }
                statusOverride = "启动失败";
                RunOnUiThread(delegate { RefreshStatusDisplay(); });
                WriteTrayLog("后端就绪等待失败：" + reason, true);
                if (showFailureBalloon)
                {
                    ReportStartupFailure(reason);
                }
            }
            return false;
        }

        private static int SafePid(Process proc)
        {
            try { return proc.Id; }
            catch { return -1; }
        }

        private void StartStreamReaderThread(StreamReader reader, string tag, bool isError)
        {
            Thread t = new Thread(delegate()
            {
                try
                {
                    string line;
                    while (!exiting && (line = reader.ReadLine()) != null)
                    {
                        WriteTrayLog("[" + tag + "] " + line, isError);
                    }
                }
                catch
                {
                    // Stream closed during shutdown.
                }
                finally
                {
                    try { reader.Dispose(); }
                    catch { }
                }
            });
            t.IsBackground = true;
            t.Name = "CfTunnelStudio.Node." + tag;
            t.Start();
        }

        private void OpenLogWriter()
        {
            try
            {
                string logDir = TrayPaths.GetLogDir(dataDir);
                Directory.CreateDirectory(logDir);
                RotateLogIfNeeded();
                logWriter = new StreamWriter(logFilePath, true, new UTF8Encoding(false));
                logWriter.AutoFlush = true;
            }
            catch (Exception ex)
            {
                lastStartError = "无法打开日志文件：" + ex.Message;
                logWriter = null;
            }
        }

        private void RotateLogIfNeeded()
        {
            try
            {
                if (File.Exists(logFilePath) && new FileInfo(logFilePath).Length > MaxLogBytes)
                {
                    string oldPath = TrayPaths.GetOldLogFile(dataDir);
                    if (File.Exists(oldPath))
                    {
                        File.Delete(oldPath);
                    }
                    File.Move(logFilePath, oldPath);
                }
            }
            catch
            {
                // Rotation failure should not block backend logging.
            }
        }

        private void WriteTrayLog(string line, bool isError)
        {
            if (string.IsNullOrEmpty(line))
            {
                return;
            }
            string trimmed = line.Length > 600 ? line.Substring(0, 600) : line;
            lastLogLine = trimmed;

            string lower = trimmed.ToLowerInvariant();
            if (isError || lower.IndexOf("error", StringComparison.Ordinal) >= 0
                || lower.IndexOf("eaddrinuse", StringComparison.Ordinal) >= 0
                || lower.IndexOf("exception", StringComparison.Ordinal) >= 0
                || lower.IndexOf("failed", StringComparison.Ordinal) >= 0)
            {
                lastErrorSummary = trimmed;
            }

            lock (logLock)
            {
                try
                {
                    if (logWriter == null)
                    {
                        OpenLogWriter();
                    }
                    if (logWriter != null)
                    {
                        if (File.Exists(logFilePath) && new FileInfo(logFilePath).Length > MaxLogBytes)
                        {
                            logWriter.Close();
                            logWriter.Dispose();
                            logWriter = null;
                            RotateLogIfNeeded();
                            logWriter = new StreamWriter(logFilePath, true, new UTF8Encoding(false));
                            logWriter.AutoFlush = true;
                        }
                        logWriter.WriteLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture) + " " + line);
                    }
                }
                catch
                {
                    try
                    {
                        if (logWriter != null)
                        {
                            logWriter.Dispose();
                        }
                    }
                    catch { }
                    logWriter = null;
                }
            }
        }

        private void ReportStartupFailure(string reason)
        {
            DateTime now = DateTime.UtcNow;
            if ((now - lastStartupBalloonUtc).TotalSeconds < 8)
            {
                return;
            }
            lastStartupBalloonUtc = now;

            string text = reason + "\n请查看日志：" + logFilePath;
            ShowBalloonSafe("CF Tunnel Studio 启动失败", text, ToolTipIcon.Error);
        }

        private void OnWatchdogTick(object sender, EventArgs e)
        {
            if (exiting)
            {
                return;
            }
            RefreshStatusDisplay();

            if (launchWorkerActive)
            {
                return;
            }

            Process proc = child;
            bool processExited = !IsProcessAlive(proc);
            if (!processExited)
            {
                return;
            }

            int attempts;
            lock (startLock)
            {
                if (exiting || restartScheduled || launchWorkerActive)
                {
                    return;
                }
                if (restartAttempts >= MaxRestartAttempts)
                {
                    if (!restartExhaustedNotified)
                    {
                        restartExhaustedNotified = true;
                        ShowBalloonSafe("CF Tunnel Studio 后端未运行",
                            "后端已退出且连续自动重启达到 " + MaxRestartAttempts.ToString(CultureInfo.InvariantCulture)
                            + " 次上限，已停止自动重启。\n请查看日志：" + logFilePath,
                            ToolTipIcon.Warning);
                    }
                    return;
                }

                restartScheduled = true;
                restartAttempts++;
                attempts = restartAttempts;
            }

            WriteTrayLog("看门狗检测到后端已退出，准备第 " + attempts.ToString(CultureInfo.InvariantCulture) + " 次自动重启", true);
            ShowBalloonSafe("CF Tunnel Studio",
                "检测到后端已退出，正在自动重启（第 " + attempts.ToString(CultureInfo.InvariantCulture)
                + "/" + MaxRestartAttempts.ToString(CultureInfo.InvariantCulture) + " 次）…",
                ToolTipIcon.Info);

            // Restart within 1 second (0.5s delay on a background worker thread).
            ThreadPool.QueueUserWorkItem(delegate
            {
                Thread.Sleep(500);
                lock (startLock)
                {
                    restartScheduled = false;
                    if (exiting)
                    {
                        return;
                    }
                    if (launchWorkerActive)
                    {
                        return;
                    }
                    launchWorkerActive = true;
                }
                try
                {
                    StartBackendWorker(false, false);
                }
                finally
                {
                    lock (startLock)
                    {
                        launchWorkerActive = false;
                    }
                }
            });
        }

        private void RefreshStatusDisplay()
        {
            if (statusItem == null || statusItem.IsDisposed)
            {
                return;
            }

            string text;
            RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
            Process proc = child;

            if (!string.IsNullOrEmpty(statusOverride) && statusOverride == "启动失败")
            {
                text = "后端未连接";
            }
            else if (IsProcessAlive(proc) && TrayPaths.IsRuntimeValid(rt))
            {
                int pid = SafePid(proc);
                bool matches = rt.Pid == pid
                    || rt.FileWriteTimeUtc >= DateTime.UtcNow.AddMinutes(-5);
                if (matches)
                {
                    text = string.Format(CultureInfo.InvariantCulture, "后端运行中 · 端口 {0}", rt.Port);
                }
                else
                {
                    text = "隧道服务：正在启动/等待就绪";
                }
            }
            else if (launchWorkerActive)
            {
                text = "隧道服务：正在启动后端…";
            }
            else
            {
                text = "后端未连接";
            }

            statusItem.Text = text;
            try
            {
                if (notifyIcon != null)
                {
                    notifyIcon.Text = "CF Tunnel Studio";
                }
            }
            catch { }
        }

        private RuntimeInfo GetReadyRuntimeForConsole()
        {
            RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
            if (!TrayPaths.IsRuntimeValid(rt))
            {
                return null;
            }
            return rt;
        }

        private void OnOpenConsoleClick(object sender, EventArgs e)
        {
            HandleOpenConsoleRequest();
        }

        private void OnTrayDoubleClick(object sender, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                HandleOpenConsoleRequest();
            }
        }

        private void HandleOpenConsoleRequest()
        {
            // Manual open resets restart counter and retries launching the backend if needed.
            lock (startLock)
            {
                restartAttempts = 0;
                restartExhaustedNotified = false;
            }

            RuntimeInfo rt = GetReadyRuntimeForConsole();
            Process proc = child;
            if (IsProcessAlive(proc) && rt != null)
            {
                OpenConsoleSafe();
                return;
            }

            // Try to (re)start backend first, then prompt the user to wait.
            openConsoleWhenReady = true;
            QueueBackendLaunch(true, false, true);
            RefreshStatusDisplay();
            ShowBalloonSafe("CF Tunnel Studio",
                "后端尚未就绪，正在拉起后端，请稍候…\n就绪后将自动打开管理控制台。",
                ToolTipIcon.Info);
        }

        private void OpenConsoleSafe()
        {
            RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
            if (rt == null || string.IsNullOrWhiteSpace(rt.Key) || (rt.Port <= 0 && string.IsNullOrWhiteSpace(rt.Url)))
            {
                MessageBox.Show("后端尚未就绪，未找到有效的 runtime.json。\n请稍候片刻后再次点击“打开管理控制台”。",
                    "CF Tunnel Studio", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            // Prefer explicit loopback URL with port per spec, falling back to runtime url.
            string url;
            if (rt.Port > 0)
            {
                url = "http://127.0.0.1:" + rt.Port.ToString(CultureInfo.InvariantCulture)
                    + "/?key=" + Uri.EscapeDataString(rt.Key);
            }
            else
            {
                url = BuildConsoleUrl(rt);
            }

            try
            {
                Process.Start(url);
            }
            catch (Exception ex)
            {
                WriteTrayLog("打开浏览器失败：" + ex.Message, true);
                MessageBox.Show("无法自动打开浏览器（" + ex.Message + "）。\n请手动复制以下 URL 到浏览器打开：\r\n\r\n" + url,
                    "CF Tunnel Studio", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        public static string BuildConsoleUrl(RuntimeInfo rt)
        {
            return TrayPaths.BuildConsoleUrl(rt);
        }

        public static bool TryOpenBrowserUrl(string url)
        {
            if (string.IsNullOrWhiteSpace(url))
            {
                return false;
            }
            try
            {
                Process.Start(url);
                return true;
            }
            catch
            {
                MessageBox.Show("无法自动打开浏览器，请手动复制以下 URL 到浏览器访问：\r\n\r\n" + url,
                    "CF Tunnel Studio", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return false;
            }
        }

        private void OnStartAllClick(object sender, EventArgs e)
        {
            RunTunnelActionAsync("startAll", "启动全部隧道");
        }

        private void OnStopAllClick(object sender, EventArgs e)
        {
            RunTunnelActionAsync("stopAll", "停止全部隧道");
        }

        private void RunTunnelActionAsync(string action, string displayName)
        {
            startAllItem.Enabled = false;
            stopAllItem.Enabled = false;

            ThreadPool.QueueUserWorkItem(delegate
            {
                string errorMsg;
                string responseBody = PostAction(action, null, 15000, out errorMsg);
                bool ok = false;
                string summary;

                if (responseBody == null)
                {
                    summary = string.IsNullOrWhiteSpace(errorMsg) ? "请求失败，无响应。" : errorMsg;
                }
                else
                {
                    summary = SummarizeActionResponse(responseBody, out ok);
                }

                RunOnUiThread(delegate
                {
                    try
                    {
                        startAllItem.Enabled = true;
                        stopAllItem.Enabled = true;
                    }
                    catch { }
                    ShowBalloonSafe(displayName, summary, ok ? ToolTipIcon.Info : ToolTipIcon.Warning);
                });
            });
        }

        private static string SummarizeActionResponse(string body, out bool ok)
        {
            ok = false;
            if (string.IsNullOrWhiteSpace(body))
            {
                ok = true;
                return "操作已完成。";
            }

            try
            {
                JavaScriptSerializer ser = new JavaScriptSerializer();
                Dictionary<string, object> dict = ser.Deserialize<Dictionary<string, object>>(body);
                if (dict != null)
                {
                    object okObj;
                    if (dict.TryGetValue("ok", out okObj) && okObj is bool)
                    {
                        ok = (bool)okObj;
                    }
                    else
                    {
                        ok = true;
                    }

                    string message = GetDictString(dict, "message");
                    string err = GetDictString(dict, "error");

                    if (!ok)
                    {
                        if (!string.IsNullOrWhiteSpace(err)) return "操作失败：" + err;
                        if (!string.IsNullOrWhiteSpace(message)) return "操作失败：" + message;
                        return "操作失败：" + Truncate(body, 200);
                    }

                    if (!string.IsNullOrWhiteSpace(message)) return message;
                    if (!string.IsNullOrWhiteSpace(err)) return "部分操作未完成：" + err;

                    object resultsObj;
                    if (dict.TryGetValue("results", out resultsObj) && resultsObj is System.Collections.IEnumerable)
                    {
                        int count = 0;
                        foreach (object ignored in (System.Collections.IEnumerable)resultsObj)
                        {
                            count++;
                        }
                        return "操作成功，共处理 " + count.ToString(CultureInfo.InvariantCulture) + " 项隧道。";
                    }

                    return "操作成功。";
                }
            }
            catch
            {
                // Fall back to plain UTF-8 decoded text below.
            }

            ok = true;
            return Truncate(body, 200);
        }

        private static string GetDictString(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict.TryGetValue(key, out v) && v != null)
            {
                return Convert.ToString(v, CultureInfo.InvariantCulture);
            }
            return string.Empty;
        }

        private static string Truncate(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return string.Empty;
            string cleaned = s.Trim();
            return cleaned.Length <= max ? cleaned : cleaned.Substring(0, max) + "…";
        }

        private static string PostActionToRuntime(string dataDir, RuntimeInfo rt, string bodyJson, int timeoutMs, out string errorMessage)
        {
            errorMessage = string.Empty;
            if (rt == null || rt.Port <= 0 || rt.Port > 65535)
            {
                errorMessage = "后端端口未知，无法连接后端。";
                return null;
            }
            string key = rt.Key ?? string.Empty;
            string url = "http://127.0.0.1:" + rt.Port.ToString(CultureInfo.InvariantCulture) + "/api/action";
            return SendHttpPost(url, key, bodyJson, timeoutMs, out errorMessage);
        }

        private string PostAction(string action, object extraParams, int timeoutMs, out string errorMessage)
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["action"] = action;
            body["params"] = extraParams ?? new Dictionary<string, object>();
            string bodyJson = new JavaScriptSerializer().Serialize(body);

            RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
            if (rt == null)
            {
                errorMessage = "未找到有效的后端 runtime.json，后端可能尚未就绪。";
                return null;
            }
            return PostActionToRuntime(dataDir, rt, bodyJson, timeoutMs, out errorMessage);
        }

        private static string SendHttpPost(string url, string key, string bodyJson, int timeoutMs, out string errorMessage)
        {
            errorMessage = string.Empty;
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "POST";
                request.ContentType = "application/json; charset=utf-8";
                request.Accept = "application/json";
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                request.KeepAlive = false;
                request.ServicePoint.Expect100Continue = false;
                if (!string.IsNullOrEmpty(key))
                {
                    request.Headers["Authorization"] = "Bearer " + key;
                }
                request.Headers["X-CF-Tunnel-Request"] = "1";

                byte[] payload = new UTF8Encoding(false).GetBytes(bodyJson);
                request.ContentLength = payload.Length;
                using (Stream reqStream = request.GetRequestStream())
                {
                    reqStream.Write(payload, 0, payload.Length);
                }

                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (Stream respStream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(respStream, Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
            }
            catch (WebException ex)
            {
                string detail = string.Empty;
                if (ex.Response != null)
                {
                    try
                    {
                        using (Stream s = ex.Response.GetResponseStream())
                        using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
                        {
                            detail = sr.ReadToEnd();
                        }
                    }
                    catch { }
                    finally
                    {
                        ex.Response.Close();
                    }
                }
                if (!string.IsNullOrWhiteSpace(detail))
                {
                    // Return the body so callers can parse ok/error JSON from 4xx/5xx too.
                    return detail;
                }
                errorMessage = ex.Message;
                return null;
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
                return null;
            }
        }

        private void OnAutoStartClick(object sender, EventArgs e)
        {
            string vbsPath = TrayPaths.GetStartupVbsPath();
            try
            {
                if (File.Exists(vbsPath))
                {
                    File.Delete(vbsPath);
                    autoStartItem.Checked = false;
                    ShowBalloonSafe("开机自动启动", "已关闭开机自动启动。", ToolTipIcon.Info);
                }
                else
                {
                    WriteStartupVbs(vbsPath);
                    autoStartItem.Checked = File.Exists(vbsPath);
                    ShowBalloonSafe("开机自动启动", "已开启开机自动启动（后台静默启动，不自动打开浏览器）。", ToolTipIcon.Info);
                }
            }
            catch (Exception ex)
            {
                autoStartItem.Checked = File.Exists(vbsPath);
                MessageBox.Show("设置开机自动启动失败：\n" + ex.Message, "CF Tunnel Studio",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnContextMenuOpening(object sender, CancelEventArgs e)
        {
            try
            {
                autoStartItem.Checked = File.Exists(TrayPaths.GetStartupVbsPath());
            }
            catch { }
            RefreshStatusDisplay();
        }

        private void WriteStartupVbs(string vbsPath)
        {
            string exePath = Application.ExecutablePath;
            string runArgs = TrayPaths.QuoteArg(exePath) + " --background --data-dir " + TrayPaths.QuoteArg(dataDir);
            string vbsEscaped = runArgs.Replace("\"", "\"\"");

            StringBuilder sb = new StringBuilder();
            sb.AppendLine("' Auto-generated by CF Tunnel Studio tray host");
            sb.AppendLine("Set shell = CreateObject(\"WScript.Shell\")");
            sb.AppendLine("shell.Run \"" + vbsEscaped + "\", 0, False");

            // UTF-16LE with BOM is reliably handled by Windows Script Host for non-ASCII paths.
            File.WriteAllText(vbsPath, sb.ToString(), Encoding.Unicode);
        }

        private void OnExitKeepTunnelsClick(object sender, EventArgs e)
        {
            BeginExit(true, true);
        }

        private void OnExitStopTunnelsClick(object sender, EventArgs e)
        {
            lock (exitSync)
            {
                if (exitStarted) return;
            }

            DialogResult r = MessageBox.Show(
                "确定退出并停止全部隧道吗？\r\n\r\n这将会中断当前所有隧道的公网访问（隧道进程将被关闭）。",
                "退出并停止全部隧道",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2);

            if (r != DialogResult.Yes)
            {
                return;
            }

            BeginExit(false, true);
        }

        /**
         * Unified, race-safe exit path shared by BOTH tray menu items and external --stop signal.
         * - Never blocks the UI thread with network/process waits.
         * - Always terminates the WinForms message loop AND guarantees Environment.Exit(0) fallback.
         */
        public void BeginExit(bool keepTunnels, bool updateMenuUi)
        {
            lock (exitSync)
            {
                if (exitStarted)
                {
                    return;
                }
                exitStarted = true;
                exiting = true;
            }

            try { WriteTrayLog("开始执行退出流程 keepTunnels=" + keepTunnels.ToString().ToLowerInvariant(), false); } catch { }

            if (updateMenuUi)
            {
                RunOnUiThread(delegate
                {
                    try
                    {
                        if (watchdogTimer != null) watchdogTimer.Stop();
                        if (exitKeepItem != null) exitKeepItem.Enabled = false;
                        if (exitStopItem != null) exitStopItem.Enabled = false;
                        if (notifyIcon != null) notifyIcon.Text = "CF Tunnel Studio - 正在退出…";
                    }
                    catch { }
                });
            }

            // Absolute hard-exit watchdog (15s ceiling even if anything below wedges).
            Thread hardGuard = new Thread(delegate()
            {
                Thread.Sleep(15000);
                Environment.Exit(0);
            });
            hardGuard.IsBackground = true;
            hardGuard.Name = "CfTunnelStudio.ExitHardGuard";
            hardGuard.Start();

            Thread worker = new Thread(delegate()
            {
                try
                {
                    ShutdownBackend(keepTunnels);
                }
                catch (Exception ex)
                {
                    try { WriteTrayLog("退出时关闭后端异常：" + ex.Message, true); } catch { }
                }
                ExitApplicationCleanly();
            });
            worker.IsBackground = true;
            worker.Name = "CfTunnelStudio.ExitWorker";
            worker.Start();
        }

        public void ShutdownBackend(bool keepTunnels)
        {
            Process proc = child;
            bool alive = IsProcessAlive(proc);
            WriteTrayLog("ShutdownBackend(keepTunnels=" + keepTunnels.ToString().ToLowerInvariant() + ") childAlive=" + alive, false);

            if (alive && proc != null)
            {
                RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
                if (rt != null && rt.Port > 0 && !string.IsNullOrEmpty(rt.Key))
                {
                    lastKnownPort = rt.Port;
                    lastKnownKey = rt.Key;
                }
                else
                {
                    rt = new RuntimeInfo();
                    rt.Port = lastKnownPort;
                    rt.Key = lastKnownKey;
                }

                string bodyJson = "{\"action\":\"shutdownServer\",\"params\":{\"keepTunnels\":"
                    + (keepTunnels ? "true" : "false") + "}}";

                if (rt.Port > 0)
                {
                    string ignoredError;
                    SendHttpPost("http://127.0.0.1:" + rt.Port.ToString(CultureInfo.InvariantCulture) + "/api/action",
                        rt.Key, bodyJson, 5000, out ignoredError);
                }
            }

            // Two bounded passes handle any concurrent child reference update without hanging.
            for (int pass = 0; pass < 2; pass++)
            {
                proc = child;
                DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                while (IsProcessAlive(proc) && DateTime.UtcNow < deadline)
                {
                    try
                    {
                        if (proc.WaitForExit(150))
                        {
                            break;
                        }
                    }
                    catch
                    {
                        Thread.Sleep(150);
                    }
                }

                if (proc != null && ReferenceEquals(child, proc) && IsProcessAlive(proc))
                {
                    try
                    {
                        if (!proc.HasExited)
                        {
                            WriteTrayLog("后端未在 5 秒内退出，Kill 后端子进程 PID=" + proc.Id.ToString(CultureInfo.InvariantCulture), true);
                            proc.Kill();
                            proc.WaitForExit(2000);
                        }
                    }
                    catch (Exception ex)
                    {
                        WriteTrayLog("Kill 子进程失败：" + ex.Message, true);
                    }
                }

                if (!IsProcessAlive(child))
                {
                    break;
                }
            }
        }

        private void StartExitSignalListener()
        {
            try
            {
                bool createdNew;
                exitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, TrayPaths.GetExitEventName(dataDir), out createdNew);
                Thread t = new Thread(delegate()
                {
                    while (true)
                    {
                        bool signaled = false;
                        try
                        {
                            signaled = exitEvent.WaitOne(1000, false);
                        }
                        catch
                        {
                            return; // handle disposed during cleanup
                        }
                        if (signaled)
                        {
                            BeginExit(true, false);
                            return;
                        }
                    }
                });
                t.IsBackground = true;
                t.Name = "CfTunnelStudio.ExitSignal";
                t.Start();
            }
            catch
            {
                exitEvent = null;
            }
        }

        private void ExitApplicationCleanly()
        {
            try
            {
                // Thread-safe WinForms API: asks the message loop to terminate and fires ApplicationExit
                // (which runs Cleanup on the UI thread), then lets Main release the mutex.
                Application.Exit();
            }
            catch { }

            try
            {
                if (uiInvoker != null && !uiInvoker.IsDisposed && uiInvoker.IsHandleCreated)
                {
                    uiInvoker.BeginInvoke(new MethodInvoker(delegate
                    {
                        try { ExitThread(); } catch { }
                    }));
                }
            }
            catch { }

            // Ultimate fallback if a modal dialog or stuck message pump blocks Application.Exit.
            Thread fallback = new Thread(delegate()
            {
                Thread.Sleep(3000);
                Environment.Exit(0);
            });
            fallback.IsBackground = true;
            fallback.Name = "CfTunnelStudio.ExitFallback";
            fallback.Start();
        }

        private void OnApplicationExit(object sender, EventArgs e)
        {
            Cleanup();
        }

        public void Cleanup()
        {
            if (cleanupDone)
            {
                return;
            }
            cleanupDone = true;
            exiting = true;

            try
            {
                Application.ApplicationExit -= onApplicationExitHandler;
            }
            catch { }

            try
            {
                if (watchdogTimer != null)
                {
                    watchdogTimer.Stop();
                    watchdogTimer.Tick -= OnWatchdogTick;
                    watchdogTimer.Dispose();
                    watchdogTimer = null;
                }
            }
            catch { }

            try
            {
                if (contextMenu != null)
                {
                    contextMenu.Opening -= OnContextMenuOpening;
                    if (openConsoleItem != null) openConsoleItem.Click -= OnOpenConsoleClick;
                    if (startAllItem != null) startAllItem.Click -= OnStartAllClick;
                    if (stopAllItem != null) stopAllItem.Click -= OnStopAllClick;
                    if (autoStartItem != null) autoStartItem.Click -= OnAutoStartClick;
                    if (exitKeepItem != null) exitKeepItem.Click -= OnExitKeepTunnelsClick;
                    if (exitStopItem != null) exitStopItem.Click -= OnExitStopTunnelsClick;
                    contextMenu.Dispose();
                    contextMenu = null;
                }
            }
            catch { }

            try
            {
                if (notifyIcon != null)
                {
                    notifyIcon.MouseDoubleClick -= OnTrayDoubleClick;
                    notifyIcon.Visible = false;
                    if (notifyIcon.Icon != null)
                    {
                        notifyIcon.Icon.Dispose();
                    }
                    notifyIcon.Dispose();
                    notifyIcon = null;
                }
            }
            catch { }

            try
            {
                if (uiInvoker != null)
                {
                    uiInvoker.Dispose();
                    uiInvoker = null;
                }
            }
            catch { }

            try
            {
                if (exitEvent != null)
                {
                    exitEvent.Dispose();
                    exitEvent = null;
                }
            }
            catch { }

            lock (logLock)
            {
                try
                {
                    if (logWriter != null)
                    {
                        logWriter.Flush();
                        logWriter.Dispose();
                        logWriter = null;
                    }
                }
                catch { }
            }
        }

        private void ShowBalloonSafe(string title, string text, ToolTipIcon icon)
        {
            RunOnUiThread(delegate
            {
                try
                {
                    if (notifyIcon != null && !exiting)
                    {
                        notifyIcon.ShowBalloonTip(8000, Truncate(title, 60), Truncate(text, 250), icon);
                    }
                }
                catch { }
            });
        }

        private void RunOnUiThread(MethodInvoker action)
        {
            if (uiInvoker == null || uiInvoker.IsDisposed)
            {
                return;
            }
            try
            {
                if (uiInvoker.InvokeRequired)
                {
                    uiInvoker.BeginInvoke(action);
                }
                else
                {
                    action();
                }
            }
            catch
            {
                // Handle or window may be gone during shutdown.
            }
        }

        private static void DisposeProcessQuietly(Process p)
        {
            if (p == null) return;
            try { p.Dispose(); }
            catch { }
        }

        public static bool RunStopCommand(string dataDir, bool stopTunnels)
        {
            bool keepTunnels = !stopTunnels;
            // 1. Signal running tray host via named event -> invokes the exact same BeginExit path as menu click.
            try
            {
                bool createdNew;
                string evName = TrayPaths.GetExitEventName(dataDir);
                using (EventWaitHandle ev = new EventWaitHandle(false, EventResetMode.AutoReset, evName, out createdNew))
                {
                    if (!createdNew)
                    {
                        ev.Set();
                        // Wait until tray process releases its single-instance mutex (proves full exit).
                        string mutexName = "Local\\CfTunnelStudio-" + TrayPaths.ComputeDataDirHash(dataDir);
                        DateTime deadline = DateTime.UtcNow.AddSeconds(15);
                        bool released = false;
                        while (DateTime.UtcNow < deadline)
                        {
                            try
                            {
                                using (Mutex m = new Mutex(false, mutexName))
                                {
                                    bool got = false;
                                    try { got = m.WaitOne(150, false); }
                                    catch (AbandonedMutexException) { got = true; }
                                    if (got)
                                    {
                                        try { m.ReleaseMutex(); } catch { }
                                        released = true;
                                        break;
                                    }
                                }
                            }
                            catch (WaitHandleCannotBeOpenedException)
                            {
                                released = true;
                                break;
                            }
                        }
                        return released;
                    }
                }
            }
            catch
            {
                // Fall through to HTTP-only backend shutdown below.
            }

            // 2. Fallback when no tray host owns the exit event (e.g. standalone server started without tray).
            RuntimeInfo rt = TrayPaths.ReadRuntime(dataDir);
            if (rt == null || rt.Port <= 0)
            {
                return true;
            }

            string body = "{\"action\":\"shutdownServer\",\"params\":{\"keepTunnels\":"
                + (keepTunnels ? "true" : "false") + "}}";
            string err;
            string resp = PostActionToRuntime(dataDir, rt, body, 6000, out err);
            return resp != null || string.IsNullOrEmpty(err);
        }
    }
}
