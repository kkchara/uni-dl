// A single, transient .NET Framework window. Installation stays in install.ps1.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;

static class Setup
{
    static readonly Assembly Bundle = typeof(Setup).Assembly;
    static readonly string[] Steps = { "准备安装", "检查 uv 环境", "检查 FFmpeg", "检查脚本运行环境", "安装 uni-dl 和扩展", "启动本机加速服务" };
    static readonly string[] Fixes = {
        "请确认临时目录可写，或重新下载安装器。",
        "请检查网络和 Windows 应用安装程序，或先从 astral.sh 安装 uv。",
        "请检查 winget 和 FFmpeg 的安装状态。",
        "可关闭可选的 Node.js 安装后重试。",
        "请确认网络可访问 Python 软件源，且其他安装或更新已结束。",
        "请检查服务端口和登录启动项权限。也可在终端运行 udl serve --status 查看详情。"
    };
    static Window window;
    static bool busy;
    static string guide, folder, warning, failure;
    static int step;
    static T Get<T>(string name) where T : class { return (T)window.FindName(name); }
    static void Text(string name, string value) { Get<TextBlock>(name).Text = value; }

    [STAThread]
    public static void Main()
    {
        bool firstInstance;
        using (var mutex = new Mutex(false, @"Local\uni-dl-setup", out firstInstance))
        {
            if (!firstInstance) { MessageBox.Show("安装向导已在运行。", "uni-dl"); return; }
            CreateWindow();
            window.ShowDialog();
        }
    }

    static void CreateWindow()
    {
        using (var xaml = Bundle.GetManifestResourceStream("ui"))
            window = (Window)XamlReader.Load(xaml);
        var logo = new BitmapImage();
        using (var icon = Bundle.GetManifestResourceStream("icon")) {
            logo.BeginInit();
            logo.CacheOption = BitmapCacheOption.OnLoad;
            logo.StreamSource = icon;
            logo.EndInit();
        }
        Get<Image>("Logo").Source = window.Icon = logo;
        Text("Version", "v" + Bundle.GetName().Version.ToString(3));
        Get<DockPanel>("Header").MouseLeftButtonDown += (s, e) => window.DragMove();
        Get<Button>("CloseButton").Click += (s, e) => window.Close();
        window.Closing += (s, e) => {
            if (busy) { e.Cancel = true; window.WindowState = WindowState.Minimized; }
        };
        Get<Button>("Action").Click += (s, e) => {
            if (guide != null) Open(guide);
            else Start();
        };
        Get<Button>("Check").Click += (s, e) => Start("Check");
        Get<Button>("Repair").Click += (s, e) => Start("Repair");
        Get<Button>("Rollback").Click += (s, e) => {
            if (MessageBox.Show(window, "恢复上一版程序和默认扩展，并暂停自动更新？自定义扩展目录将保留。",
                    "回退版本", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
                Start("Rollback");
        };
        Get<Button>("Uninstall").Click += (s, e) => {
            if (MessageBox.Show(window, "卸载本机服务和命令行工具？下载文件、配置、历史、扩展和共享运行环境都会保留。",
                    "卸载服务", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
                Start("Uninstall");
        };
        Get<Button>("Folder").Click += (s, e) => Open(folder);
    }

    static void Open(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
        catch { Text("Notice", "请手动打开 " + target); }
    }

    static void Stage(int number)
    {
        step = number;
        Text("Stage", Steps[step]);
        Text("Count", step + " / 5");
        ((ScaleTransform)Get<Border>("Fill").RenderTransform).ScaleX = Math.Max(.05, (step - .5) / 5);
        Text("Hint", step == 4 ? "正在准备 Python 和下载引擎，首次安装可能需要几分钟。" : "已安装的依赖会直接复用，请留意系统确认窗口。");
    }

    static async void Start(string operation = "Install")
    {
        if (busy) return;
        busy = true;
        var action = Get<Button>("Action");
        bool simple = operation == "Check" || operation == "Uninstall";
        var tools = Get<System.Windows.Controls.Primitives.UniformGrid>("Tools");
        tools.Visibility = Visibility.Collapsed;
        action.Content = simple ? "处理中…" : "安装中…";
        action.IsEnabled = false;
        Get<StackPanel>("Options").Visibility = Visibility.Collapsed;
        Get<StackPanel>("Progress").Visibility = Visibility.Visible;
        Text("Lead", "正在准备");
        Text("Accent", "本机加速");
        Text("Subtitle", "安装完成后将打开浏览器，按指引添加扩展。");
        Text("Notice", "安装期间请保持网络连接。点击右上角可最小化窗口。");
        Get<Button>("CloseButton").Content = "−";
        Get<Button>("CloseButton").ToolTip = "最小化";
        Stage(0);
        string flags = Get<CheckBox>("Node").IsChecked == true ? "" : " -SkipNode";
        if (Get<CheckBox>("Autostart").IsChecked != true) flags += " -NoAutostart";
        flags += " -Maintenance " + operation;
        if (simple) {
            Text("Lead", operation == "Check" ? "正在检查" : "正在卸载");
            Text("Accent", operation == "Check" ? "正式版本" : "本机服务");
            Text("Subtitle", "下载文件、历史记录和浏览器扩展均会保留。");
            Text("Stage", "请稍候…");
            Text("Hint", "");
        }
        failure = warning = guide = folder = null;
        bool ok = false;
        try { ok = await Task.Run(() => Install(flags)); }
        catch (Exception e) { failure = e.Message; }
        busy = false;
        action.IsEnabled = true;
        Get<Button>("CloseButton").Content = "×";
        Get<Button>("CloseButton").ToolTip = "关闭";
        window.WindowState = WindowState.Normal;
        if (simple) {
            tools.Visibility = Visibility.Visible;
            Get<StackPanel>("Options").Visibility = Visibility.Visible;
            Get<StackPanel>("Progress").Visibility = Visibility.Collapsed;
            Text("Lead", operation == "Check" ? "检查更新" : "卸载服务");
            Text("Accent", ok ? "已完成" : "未完成");
            Text("Subtitle", operation == "Check" ? "安装器版本见右上角。" : "浏览器扩展可以继续使用独立模式。");
            Text("Notice", failure ?? warning ?? (ok ? "已移除登录启动项，保留配置与历史记录。" : "请检查网络连接与现有安装。"));
            action.Content = "开始安装   →";
            return;
        }
        if (!ok || guide == null || folder == null) {
            tools.Visibility = Visibility.Visible;
            guide = null;
            Text("Lead", "安装");
            Text("Accent", "尚未完成");
            Text("Subtitle", Steps[step] + "时遇到问题。");
            Text("Notice", failure ?? warning ?? Fixes[step]);
            Get<StackPanel>("Options").Visibility = Visibility.Visible;
            Get<StackPanel>("Progress").Visibility = Visibility.Collapsed;
            action.Content = "重新尝试";
            return;
        }
        Text("Lead", "服务就绪，");
        Text("Accent", "连接浏览器");
        Text("Subtitle", "已打开本机安装指引。按页面提示加载扩展，完成后即可关闭此窗口。");
        Text("Stage", "本机服务已启动");
        ((ScaleTransform)Get<Border>("Fill").RenderTransform).ScaleX = 1;
        Text("Hint", "引导页将自动检测当前浏览器的扩展连接。");
        if (operation == "Rollback") warning = "已暂停自动更新。请在扩展管理页重新加载，若使用自定义目录请核对版本。";
        Text("Notice", warning ?? "已有 uni-dl 扩展？打开浏览器扩展管理页重新加载即可。");
        action.Content = "重新打开安装指引";
        Get<Button>("Folder").Visibility = Visibility.Visible;
        Open(guide);
    }

    static bool Install(string flags)
    {
        string work = Path.Combine(Path.GetTempPath(), "uni-dl-" + Path.GetRandomFileName());
        Directory.CreateDirectory(work);
        try {
            foreach (var name in Bundle.GetManifestResourceNames()) {
                if (name != "install.ps1" && !name.EndsWith(".whl")) continue;
                using (var input = Bundle.GetManifestResourceStream(name))
                using (var file = File.Open(Path.Combine(work, name), FileMode.CreateNew))
                    input.CopyTo(file);
            }
            var info = new ProcessStartInfo {
                FileName = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
                WorkingDirectory = work, CreateNoWindow = true, UseShellExecute = false,
                Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File .\\install.ps1 -Setup" + flags,
                RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            using (var process = Process.Start(info)) {
                process.BeginErrorReadLine();
                string line;
                while ((line = process.StandardOutput.ReadLine()) != null) {
                    if (line.StartsWith("UDL_STEP ")) {
                        int n;
                        if (int.TryParse(line.Substring(9), out n) && n > 0 && n < Steps.Length)
                            window.Dispatcher.Invoke(new Action(() => Stage(n)));
                    } else if (line == "UDL_BUSY") {
                        failure = "本机有进行中或暂停的任务，或正在更新。请等任务完成再重试。";
                    } else if (line.StartsWith("UDL_WARN ")) {
                        warning = line.Substring(9);
                    } else if (line.StartsWith("UDL_URL ")) {
                        Uri url;
                        if (Uri.TryCreate(line.Substring(8), UriKind.Absolute, out url) &&
                            url.Scheme == "http" && url.Host == "127.0.0.1" && url.PathAndQuery == "/setup/")
                            guide = url.AbsoluteUri;
                    } else if (line.StartsWith("UDL_DIR ") && Directory.Exists(line.Substring(8))) {
                        folder = line.Substring(8);
                    }
                }
                process.WaitForExit();
                return process.ExitCode == 0;
            }
        } finally {
            // Only remove the two resources this run extracted.
            try {
                foreach (var name in Bundle.GetManifestResourceNames())
                    if (name == "install.ps1" || name.EndsWith(".whl")) File.Delete(Path.Combine(work, name));
                Directory.Delete(work);
            } catch (IOException) {} catch (UnauthorizedAccessException) {}
        }
    }
}
