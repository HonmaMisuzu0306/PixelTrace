# PixelTrace 源码包

开发环境使用 Node 24 和 Python 3，Windows 发布还需可用的 .NET Framework C# 编译器。执行 `py -3 -m pip install "pillow>=11.2.1" psutil markdown-it-py` 准备 Python 验收及指南生成依赖。从解压目录执行 `npm ci`、`npm run build`、`npm test` 及 `py -3 -B -m unittest discover -s tests/unit -p "test*.py" -v`。使用 `npm run release` 可生成本版本用户安装器，再执行 `py -3 scripts/beta_kit.py` 可生成离线包。

源码包包括生产面板、品牌、宿主、安装器及测试源代码，三份可分发的 AE 测试工程、Phase 0 真实基准与消融帧、工时测试读取的真实 wallMs 摘录，以及十轮可靠性验收的像素哈希、排名、队列和进度断言所需字段。构建生成的 dist 可直接用于 CEP 开发验证。五层工程的真实 HTML 报告位于 examples/analysis.html。

制作工程验收需另备获授权的 AEP、原素材、字体与效果插件，向测试运行器传入自己的工程副本。发布包未附这些私有资源、历史原始日志和完整内部验收归档。正式复核以各测试脚本的前置条件为准。使用现成安装器及离线入门页请打开同版本 PrivateBeta ZIP。
