# 在 Windows 安装 PixelTrace

下载 PixelTrace 0.2.0-beta.1 Windows 安装器。这个文件包含完整 CEP 面板，可离线安装。保留安装器，日后可用它修复或卸载。测试对象是 Windows 11 x64 和 After Effects 25.6.4 中文版。安装后的使用方法见[用户手册](<USER_GUIDE.md>)。

## 安装前

1. 从发送方提供的可信渠道获取安装器和同版本 SHA-256 校验文件。可在 PowerShell 运行 `Get-FileHash .\PixelTrace-0.2.0-beta.1-Setup.exe`，核对哈希。安装器没有 Windows 发布者签名。请按组织的软件安装要求确认来源。
2. 保存工程并关闭 AE。安装器使用 Windows 的 .NET Framework 4.x、当前账户的扩展目录和普通用户权限。面板随包提供 React、pngjs 和 Adobe CSInterface，安装后可直接从 AE 打开。
3. 确认当前用户允许 CEP 12 加载未签名扩展。安装窗口会显示这一项。此版本使用未签名的 CEP 开发分发方式；Adobe 商店及正式签名 ZXP 属于后续发布渠道。
4. 若显示「未启用」，请先确认你或管理员接受本账户的其他未签名 CEP 扩展也可能被加载。对允许使用开发模式的私人测试机，可在 Windows 注册表编辑器中记下原值，在 `HKEY_CURRENT_USER\Software\Adobe\CSXS.12` 中将字符串值 `PlayerDebugMode` 设置为 `1`。保留原值，以便结束测试后恢复。受管理的设备请由管理员决定。安装器只读取这项设置。[Adobe CEP 12 官方手册](https://github.com/Adobe-CEP/CEP-Resources/blob/master/CEP_12.x/Documentation/CEP%2012%20HTML%20Extension%20Cookbook.md)

## 安装和首次启动

1. 双击安装器，查看「当前安装」及部署位置。左下角「加载条件与首次启动」提供离线帮助。准备好后点击「安装 / 升级」。
2. 看到「安装完成」后启动 AE。在「窗口 → 扩展 → PixelTrace」打开面板，部分环境将菜单显示为「扩展（旧版）」。
3. 按需在 AE 的「编辑 → 首选项 → 脚本和表达式」允许脚本写入文件。首次使用可先打开一份工程副本，激活合成，按面板的步骤检查环境并开始分析。

![Windows 安装器的首次安装窗口](<../evidence/phase2/installer/windows-setup.png>)

![安装完成后的真实启动指引](<../evidence/phase2/installer/open-in-ae.png>)

若菜单里找不到面板，先完全退出并重启 AE，再检查安装器显示的开发模式、AE 版本及安装目标。菜单故障与打开面板后的通信故障有不同的排查步骤，见[故障排查](<TROUBLESHOOTING.md>)。

## 升级、修复和卸载

- **升级**。关闭 AE，打开新版本的安装器并点击「安装 / 升级」。本版可识别实测的 0.1.0 开发版本与本版安装清单。程序先在同一磁盘暂存并校验新的扩展文件，再切换目录。较旧的安装器遇到较新的已安装版本会提醒使用对应版本。
- **修复**。再次运行相同版本安装器可以补全丢失的运行文件。发现修改过的文件、额外素材、不明目录或目录联接时，它会提示具体位置并停止。请先确认文件归属，将需要保留的内容备份并移出扩展目录，再重试。无法识别的旧开发构建请先手动备份其完整目录，再安装新版本。
- **卸载**。关闭 AE，打开同一安装器，点击「卸载」，确认后重启 AE。程序检查文件所有权，仅移除本产品的运行文件。现有历史快照、缓存、导出报告和工程保留在各自位置。快照可在卸载前通过「历史记录」逐份确认删除。
- **恢复开发模式**。测试结束后，若没有其他扩展需要此设置，可按先前记录恢复 `PlayerDebugMode`。安装和卸载均由用户自行决定是否配合调整这一项。AE 首选项同样由用户管理。

## 目录与版本

| 内容 | 位置 |
| --- | --- |
| 当前用户 CEP 扩展 | `%APPDATA%\Adobe\CEP\extensions\local.pixeltrace.panel` |
| 安装和切换中的暂存目录 | `%APPDATA%\Adobe\CEP\.pixeltrace-setup-incoming`、`.pixeltrace-setup-previous` |
| 用户数据 | 见面板「设置」中的实际路径。请将自有文件和快照保存在 CEP 扩展目录之外 |

安装器不需要写入 Adobe 程序目录。manifest 中的 AEFT 范围为 `[22.0,26.99]`，CEP 最低声明为 11。已核实的宿主是 AE 25.6.4，CEPHtmlEngine 12.0.1。其他组合见[兼容性记录](<COMPATIBILITY.md>)。

版本采用 `主版本.次版本.修订号`。开发构建带 `-dev.N` 后缀，测试版带 `-beta.N`，正式发布使用纯数字。CEP 的 bundle 与 panel 版本字段使用数字 `0.2.0`，面板、安装器和安装清单记录完整的 `0.2.0-beta.1`。本机没有用于此产品正式发布的签名证书，未建立经独立普通账户验证的签名 ZXP 分发链。

## 从源码重建

Windows 开发机使用 Node、Python 3 和 Windows .NET Framework C# 编译器。仓库根目录执行以下命令。已有依赖时可从第二行开始。

```powershell
npm ci
npm run release
py -3 -B tests/installation/test_windows_setup.py
py -3 -B tests/installation/installer_gui.py
```

`release` 内的单个 EXE 内嵌生产 `dist`，旁边的校验文件对应此次具体构建。开发者可用 `scripts/install.ps1 -Action status` 查看当前用户的扩展版本，或用同一脚本的 `install`、`uninstall` 操作。日常使用直接双击 EXE 即可。[安装、升级和 AE 冷启动验收](<INSTALLATION_TESTS.md>)
