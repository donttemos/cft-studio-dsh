# CF Tunnel Studio 托盘宿主（TrayHost.cs）构建说明

`TrayHost.cs` 是 Windows 独立发行包的系统托盘宿主程序（无控制台窗口的 WinForms GUI 程序）。
源码严格使用 **C# 5 / .NET Framework 4.0** 兼容语法，不依赖 NuGet 包，使用 Windows 自带的 .NET Framework 编译器即可编译。

## 1. 编译命令

编译器路径：

```text
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
```

编译参数与引用程序集：

- `/target:winexe`：生成 Windows GUI 可执行文件（不弹出控制台窗口）
- `/platform:anycpu`
- `/optimize+`
- `/reference:System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll`

### PowerShell（在发行包根目录或项目根目录执行）

输出为发行包根目录的 `CfTunnelStudio.exe`：

```powershell
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:winexe /platform:anycpu /optimize+ `
  /reference:System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll `
  /out:CfTunnelStudio.exe `
  standalone\TrayHost.cs
```

也可以指定完整输出路径（例如输出到 `build\tray-test\`）：

```powershell
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:winexe /platform:anycpu /optimize+ `
  /reference:System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll `
  /out:build\tray-test\CfTunnelStudio.exe `
  standalone\TrayHost.cs
```

### CMD 单行写法

```bat
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /platform:anycpu /optimize+ /reference:System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll /out:CfTunnelStudio.exe standalone\TrayHost.cs
```

> 源码文件包含中文字符串，已按 **UTF-8（带 BOM）** 保存，`csc.exe` 会自动识别编码。如果重新保存为无 BOM 的 UTF-8，请在编译时额外加上 `/codepage:65001`。

## 2. 发行包目录结构约定

编译产物 `CfTunnelStudio.exe` 放在发行包根目录，目录布局如下：

```text
<发行包根目录>\
├─ CfTunnelStudio.exe                         # 托盘宿主程序（编译输出）
├─ icon.ico                                   # 可选：托盘图标（缺失时回退程序自身图标或 SystemIcons.Application）
├─ runtime\
│  └─ node.exe                                # 可选：内置 Node 可执行文件（缺失时回退 PATH 上的 node.exe）
└─ app\
   └─ src\
      └─ server\
         └─ standalone-server.js              # 必需：Node 后端入口脚本
```

运行时路径解析（以 `CfTunnelStudio.exe` 所在目录为基准）：

- Node 可执行文件：优先 `<exeDir>\runtime\node.exe`；不存在则使用 `node.exe`（通过系统 PATH 查找）。
- 后端脚本：`<exeDir>\app\src\server\standalone-server.js`（转绝对路径）。
- 后端启动命令行（`QuoteArg` 按 Windows 规则转义：双引号包裹、内部 `"` 转 `\"`、引号前与末尾反斜杠翻倍）：

  ```text
  node.exe "<scriptAbsPath>" --headless --data-dir "<dataDir>"
  ```

- `ProcessStartInfo` 关键配置：`UseShellExecute=false`、`CreateNoWindow=true`、`WindowStyle=Hidden`、`RedirectStandardOutput=true`、`RedirectStandardError=true`、`StandardOutputEncoding=Encoding.UTF8`、`StandardErrorEncoding=Encoding.UTF8`、`WorkingDirectory=<baseDir>`。
- 后端标准输出/错误由独立后台线程逐行读取，UTF-8 解码后追加写入 `<dataDir>\logs\tray-node.log`（自动创建目录）。
- 日志轮转：`tray-node.log` 超过 **5MB** 时关闭当前文件、删除旧的 `tray-node.old.log`（若存在），并将当前日志重命名为 `tray-node.old.log`，再重新创建新的 `tray-node.log`。

## 3. 数据目录（dataDir）优先级

从高到低：

1. 命令行 `--data-dir <path>`（也兼容 `--data-dir=<path>`）
2. 环境变量 `CFTUNNEL_DATA_DIR`
3. 默认目录：`Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cf-tunnel-studio")`（即 `%USERPROFILE%\.cf-tunnel-studio`）

所有来源最终都经过 `Path.GetFullPath` 转为规范化绝对路径。

数据目录内的重要文件：

- `<dataDir>\runtime.json`：后端就绪后写入，形如：

  ```json
  { "port": 17890, "url": "http://127.0.0.1:17890", "key": "<hex>", "pid": 12345, "startedAt": "..." }
  ```

  托盘使用 `JavaScriptSerializer`（`System.Web.Script.Serialization`）解析。启动前会记录旧文件内容、`startedAt` 和修改时间；启动后轮询（每 200ms，最多 25 秒），直到读到合法 JSON 且满足 `pid == 本次子进程 PID` 或（文件修改时间距本次启动时间在 2 秒以内且 `port`/`url`/`key` 非空）。超时未就绪时更新托盘状态为「后端未连接」（启动失败）并弹出气泡提示日志文件路径。
- `<dataDir>\logs\tray-node.log` / `tray-node.old.log`：Node stdout/stderr 与托盘自身诊断日志。

## 4. 命令行参数

| 参数 | 说明 |
| --- | --- |
| `--background` | 启动后不自动打开浏览器；单实例重复启动时不做浏览器唤起直接退出 |
| `--no-open` | `--background` 的同义选项（同样抑制自动打开浏览器） |
| `--data-dir <path>` | 指定数据目录（优先级最高） |
| `--stop` | 读取 `runtime.json`，向 `http://127.0.0.1:<port>/api/action` 发送 `POST`（Body：`{"action":"shutdownServer","params":{"keepTunnels":false}}`，带 `Authorization: Bearer <key>` 与 `X-CF-Tunnel-Request: 1`）后退出，供卸载脚本使用 |

## 5. 单实例机制

- Mutex 名称：`"Local\\CfTunnelStudio-" + SHA256(规范化全路径 dataDir.ToLowerInvariant()) 十六进制前 24 位`（`SHA256.Create()`）。
- 通过 `new Mutex(true, mutexName, out createdNew)` 获取：
  - `createdNew == false`：若未传 `--background` 且未传 `--no-open`，读取现有 `runtime.json` 并打开 `url + "?key=" + Uri.EscapeDataString(key)`（`url` 已含 `?` 时用 `&key=`），然后退出。
  - `createdNew == true`：持有 Mutex 运行消息循环，退出时在 `finally` 中（仅当前线程拥有时）调用 `ReleaseMutex()` 并 `Dispose()`。
  - `--stop` 在获取 Mutex 之前执行，因此托盘实例正在运行时也能发送停止后端请求。
  - 提示：如果托盘宿主仍在运行，托盘看门狗会在后端被 `--stop` 关闭后按自动重启策略重新拉起后端。卸载脚本若要彻底停止，建议先结束托盘宿主或让用户退出托盘后再执行 `--stop`。

## 6. 托盘菜单与行为

- 双击托盘图标，或单击菜单 **打开管理控制台**（加粗）：
  - 读取最新 `runtime.json` 并 `Process.Start("http://127.0.0.1:" + port + "/?key=" + Uri.EscapeDataString(key))`。
  - `Process.Start` 失败时用 `MessageBox` 显示完整 URL 供手动复制。
  - 若后端未就绪：重置看门狗重启计数，尝试重新拉起后端，并弹出气泡提示「请稍候」；就绪后自动打开控制台。
- 菜单项（中文 `ContextMenuStrip`）：
  - 顶部状态项（`Enabled=false`）：根据子进程存活与 `runtime.json` 新鲜度显示 `后端运行中 · 端口 xxxx` / `后端未连接` / `隧道服务：…`。
  - **启动全部隧道**：后台线程 `POST /api/action`，Body `{"action":"startAll","params":{}}`，Header `Content-Type: application/json; charset=utf-8`、`Authorization: Bearer <key>`、`X-CF-Tunnel-Request: 1`，超时 15000ms。完成后在 UI 线程弹出气泡显示结果摘要（解析 `ok`/`error`/`message`，响应统一用 `StreamReader` UTF-8 读取）。
  - **停止全部隧道**：同上，Body `{"action":"stopAll","params":{}}`。
  - **开机自动启动**（`CheckOnClick=false`，自行维护 `Checked`）：
    - 检查 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\CfTunnelStudio.vbs`（即 `Environment.SpecialFolder.Startup`）是否存在。
    - 点击切换创建或删除该 VBS。VBS 通过 `CreateObject("WScript.Shell").Run "<exePath> --background --data-dir \"<当前 dataDir>\"", 0, False` 隐藏启动宿主，保证与当前实例使用同一 `dataDir`。
  - **退出（隧道保持后台运行）**：调用 `ShutdownBackend(true)` 后干净退出（Node 后端收到 `keepTunnels: true` 自行保留 cloudflared 隧道进程）。
  - **退出并停止全部隧道**：先弹出 Yes/No 确认框（默认 No，提示会中断公网访问），确认后调用 `ShutdownBackend(false)` 后干净退出。

## 7. 后端关闭与守护策略

### `ShutdownBackend(bool keepTunnels)`

1. 若 `this.child`（本次启动的 Node 子进程）仍存活：用 `HttpWebRequest` 向 `/api/action` POST `{"action":"shutdownServer","params":{"keepTunnels":true|false}}`，`key` 仅放在 `Authorization: Bearer <key>` 请求头中（不放进 URL），超时 6000ms。
2. 最多等待子进程退出 8 秒；若 8 秒后仍未退出且仍是 `this.child` 且 `!child.HasExited`，调用无参数的 `child.Kill()`（.NET 4.0 API）。**不会强杀任何 cloudflared 或其它无关进程**。

### 看门狗自动重启

- WinForms `Timer` 每 3 秒检查一次：当后端进程已退出（或后端启动失败退出后子进程为空）且 `exiting == false`、当前没有正在执行的启动任务时，在 1 秒内（延迟 500ms 的后台任务）尝试自动重启。
- 最多连续自动重启 **5 次**；超出后停止自动重启并弹出一次气泡提示用户查看 `<dataDir>\logs\tray-node.log`。
- 用户手动点击「打开管理控制台」或双击托盘图标时，重置重启计数并再次尝试拉起。
- 退出清理：置 `exiting = true`，停止并释放 Timer，注销菜单/托盘/ApplicationExit 事件，隐藏并释放 `NotifyIcon`，关闭日志 Writer；Mutex 由 `Main` 的 `try/finally` 负责 `ReleaseMutex`（仅拥有时）与释放。
- DPI：程序入口调用 `SetProcessDPIAware()`（`try/catch` 忽略失败），随后 `Application.EnableVisualStyles()` 和 `Application.SetCompatibleTextRenderingDefault(false)`。

## 8. 卸载脚本调用示例

```bat
:: 建议先关闭托盘宿主（若其仍在运行，注意看门狗可能重启后端）
taskkill /IM CfTunnelStudio.exe /F >nul 2>&1

:: 再通知后端关闭并停止隧道（读取默认或指定 dataDir 的 runtime.json）
"%~dp0CfTunnelStudio.exe" --stop --data-dir "%~dp0data"
```
