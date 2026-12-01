# PixelTrace

**A Visual Debugger for After Effects.**  
**Debug Your Visuals.** 从画面出发，追溯每一层的影响。

在成片里点一个像素，或框出一片异常的高光。PixelTrace 让 After Effects 渲染基准帧，再依次关闭临时副本中的候选图层，用真实像素的变化回答「哪一层影响了这里」。所有渲染、分析、历史和导出均在本机完成。

![PixelTrace 真实分析后的三栏工作台](<docs/images/workspace.png>)

[获取 Windows Private Beta 套件](https://github.com/HonmaMisuzu0306/PixelTrace/releases/download/v0.2.0-beta.1/PixelTrace-0.2.0-beta.1-PrivateBeta.zip) · [单独下载安装器](https://github.com/HonmaMisuzu0306/PixelTrace/releases/download/v0.2.0-beta.1/PixelTrace-0.2.0-beta.1-Setup.exe) · [版本说明](<docs/RELEASE_NOTES.md>)

## 安装与第一次分析

1. 在 Windows 上关闭 AE，解压私测套件，按入门页运行内置安装器。本版是未签名的用户级 CEP 扩展，目标环境为允许 CEP 12 开发扩展的 Windows 11 和 AE 25.6.4 中文版。安装器会检查开发模式；具体安装、升级、卸载及校验方法见[安装说明](<docs/INSTALLATION.md>)。
2. 打开[五层练习工程](<tests/fixtures/PixelTrace.aep>)，进入 **PixelTrace verification**，选中时间轴五层，将播放头移到第 12 帧（0.48 秒）。
3. 从 **窗口 → 扩展 → PixelTrace** 打开面板，刷新并开始分析。点取绿色矩形中心 (78, 97)，默认 5 × 5 选区内 Shape 的平均差异为 **44.5**。点击右侧 Shape 可定位到 AE 原图层。
4. 在「快照与导出」保存当前结果，或给所选图层导出一份内嵌热力图的离线 HTML 报告。[用户手册](<docs/USER_GUIDE.md>)

## 创作工作流

| 场景 | 可以查看的证据 |
| --- | --- |
| 排查 MAD / AMV 某处异常色块、辉光或遮挡 | 像素探针、矩形选区、单层消融前后的分割对比 |
| 检查复杂合成中哪一层影响面积最大 | 局部或全画面的平均差异、变化像素比例、最大差异和差异直方图 |
| 调整效果前后复查 | 保存两份快照，按工程、合成、帧、取样范围及图层 ID 核对可比性，再看指标和排名变化 |
| 与协作者交接 | 本地 HTML、结构化 JSON、CSV、差异图、热力图及原图/消融并排 PNG |

[像素探针](<docs/images/probe.png>) · [影响排名](<docs/images/ranking.png>) · [热力叠加](<docs/images/heatmap.png>) · [原图与消融对比](<docs/images/comparison.png>) · [首启引导](<docs/images/welcome.png>) · [截图数据来源](<docs/images/README.md>)

## 系统要求与已知限制

- Windows 11 x64、AE 25.6.4 中文版、可写的本地用户目录、可用的 8 位直通 RGBA PNG 输出模块。用户安装后可从 AE 使用，无需开发服务器。
- 当前逐一消融合成的顶层候选。零影响仅指这一次有效采样中最大通道差为零；未分析、失败和不确定分别记录。单层影响可能相互重叠。
- 动态表达式、代理、第三方效果和 CEP 面板重开有明确边界。前一阶段的 30 个动态采样中有 16 个正常排名、6 个不确定、8 个 AE 表达式错误。其他 AE 版本及 macOS 尚无本版实机验收。[兼容性记录](<docs/COMPATIBILITY.md>) · [故障排查](<docs/TROUBLESHOOTING.md>)

## 项目与复验

| 位置 | 内容 |
| --- | --- |
| src/panel | React 工作台、CEP 通信、任务生命周期、设置与诊断 |
| src/features | RGBA 差异引擎、快照格式、对比与报告 |
| host/extendscript | AE 工程读取、临时副本、渲染与原图层定位 |
| public/brand 和 CSXS | 品牌原稿、面板图标、CEP 清单 |
| scripts 和 tests | 构建与 Windows 安装器、单测、隔离 AE 验收和真实测试工程 |
| release 和 docs | Private Beta 分发包、手册、发布记录与测试报告 |

开发机使用 Node 24 和 Python 3，源码构建执行 `npm ci`、`npm run build`。测试执行 `npm test` 和 `py -3 -B -m unittest discover -s tests/unit -p "test*.py"`。Windows 安装器使用 `npm run release` 构建。AE 复验方法 · [Beta 验收报告](<docs/PHASE2_REPORT.md>) · [更新记录](<CHANGELOG.md>)

## 反馈

请通过收到安装包的原私测渠道联系维护者，附 AE 版本、复现步骤、预期与实际结果。可在「设置与诊断」预览并生成脱敏诊断包，再自行决定是否分享。[数据与隐私](<docs/PRIVACY.md>) · [常见问题](<docs/FAQ.md>)
