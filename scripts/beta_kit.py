"""Create the offline creator and source ZIPs from an already built, tested release."""

import hashlib
import html
import json
import os
from pathlib import Path
import posixpath
import re
import tempfile
from html.parser import HTMLParser
from urllib.parse import quote, unquote, urlsplit
import zipfile

from markdown_it import MarkdownIt

ROOT = Path(__file__).resolve().parents[1]
RELEASE = ROOT / "release"
VERSION = json.loads((ROOT / "package.json").read_text("utf-8"))["version"]
NAME = f"PixelTrace-{VERSION}"
HOME = "开始使用 PixelTrace.html"
EXE = f"release/{NAME}-Setup.exe"
SAMPLE = "examples/analysis.html"
GUIDES = {
    "docs/INSTALLATION.md": "安装、升级与卸载", "docs/USER_GUIDE.md": "用户手册",
    "docs/TROUBLESHOOTING.md": "故障排查", "docs/FAQ.md": "常见问题", "docs/PRIVACY.md": "本地数据与隐私",
    "docs/COMPATIBILITY.md": "兼容性", "docs/SNAPSHOT_FORMAT.md": "快照格式", "docs/RELEASE_NOTES.md": "Beta 发布说明",
    "docs/RELEASE_CHECKLIST.md": "发布检查表", "docs/PHASE2_REPORT.md": "Beta 验收报告",
    "docs/INSTALLATION_TESTS.md": "安装验收", "CHANGELOG.md": "版本记录",
}
STATIC = ["tests/fixtures/PixelTrace.aep", "docs/schema/analysis-snapshot-v1.json",
          "public/brand/app.png", "public/brand/product.png",
          "evidence/phase2/installer/windows-setup.png", "evidence/phase2/installer/open-in-ae.png"]
SOURCE_DIRS = {
    "CSXS": {".xml"}, "src": {".ts", ".tsx", ".css"}, "scripts": {".py", ".ps1", ".cs", ".jsx", ".js", ".mjs", ".sha256"},
    "host": {".jsx"}, "public": {".png", ".svg", ".ico"}, "vendor": {".js",".md"},
    "tests": {".py", ".jsx", ".js", ".mjs"},
}
LINK = re.compile(r"(!?)\[([^\]\n]+)\]\((?:<([^>]+)>|([^\s)]+))\)")
PRIVATE_PATH = re.compile(r"(?i)(?<![a-z])(?:[a-z]:[\\/](?:users[\\/]|ae项目[\\/]|pixeltrace[\\/])|file:///)")
CSS = """*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;background:#181b1d;color:#ebeeeb;font:16px/1.68 'Segoe UI','Microsoft YaHei',sans-serif}
main{max-width:1000px;margin:auto;padding:28px clamp(16px,4vw,48px) 60px}header{border-bottom:1px solid #414746;margin-bottom:24px;padding-bottom:12px}
h1,h2,h3{line-height:1.25}h1{font-size:clamp(26px,5vw,40px)}h2{margin:30px 0 10px;font-size:22px}a{color:#f0bd79}
img{max-width:100%;height:auto;border-radius:4px}.lead{display:block;width:100%;margin:14px 0 18px}.actions{display:flex;flex-wrap:wrap;gap:10px}
.actions a{border:1px solid #736146;border-radius:4px;padding:6px 12px;text-decoration:none}.actions a:first-child{background:#eaba76;color:#17191a}
pre,code{font-family:Consolas,monospace;background:#242829}pre{padding:12px;overflow:auto}table{border-collapse:collapse;display:block;overflow:auto}th,td{padding:7px 10px;border-bottom:1px solid #4a4e4c;text-align:left}footer{margin-top:18px}"""


def data(name):
    return (ROOT / name).read_bytes()


def newest_example():
    suites = (ROOT / "evidence/phase2/normal", ROOT / "evidence/phase2/final/normal")
    runs = sorted((file for suite in suites for file in suite.glob("*/cep.json")), key=lambda p:p.stat().st_mtime_ns, reverse=True)
    for record in runs:
        report = json.loads(record.read_text("utf-8"))
        if report.get("status") != "PASS" or not report.get("product", {}).get("exports", {}).get("html"):
            continue
        name = report["product"]["exports"]["html"]
        if not re.fullmatch(r"PixelTrace-[0-9a-f]{32}-[0-9a-f]{8}\.html", name):
            raise ValueError("Unexpected report filename")
        return (record.parent / "product/exports" / name).read_bytes()
    # Source archives retain the published, genuine report so the kit can be
    # rebuilt after compiling the installer, before a new host run is available.
    if (ROOT / SAMPLE).is_file():
        return data(SAMPLE)
    raise ValueError("No successful real CEP product report")


def local_target(source, href):
    url = urlsplit(href)
    if url.scheme or url.netloc or not url.path:
        return None
    return posixpath.normpath(posixpath.join(posixpath.dirname(source), unquote(url.path).replace("\\","/")))


def rewrite_markdown(source, text, available, as_html=False):
    def rewrite(m):
        image, label = m.group(1), m.group(2)
        href = m.group(3) or m.group(4)
        target = local_target(source, href)
        if target is None:
            return m.group(0)
        dest = target[:-3] + ".html" if as_html and target.endswith(".md") else target
        if dest not in available:
            # Raw internal evidence and private projects stay on the QA machine.
            # Keep the citation's description without publishing a broken link.
            return label
        relative = posixpath.relpath(dest, posixpath.dirname(source) or ".")
        return f"{image}[{label}](<{relative}>)"
    return LINK.sub(rewrite, text)


def page(title, body, home_href=None):
    back = f'<header><a href="{html.escape(quote(home_href),quote=True)}">PixelTrace · 离线使用指南</a></header>' if home_href else ""
    return (f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{html.escape(title)} · PixelTrace</title><style>{CSS}</style><main>{back}{body}</main></html>').encode("utf-8")


def home():
    links = "".join(f'<li><a href="{key[:-3]}.html">{title}</a></li>' for key,title in GUIDES.items())
    return page("开始使用", f"""<header><strong>PixelTrace {VERSION} · Private Beta</strong><h1>从画面出发，追溯每一层的影响。</h1>
<p>Debug Your Visuals. · A Visual Debugger for After Effects.</p></header>
<p>Windows 11 x64 · After Effects 25.6.4 中文版。先将整个 ZIP 解压到普通文件夹，再使用安装器与练习工程。</p>
<div class="actions"><a href="docs/INSTALLATION.html">查看安装说明</a><a href="{EXE}">Windows 安装器</a><a href="{EXE}.sha256">安装器 SHA-256</a></div>
<h2>第一次分析</h2><ol><li>关闭 AE 并按安装说明完成安装。此私测版依赖当前用户的 CEP 开发加载条件。</li>
<li>用 AE 打开<a href="tests/fixtures/PixelTrace.aep">五层练习工程</a>，激活 PixelTrace verification，选中五层，时间设为第 12 帧（0.48 秒）。</li>
<li>从「窗口 → 扩展」打开 PixelTrace，刷新并开始分析。点取绿色矩形中心附近的 (78, 97)，默认 5 × 5 选区中 Shape 的平均差异为 44.5。</li>
<li>点击排名定位 AE 图层，再在「快照与导出」保存快照或导出报告。</li></ol>
<img class="lead" src="docs/images/workspace.png" alt="PixelTrace 实际工作台与五层练习工程">
<div class="actions"><a href="docs/USER_GUIDE.html">阅读用户手册</a><a href="{SAMPLE}">打开实机导出的示例报告</a></div>
<h2>使用与发布文档</h2><ul>{links}</ul><p><a href="docs/images/gallery.html">查看真实界面截图</a></p>""")


def make_archives():
    static = STATIC + sorted(p.relative_to(ROOT).as_posix() for p in (ROOT / 'docs/images').glob('*.png'))
    common = {name:data(name) for name in static}
    common[SAMPLE] = newest_example()
    report = common[SAMPLE].decode("utf-8")
    if "data:image/png;base64," not in report or "PixelTrace verification" not in report or PRIVATE_PATH.search(report):
        raise ValueError("Unexpected or path-bearing example report")
    kit = {**common, EXE:data(EXE), EXE+".sha256":data(EXE+".sha256"), HOME:home()}
    expected = kit[EXE+".sha256"].decode("ascii").split()
    if expected != [hashlib.sha256(kit[EXE]).hexdigest(), posixpath.basename(EXE)]:
        raise ValueError("Installer checksum mismatch")
    sources = {**common}
    for name in [".gitignore","package.json","package-lock.json","tsconfig.json","vite.config.ts","index.html",
                 "tests/fixtures/PixelTrace-scale.aep","tests/fixtures/PixelTrace-4K-50.aep","evidence/phase0/phase.json"]:
        sources[name] = data(name)
    for directory, extensions in SOURCE_DIRS.items():
        for file in sorted((ROOT / directory).rglob("*")):
            if file.is_file() and file.suffix.lower() in extensions and "__pycache__" not in file.parts:
                sources[file.relative_to(ROOT).as_posix()] = file.read_bytes()
    for p in (ROOT / "evidence/phase0/frames").glob("*.png"):
        sources[p.relative_to(ROOT).as_posix()] = p.read_bytes()
    profile = json.loads(data("evidence/phase1_1/profile.json"))
    timing = {key:{"runs":[{"wallMs":r["wallMs"]} for r in value["runs"]]} for key,value in profile["sizes"].items()}
    sources["evidence/phase1_1/profile.json"] = json.dumps({"sizes":timing},indent=2).encode()
    historical, = (ROOT / "evidence/phase1_1/regression").glob("*/reliability.json")
    frozen = json.loads(historical.read_bytes())
    controls = {k:frozen[k] for k in ("scratchHashBefore","scratchHashAfter","fixtureRemoved","residualDirs")}
    controls["cases"] = {name:{"status":case.get("status")} for name,case in frozen["cases"].items()}
    rounds = []
    for run in frozen["rounds"]:
        row = {k:run[k] for k in ("label","status","errors","pixels","progressSequence","sourceAndQueueMatch",
                                  "queueAfter","tempItemsAfter","newTempDirs","pending","sourcePathResidue")}
        row["analysis"] = {k:run["analysis"][k] for k in ("status","ranking")}
        rounds.append(row)
    controls["rounds"] = rounds
    compact = json.dumps(controls,ensure_ascii=False,indent=2)
    if PRIVATE_PATH.search(compact):
        raise ValueError("Unexpected path in frozen unit-test data")
    sources["evidence/phase1_1/regression/frozen/reliability.json"] = compact.encode()
    sources["SOURCE.md"] = """# PixelTrace 源码包

开发环境使用 Node 24 和 Python 3，Windows 发布还需可用的 .NET Framework C# 编译器。执行 `py -3 -m pip install "pillow>=11.2.1" psutil markdown-it-py` 准备 Python 验收及指南生成依赖。从解压目录执行 `npm ci`、`npm run build`、`npm test` 及 `py -3 -B -m unittest discover -s tests/unit -p "test*.py" -v`。使用 `npm run release` 可生成本版本用户安装器，再执行 `py -3 scripts/beta_kit.py` 可生成离线包。

源码包包括生产面板、品牌、宿主、安装器及测试源代码，三份可分发的 AE 测试工程、Phase 0 真实基准与消融帧、工时测试读取的真实 wallMs 摘录，以及十轮可靠性验收的像素哈希、排名、队列和进度断言所需字段。构建生成的 dist 可直接用于 CEP 开发验证。五层工程的真实 HTML 报告位于 examples/analysis.html。

制作工程验收需另备获授权的 AEP、原素材、字体与效果插件，向测试运行器传入自己的工程副本。发布包未附这些私有资源、历史原始日志和完整内部验收归档。正式复核以各测试脚本的前置条件为准。使用现成安装器及离线入门页请打开同版本 PrivateBeta ZIP。
""".encode()
    md = MarkdownIt("commonmark",{"html":False}).enable("table")
    # Production docs may cite internal reports. Preserve headings and text while
    # publishing only allowlisted content and resolvable local references.
    source_docs = set(GUIDES) | {"README.md","docs/DESIGN_SYSTEM.md","docs/images/README.md"}
    for name in source_docs:
        if not (ROOT/name).is_file():
            raise FileNotFoundError("Required release document: " + name)
    available_src = sources.keys() | source_docs
    for name in sorted(source_docs):
        text = (ROOT/name).read_text("utf-8")
        sources[name] = rewrite_markdown(name,text,available_src).encode()
    guide_html = {name[:-3]+".html" for name in GUIDES}
    gallery = "docs/images/gallery.html"
    available_kit = kit.keys() | guide_html | {gallery}
    for name,title in GUIDES.items():
        text = (ROOT/name).read_text("utf-8")
        text = rewrite_markdown(name,text,available_kit,True)
        kit[name[:-3]+".html"] = page(title,md.render(text),posixpath.relpath(HOME,posixpath.dirname(name) or "."))
    gallery_txt = rewrite_markdown("docs/images/README.md",(ROOT/"docs/images/README.md").read_text("utf-8"),available_kit,True)
    kit[gallery] = page("界面截图",md.render(gallery_txt),"../../"+HOME)
    return kit,sources


class References(HTMLParser):
    def __init__(self):
        super().__init__()
        self.refs = []

    def handle_starttag(self, tag, attrs):
        self.refs.extend(value for key,value in attrs if key in ("src","href") and value)


def verify(directory, expected, creator):
    actual = {f.relative_to(directory).as_posix() for f in directory.rglob("*") if f.is_file()}
    if actual != expected.keys():
        raise ValueError("ZIP manifest differs from allowlist")
    for name in actual:
        raw = (directory/name).read_bytes()
        if raw != expected[name]:
            raise ValueError("Archive content mismatch: " + name)
        if name.endswith((".md",".html")):
            text = raw.decode("utf-8")
            if PRIVATE_PATH.search(text):
                raise ValueError("Private absolute path in " + name)
            if name.endswith(".html"):
                parser = References()
                parser.feed(text)
                refs = parser.refs
            else:
                refs = [m.group(3) or m.group(4) for m in LINK.finditer(text)]
            for ref in refs:
                if ref.startswith("data:") or urlsplit(ref).scheme in ("https","http"):
                    continue
                target = local_target(name,ref)
                # The production HTML source is a Vite template. These two
                # bundled files are verified in dist and in the installer.
                if not creator and name == "index.html" and target in ("panel.js","panel.css"):
                    continue
                if target and target not in expected and not any(n.startswith(target.rstrip("/")+"/") for n in actual):
                    raise ValueError(f"Broken local link in {name}: {ref}")
    allowed_aep = {"tests/fixtures/PixelTrace.aep"}
    if not creator:
        allowed_aep.update(["tests/fixtures/PixelTrace-scale.aep","tests/fixtures/PixelTrace-4K-50.aep"])
    if {n for n in actual if n.lower().endswith(".aep")} != allowed_aep:
        raise ValueError("Unapproved AE project in archive")


def main():
    kit,sources = make_archives()
    RELEASE.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".pixeltrace-kit-",dir=RELEASE) as tmp:
        stage = Path(tmp)
        outputs = []
        for suffix,entries in [("PrivateBeta",kit),("Source",sources)]:
            path = stage / f"{NAME}-{suffix}.zip"
            with zipfile.ZipFile(path,"w",zipfile.ZIP_DEFLATED,compresslevel=7) as output:
                for name,raw in sorted(entries.items()):
                    info = zipfile.ZipInfo(name,(1980,1,1,0,0,0))
                    info.external_attr = 0o100644 << 16
                    output.writestr(info,raw,compress_type=zipfile.ZIP_DEFLATED,compresslevel=7)
            with zipfile.ZipFile(path) as archive:
                archive.extractall(stage/suffix)
            verify(stage/suffix,entries,suffix=="PrivateBeta")
            outputs.append(path)
        for path in outputs:
            os.replace(path, RELEASE/path.name)
            print(f"{path.name}: {(RELEASE/path.name).stat().st_size:,} bytes (extracted and verified)")


if __name__ == "__main__":
    main()
