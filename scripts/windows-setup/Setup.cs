using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using System.Xml;
using Microsoft.Win32;

// Per-user, offline installer. All destructive operations stay inside verified
// package directories; the application data locations are never enumerated.
internal sealed class Package
{
    internal readonly string Version, Text;
    internal readonly Dictionary<string, string> Files =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

    internal Package(string text, bool legacy)
    {
        Text = text;
        string[] lines = text.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        Version = legacy ? "0.1.0" : lines.First();
        if (!Regex.IsMatch(Version, @"^\d+\.\d+\.\d+(-(dev|beta)\.\d+)?$"))
            throw new InvalidDataException("无法识别已安装的版本。");
        foreach (string line in lines.Skip(legacy ? 0 : 1))
        {
            if (!Regex.IsMatch(line, @"^[a-f0-9]{64}  [a-zA-Z0-9_@./-]+$"))
                throw new InvalidDataException("文件清单格式错误。");
            string name = line.Substring(66);
            if (name.Split('/').Any(p => p == "" || p == "." || p == ".." || p.EndsWith(".")))
                throw new InvalidDataException("文件清单含无效路径。");
            Files.Add(name, line.Substring(0, 64));
        }
        if (!Files.ContainsKey("CSXS/manifest.xml")) throw new InvalidDataException("缺少扩展清单。");
    }

    internal static int Compare(string left, string right)
    {
        string[] a = left.Split('-'), b = right.Split('-');
        int result = new Version(a[0]).CompareTo(new Version(b[0]));
        if (result != 0) return result;
        if (a.Length != b.Length) return a.Length == 1 ? 1 : -1;
        if (a.Length == 1) return 0;
        string[] ap = a[1].Split('.'), bp = b[1].Split('.');
        if (ap[0] != bp[0]) return ap[0] == "beta" ? 1 : -1;
        return int.Parse(ap[1]).CompareTo(int.Parse(bp[1]));
    }
}

internal sealed class Installer
{
    internal const string Receipt = "pixeltrace.release";
    internal readonly Package Current, Legacy;
    internal readonly string Target;
    readonly string appData, cep, previous, incoming;

    internal Installer()
    {
        Current = new Package(ResourceText("current"), false);
        Legacy = new Package(ResourceText("legacy"), true);
        appData = Path.GetFullPath(Environment.GetEnvironmentVariable("APPDATA"));
        cep = Path.Combine(appData, "Adobe", "CEP");
        Target = Path.Combine(cep, "extensions", "local.pixeltrace.panel");
        previous = Path.Combine(cep, ".pixeltrace-setup-previous");
        incoming = Path.Combine(cep, ".pixeltrace-setup-incoming");
        CheckChain(Target);
    }

    static Stream Resource(string name)
    {
        return Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
    }

    static string ResourceText(string name)
    {
        using (var reader = new StreamReader(Resource(name), Encoding.UTF8)) return reader.ReadToEnd();
    }

    static void CheckChain(string path)
    {
        for (string p = Path.GetFullPath(path); p != null; p = Path.GetDirectoryName(p))
        {
            try
            {
                if ((File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("检测到目录联接或符号链接，请使用本地普通文件夹：" + p);
            }
            catch (FileNotFoundException) {}
            catch (DirectoryNotFoundException) {}
        }
    }

    static string Hash(string path)
    {
        using (var input = File.OpenRead(path))
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }

    // Only children of these three fixed sibling paths can be touched.
    void ConfirmRoot(string root)
    {
        if (root != Target && root != previous && root != incoming)
            throw new IOException("目标目录错误。");
        CheckChain(root);
    }

    Package ReadPackage(string root)
    {
        ConfirmRoot(root);
        string receipt = Path.Combine(root, Receipt);
        CheckChain(receipt);
        if (File.Exists(receipt))
        {
            if (new FileInfo(receipt).Length > 2 * 1024 * 1024) throw new IOException("安装清单过大。");
            var p = new Package(File.ReadAllText(receipt), false);
            if (Package.Compare(p.Version, Current.Version) > 0)
                throw new IOException("检测到更新的版本 " + p.Version + "。请使用相应或更新版本的安装器。");
            if (p.Files.Keys.Any(n => !Current.Files.ContainsKey(n) && !Legacy.Files.ContainsKey(n)))
                throw new IOException("原安装清单含此安装器无法识别的文件，操作已停止。");
            string existingManifest = Path.Combine(root, "CSXS", "manifest.xml");
            CheckChain(existingManifest);
            if (File.Exists(existingManifest))
            {
                var xml = new XmlDocument { XmlResolver = null };
                using (var reader = XmlReader.Create(existingManifest,
                       new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null }))
                    xml.Load(reader);
                if (xml.DocumentElement == null || xml.DocumentElement.GetAttribute("ExtensionBundleId") != "local.pixeltrace"
                    || xml.DocumentElement.GetAttribute("ExtensionBundleVersion") != p.Version.Split('-')[0]
                    || xml.SelectSingleNode("/ExtensionManifest/ExtensionList/Extension[@Id='local.pixeltrace.panel']") == null)
                    throw new IOException("目标扩展的身份与 PixelTrace 安装清单不一致，操作已停止。");
            }
            return p;
        }
        string manifest = Path.Combine(root, "CSXS", "manifest.xml");
        CheckChain(manifest);
        if (File.Exists(manifest) && Hash(manifest) == Legacy.Files["CSXS/manifest.xml"]) return Legacy;
        throw new IOException("目标目录已存在，无法识别为 PixelTrace 安装：" + root);
    }

    internal string InstalledVersion()
    {
        ConfirmRoot(Target);
        return Directory.Exists(Target) ? ReadPackage(Target).Version : "未安装";
    }

    internal static string DebugModeLabel()
    {
        try
        {
            var value = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Adobe\CSXS.12", "PlayerDebugMode", null);
            return value as string == "1" ? "已启用 · 可加载未签名扩展" : "未启用 · 请按安装指南配置或联系管理员";
        }
        catch (System.Security.SecurityException) { return "无法读取 · 请联系管理员确认"; }
        catch (UnauthorizedAccessException) { return "无法读取 · 请联系管理员确认"; }
    }

    void CheckTree(string root, string folder, Package p, bool remove)
    {
        // Keep the ownership record until the other files have been removed so
        // a later invocation can recognize a partially cleaned backup.
        foreach (string path in Directory.GetFileSystemEntries(folder).OrderBy(x =>
            Path.GetFileName(x) == Receipt || (p == Legacy &&
            (Path.GetFileName(x) == "CSXS" || Path.GetFileName(x) == "manifest.xml")) ? 1 : 0))
        {
            CheckChain(path);
            string relative = path.Substring(root.Length + 1).Replace('\\', '/');
            if (Directory.Exists(path))
            {
                if (!p.Files.Keys.Any(n => n.StartsWith(relative + "/", StringComparison.OrdinalIgnoreCase)))
                    throw new IOException("请先将扩展目录内的自有文件夹移至安全位置：" + path);
                CheckTree(root, path, p, remove);
                if (remove) Directory.Delete(path, false);
            }
            else
            {
                string wanted;
                bool valid = relative == Receipt && p != Legacy
                    ? File.ReadAllText(path) == p.Text
                    : p.Files.TryGetValue(relative, out wanted) && Hash(path) == wanted;
                if (!valid) throw new IOException("发现额外或已修改的文件。请先备份并移出，再重试：" + path);
                if (remove) File.Delete(path);
            }
        }
    }

    void Verify(string root, Package p, bool complete)
    {
        ConfirmRoot(root);
        CheckTree(root, root, p, false);
        if (complete && (!File.Exists(Path.Combine(root, Receipt)) ||
            p.Files.Keys.Any(n => !File.Exists(Path.Combine(root, n)))))
            throw new IOException("安装文件不完整。");
    }

    void RemoveOwned(string root, Package p)
    {
        Verify(root, p, false);
        CheckTree(root, root, p, true);
        Directory.Delete(root, false);
    }

    void Stage()
    {
        Directory.CreateDirectory(incoming);
        using (var archive = new ZipArchive(Resource("cep.zip"), ZipArchiveMode.Read))
        {
            foreach (var entry in archive.Entries)
            {
                if (entry.FullName != Receipt && !Current.Files.ContainsKey(entry.FullName))
                    throw new InvalidDataException("安装包内容与清单不一致。");
                string name = Path.Combine(incoming, entry.FullName);
                CheckChain(name);
                Directory.CreateDirectory(Path.GetDirectoryName(name));
                using (var output = new FileStream(name, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                using (var input = entry.Open()) input.CopyTo(output);
            }
        }
        Verify(incoming, Current, true);
    }

    internal string Run(bool install)
    {
        string mutexName = @"Global\PixelTrace.Setup." + WindowsIdentity.GetCurrent().User.Value;
        using (var mutex = new Mutex(false, mutexName))
        {
            try { if (!mutex.WaitOne(0)) throw new IOException("其他 PixelTrace 安装程序正在运行。"); }
            catch (AbandonedMutexException) {} // This instance now owns the abandoned mutex.
            try { return Change(install); }
            finally { mutex.ReleaseMutex(); }
        }
    }

    string Change(bool install)
    {
        ConfirmRoot(Target);
        ConfirmRoot(previous);
        ConfirmRoot(incoming);
        if (String.Equals(appData, Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                          StringComparison.OrdinalIgnoreCase) &&
            Process.GetProcessesByName("AfterFX").Any())
            throw new IOException("请先保存工程并关闭 After Effects，再继续。");

        // Recover a directory swap interrupted between the two atomic renames.
        if (Directory.Exists(previous))
        {
            Package backup = ReadPackage(previous);
            Verify(previous, backup, false);
            if (!Directory.Exists(Target)) Directory.Move(previous, Target);
            else { Verify(Target, ReadPackage(Target), true); RemoveOwned(previous, backup); }
        }
        if (Directory.Exists(incoming)) RemoveOwned(incoming, Current);
        Package old = Directory.Exists(Target) ? ReadPackage(Target) : null;
        if (old != null) Verify(Target, old, false);
        if (!install && old == null) return "此用户尚未安装 PixelTrace。";
        Directory.CreateDirectory(Path.GetDirectoryName(Target));
        try
        {
            if (install) Stage();
            if (old != null) Directory.Move(Target, previous);
            try { if (install) Directory.Move(incoming, Target); }
            catch { if (old != null) Directory.Move(previous, Target); throw; }
            if (old != null) RemoveOwned(previous, old);
        }
        finally
        {
            if (Directory.Exists(incoming)) RemoveOwned(incoming, Current);
        }
        if (!install) return "卸载完成。历史快照、导出文件和工程均已保留。";
        return (old == null ? "安装完成。" : "已从 " + old.Version + " 安装到 " + Current.Version + "。")
            + "\r\n启动 AE，在「窗口 → 扩展 → PixelTrace」打开面板。";
    }
}

internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        try
        {
            var setup = new Installer();
            if (args.Length == 0) { Show(setup); return 0; }
            if (args.Length != 1) throw new ArgumentException("每次仅支持一个操作。");
            if (args[0] == "--status") Console.WriteLine(setup.InstalledVersion() + " | " + setup.Target);
            else if (args[0] == "--install") Console.WriteLine(setup.Run(true));
            else if (args[0] == "--uninstall") Console.WriteLine(setup.Run(false));
            else throw new ArgumentException("支持 --status、--install 或 --uninstall。");
            return 0;
        }
        catch (Exception error)
        {
            if (args.Length == 0) MessageBox.Show(error.Message, "PixelTrace 安装", MessageBoxButtons.OK, MessageBoxIcon.Error);
            else Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    static void Show(Installer setup)
    {
        using (var form = new Form())
        {
            form.Text = "PixelTrace 安装与维护";
            form.Font = new Font("Microsoft YaHei UI", 9);
            form.AutoScaleMode = AutoScaleMode.Dpi;
            form.StartPosition = FormStartPosition.CenterScreen;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false;
            form.ClientSize = new Size(600, 368);
            form.BackColor = Color.FromArgb(28, 32, 33);
            form.ForeColor = Color.FromArgb(238, 239, 234);
            Color muted = Color.FromArgb(181, 185, 180), accent = Color.FromArgb(239, 187, 114);
            form.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            var logo = new PictureBox { Image = form.Icon.ToBitmap(), Location = new Point(26, 28),
                Size = new Size(48, 48), SizeMode = PictureBoxSizeMode.Zoom };
            var heading = new Label { Text = "PixelTrace", Font = new Font("Segoe UI", 22, FontStyle.Bold),
                AutoSize = true, Location = new Point(82, 16) };
            var subtitle = new Label { Text = "A Visual Debugger for After Effects.", ForeColor = muted,
                AutoSize = true, Location = new Point(85, 62) };
            var edition = new Label { Text = "Private Beta    " + setup.Current.Version, ForeColor = accent,
                AutoSize = false, TextAlign = ContentAlignment.MiddleRight,
                Location = new Point(345, 31), Size = new Size(225, 22) };
            string version;
            try { version = setup.InstalledVersion(); } catch (Exception e) { version = e.Message; }
            Action<string, string, int> field = delegate(string label, string value, int y)
            {
                form.Controls.Add(new Label { Text = label, ForeColor = muted, AutoSize = true, Location = new Point(28, y) });
                form.Controls.Add(new Label { Text = value, AutoEllipsis = true, Location = new Point(156, y),
                    Size = new Size(418, 24) });
            };
            field("当前安装", version, 110);
            field("部署位置", @"%APPDATA%\Adobe\CEP\extensions\local.pixeltrace.panel", 143);
            field("已验证宿主", "Windows  ·  After Effects 25.6.4", 176);
            field("CEP 12 开发模式", Installer.DebugModeLabel(), 209);
            var note = new Label { Text = "请保存工程并关闭 AE。安装器只管理当前用户的扩展文件。\r\n升级和卸载都会保留历史分析记录。",
                ForeColor = muted, AutoSize = true, Location = new Point(28, 253) };
            var install = new Button { Text = "安装 / 升级", FlatStyle = FlatStyle.Flat, BackColor = accent,
                ForeColor = Color.FromArgb(26, 26, 22), Location = new Point(449, 315), Size = new Size(124, 33) };
            install.FlatAppearance.BorderSize = 0;
            var uninstall = new Button { Text = "卸载", FlatStyle = FlatStyle.Flat, Location = new Point(331, 315), Size = new Size(104, 33) };
            uninstall.FlatAppearance.BorderColor = Color.FromArgb(82, 89, 88);
            var help = new Button { Text = "加载条件与首次启动", FlatStyle = FlatStyle.Flat,
                Size = new Size(140, 33), Location = new Point(20, 315), ForeColor = muted };
            help.FlatAppearance.BorderSize = 0;
            help.Click += delegate
            {
                MessageBox.Show(form, "1. 本版为未签名 CEP。自用测试机需允许 CEP 12 加载未签名扩展，受管理设备请联系管理员。\r\n\r\n"
                    + "2. 若接受其他未签名扩展也可加载，先记录原值，再用注册表编辑器将当前用户 "
                    + @"HKEY_CURRENT_USER\Software\Adobe\CSXS.12 下的字符串值 PlayerDebugMode 设为 1。"
                    + "测试结束后可恢复原值。安装器只读取此项。\r\n\r\n"
                    + "3. 安装后重启 AE，在「窗口 → 扩展 → PixelTrace」打开面板。"
                    + "若出现文件写入权限提示，在 AE 的脚本和表达式首选项检查脚本写文件权限。\r\n\r\n"
                    + "4. 激活合成，在时间轴选中候选层，然后按面板的首次启动引导操作。",
                    "PixelTrace 加载条件与首次启动", MessageBoxButtons.OK, MessageBoxIcon.Information);
            };
            Action<bool> run = delegate(bool installing)
            {
                if (!installing && MessageBox.Show("卸载当前用户的 PixelTrace 面板？历史记录将保留。",
                    "确认卸载", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
                try { string message = setup.Run(installing); MessageBox.Show(message, "PixelTrace"); form.Close(); }
                catch (Exception error) { MessageBox.Show(error.Message, "操作未完成", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            };
            install.Click += delegate { run(true); };
            uninstall.Click += delegate { run(false); };
            form.Controls.AddRange(new Control[] { logo, heading, subtitle, edition, note, help, install, uninstall });
            Application.Run(form);
        }
    }
}
