"""Build the current-user Windows setup EXE from a finished production dist."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from xml.etree import ElementTree
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
SOURCES = ROOT / "scripts/windows-setup"
RECEIPT = "pixeltrace.release"


def inventory(dist, version):
    manifest = ElementTree.parse(dist / "CSXS/manifest.xml").getroot()
    numeric = version.split("-")[0]
    if (manifest.get("ExtensionBundleId") != "local.pixeltrace"
            or manifest.get("ExtensionBundleVersion") != numeric
            or manifest.find("ExtensionList/Extension").get("Version") != numeric):
        raise ValueError("CEP manifest and package version differ; rebuild dist first")
    required = ["index.html", "panel.js", "panel.css", "frame-worker.js",
                "host/extendscript/pixeltrace.jsx", "vendor/CSInterface.js",
                "node_modules/pngjs/lib/png.js"]
    required.extend(icon.text.lstrip("./") for icon in manifest.findall(".//Icons/Icon"))
    if any(not (dist / name).is_file() for name in required):
        raise ValueError("Missing runtime file or brand asset in dist")
    files = sorted((p for p in dist.rglob("*") if p.is_file()), key=lambda p:p.as_posix())
    # Vite's production output only. Never silently embed a test project or private evidence.
    roots = {"brand", "CSXS", "licenses", "node_modules", "host", "vendor",
             "index.html", "panel.js", "panel.css", "frame-worker.js"}
    allowed_suffixes = {".js", ".jsx", ".json", ".html", ".css", ".xml", ".txt", ".md",
                        ".png", ".svg", ".ico"}
    receipt = [version]
    for file in files:
        rel = file.relative_to(dist)
        if (rel.parts[0] not in roots or (file.suffix.lower() not in allowed_suffixes
                and rel.as_posix() != "node_modules/pngjs/LICENSE") or
                any(part.startswith(".") for part in rel.parts)):
            raise ValueError(f"Unexpected distribution file: {rel}")
        receipt.append(f"{hashlib.sha256(file.read_bytes()).hexdigest()}  {rel.as_posix()}")
    return files, "\n".join(receipt) + "\n"


def build(dist, output, version):
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-(?:beta|dev)\.\d+)?", version):
        raise ValueError("Use major.minor.patch, optionally followed by -beta.N or -dev.N")
    csc = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    files, receipt = inventory(dist, version)
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output, prefix=".build-") as stage:
        stage = Path(stage)
        zip_file = stage / "cep.zip"
        with ZipFile(zip_file, "w", compression=ZIP_DEFLATED) as archive:
            for file in files:
                archive.write(file, file.relative_to(dist).as_posix())
            archive.writestr(RECEIPT, receipt)
        (stage / "receipt.txt").write_bytes(receipt.encode("utf-8"))
        result = stage / f"PixelTrace-{version}-Setup.exe"
        assembly_info = stage / "version.cs"
        assembly_info.write_text(
            'using System.Reflection;\n[assembly: AssemblyTitle("PixelTrace Setup")]\n'
            '[assembly: AssemblyProduct("PixelTrace")]\n'
            f'[assembly: AssemblyVersion("{version.split("-")[0]}.0")]\n'
            f'[assembly: AssemblyInformationalVersion("{version}")]\n', encoding="utf-8")
        icon = dist / "brand/app.ico"
        subprocess.run([str(csc), "/nologo", "/target:winexe", "/optimize+", "/codepage:65001",
                        "/r:System.IO.Compression.dll", "/r:System.Windows.Forms.dll",
                        "/r:System.Drawing.dll", "/r:System.Xml.dll",
                        f"/resource:{zip_file},cep.zip", f"/resource:{stage/'receipt.txt'},current",
                        f"/resource:{SOURCES/'legacy-0.1.0.sha256'},legacy",
                        *([f"/win32icon:{icon}"] if icon.is_file() else []),
                        f"/out:{result}", str(assembly_info), str(SOURCES / "Setup.cs")], check=True)
        digest = hashlib.sha256(result.read_bytes()).hexdigest()
        checksum = stage / (result.name + ".sha256")
        checksum.write_text(f"{digest}  {result.name}\n", encoding="ascii")
        result.replace(output / result.name)
        checksum.replace(output / checksum.name)
    return output / result.name


if __name__ == "__main__":
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    print(build(ROOT / "dist", ROOT / "release", version))
