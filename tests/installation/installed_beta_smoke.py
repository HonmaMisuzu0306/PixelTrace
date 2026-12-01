"""Cold-open the exact setup payload, leaving the regular per-user deployment intact."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/cep"))
import installed_smoke as smoke


def fingerprints(folder):
    if not folder.exists():
        return {}
    if folder.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise RuntimeError("An extension root is a link")
    result = {}
    for path in folder.rglob("*"):
        if path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise RuntimeError("An extension contains linked resources")
        if path.is_file():
            result[path.relative_to(folder).as_posix()] = smoke.file_sha256(path)
    return result


def run():
    version = json.loads((ROOT / "package.json").read_text("utf-8"))["version"]
    exe = ROOT / f"release/PixelTrace-{version}-Setup.exe"
    manifest_version = version.split("-")[0]
    original = smoke.EXTENSION
    if smoke.ae_processes() or any(original.parent.glob("pixeltrace-beta-check-*")):
        raise RuntimeError("Existing AE or another staged beta host check. Inspect it before running.")
    old = fingerprints(original)
    if original.exists():
        from xml.etree import ElementTree
        installed = ElementTree.parse(original / "CSXS/manifest.xml").getroot().get("ExtensionBundleVersion")
        if tuple(map(int, installed.split("."))) >= tuple(map(int, manifest_version.split("."))):
            raise RuntimeError("Regular installed version could mask the staged product. Use the ordinary installed smoke.")
    with tempfile.TemporaryDirectory(prefix="pixeltrace-beta-activation-") as profile:
        env = dict(os.environ, APPDATA=profile)
        subprocess.run([str(exe), "--install"], env=env, check=True, capture_output=True)
        payload = Path(profile) / "Adobe/CEP/extensions/local.pixeltrace.panel"
        files = fingerprints(payload)
        if not files or (payload / "pixeltrace.release").read_text("utf-8").splitlines()[0] != version:
            raise RuntimeError("Unexpected installer payload")
        name = "pixeltrace-beta-check-" + uuid.uuid4().hex
        staged = original.parent.resolve() / name
        if staged.exists():
            raise FileExistsError(staged)
        original.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=original.parent.parent, prefix=".pixeltrace-load-check-") as pending:
            ready = Path(pending) / "extension"
            shutil.copytree(payload, ready)
            if fingerprints(ready) != files:
                raise RuntimeError("Installer output changed during copy")
            ready.rename(staged)
        output = ROOT / "evidence/phase2/installed-smoke"
        output.mkdir(parents=True, exist_ok=True)
        status = 1
        try:
            if fingerprints(staged) != files:
                raise RuntimeError("Installer output changed during staging")
            status = smoke.run(staged, output, version)
        finally:
            if smoke.ae_processes():
                raise RuntimeError("AE still owns the staged files. Close the identified test instance before cleanup.")
            if staged.resolve() != original.parent.resolve() / name or fingerprints(staged) != files:
                raise RuntimeError("Staged extension identity changed; preserving it for inspection")
            shutil.rmtree(staged)
            if fingerprints(original) != old:
                raise RuntimeError("Original installation differs after smoke test")
            subprocess.run([str(exe), "--uninstall"], env=env, check=True, capture_output=True)
        summary = {"status":"PASS" if status == 0 else "FAIL", "version":version, "setupSHA256":smoke.file_sha256(exe),
                   "payloadFiles":len(files), "productionPayloadStagedUnchanged":True,
                   "originalInstallFilesUnchanged":len(old), "testPanelRemoved":not staged.exists(),
                   "temporaryProfileUninstalled":not payload.exists(), "cleanWindowsVM":False}
        (output / "setup-smoke.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        return status


if __name__ == "__main__":
    with smoke.single_runner():
        raise SystemExit(run())
