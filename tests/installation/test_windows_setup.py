"""Black-box checks of the shipped EXE in disposable per-user CEP trees."""

import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
VERSION = json.loads((ROOT / "package.json").read_text("utf-8"))["version"]
EXE = Path(os.environ.get("PIXELTRACE_TEST_INSTALLER",
                          ROOT / "release" / f"PixelTrace-{VERSION}-Setup.exe"))
DIST = Path(os.environ.get("PIXELTRACE_TEST_DIST", ROOT / "dist"))
LEGACY = ROOT / "scripts/windows-setup/legacy-0.1.0.sha256"


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


@unittest.skipUnless(sys.platform == "win32", "Windows installer")
class WindowsSetup(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pixeltrace-installer-test-")
        self.addCleanup(self.temp.cleanup)
        self.profile = Path(self.temp.name) / "创作者 工作目录"
        self.cep = self.profile / "Adobe/CEP"
        self.target = self.cep / "extensions/local.pixeltrace.panel"
        self.history = self.profile / "PixelTrace/history/test-snapshot.json"
        self.history.parent.mkdir(parents=True)
        self.history.write_bytes(b'{"preserve":"snapshot"}')
        self.source = Path(self.temp.name) / "test-original.aep"
        shutil.copyfile(ROOT / "tests/fixtures/PixelTrace.aep", self.source)
        self.original = sha(self.source)

    def tearDown(self):
        self.assertEqual(self.history.read_bytes(), b'{"preserve":"snapshot"}')
        self.assertEqual(sha(self.source), self.original)

    def invoke(self, action, expect=0):
        command = subprocess.run([str(EXE), "--" + action], capture_output=True,
                                 env=dict(os.environ, APPDATA=str(self.profile)), timeout=30)
        self.assertEqual(command.returncode, expect, (command.stdout, command.stderr))
        return command.stdout

    def assert_payload(self):
        expected = {p.relative_to(DIST):sha(p) for p in DIST.rglob("*") if p.is_file()}
        actual = {p.relative_to(self.target):sha(p) for p in self.target.rglob("*") if p.is_file()
                  and p.name != "pixeltrace.release"}
        self.assertEqual(actual, expected)
        self.assertEqual((self.target / "pixeltrace.release").read_text("utf-8").splitlines()[0], VERSION)

    def test_install_reinstall_missing_file_repair_and_uninstall(self):
        self.invoke("install")
        self.assert_payload()
        self.assertIn(VERSION.encode(), self.invoke("status"))
        self.invoke("install")
        (self.target / "panel.css").unlink()
        self.invoke("install")
        self.assert_payload()
        self.invoke("uninstall")
        self.invoke("uninstall")
        self.assertFalse(self.target.exists())
        self.assertFalse(any(self.cep.glob(".pixeltrace-setup-*")))

    def test_actual_legacy_upgrade(self):
        real = Path(os.environ.get("PIXELTRACE_TEST_LEGACY",
                    Path(os.environ["APPDATA"]) / "Adobe/CEP/extensions/local.pixeltrace.panel"))
        declared = {name:digest for digest, name in (line.split("  ", 1) for line in
                    LEGACY.read_text("utf-8").splitlines())}
        if not real.is_dir() or any(not (real / n).is_file() or sha(real / n) != h
                                     for n, h in declared.items()):
            self.skipTest("No matching 0.1.0 fixture. Supply PIXELTRACE_TEST_LEGACY.")
        # Copy only actual files recognized by the committed 0.1.0 inventory.
        for name in declared:
            (self.target / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(real / name, self.target / name)
        self.assertIn(b"0.1.0", self.invoke("status"))
        self.invoke("install")
        self.assert_payload()
        self.invoke("uninstall")
        self.assertFalse(self.target.exists())

    def test_unknown_files_modified_assets_and_downgrade_are_protected(self):
        self.invoke("install")
        extra = self.target / "user-footage.aep"
        shutil.copyfile(self.source, extra)
        self.invoke("install", 1)
        self.invoke("uninstall", 1)
        self.assertEqual(sha(extra), self.original)
        extra.unlink()
        panel = self.target / "panel.js"
        original = panel.read_bytes()
        panel.write_bytes(b"local edit")
        self.invoke("install", 1)
        self.assertEqual(panel.read_bytes(), b"local edit")
        panel.write_bytes(original)
        receipt = self.target / "pixeltrace.release"
        saved_receipt = receipt.read_bytes()
        manifest = self.target / "CSXS/manifest.xml"
        saved_manifest = manifest.read_bytes()
        old_hash = sha(manifest)
        manifest.write_bytes(saved_manifest.replace(b'ExtensionBundleId="local.pixeltrace"',
                                                    b'ExtensionBundleId="unrelated.extension"'))
        receipt.write_bytes(saved_receipt.replace(old_hash.encode(), sha(manifest).encode()))
        self.invoke("uninstall", 1)
        self.assertTrue(manifest.exists())
        manifest.write_bytes(saved_manifest)
        receipt.write_bytes(saved_receipt.replace(VERSION.encode(), b"99.0.0", 1))
        self.invoke("install", 1)
        self.assertTrue(receipt.read_text("utf-8").startswith("99.0.0"))

    def test_recovers_interrupted_directory_swap(self):
        self.invoke("install")
        self.target.rename(self.cep / ".pixeltrace-setup-previous")
        self.invoke("install")
        self.assert_payload()
        self.assertFalse((self.cep / ".pixeltrace-setup-previous").exists())

    def test_concurrent_install_attempts_leave_one_complete_payload(self):
        env = dict(os.environ, APPDATA=str(self.profile))
        jobs = [subprocess.Popen([str(EXE), "--install"], stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, env=env) for _ in range(2)]
        for job in jobs:
            job.communicate(timeout=30)
        self.assertIn(0, [job.returncode for job in jobs])
        self.assertTrue(all(job.returncode in (0, 1) for job in jobs))
        self.assert_payload()
        self.assertFalse(any(self.cep.glob(".pixeltrace-setup-*")))

    def test_foreign_directory_and_junction_are_untouched(self):
        self.target.mkdir(parents=True)
        keep = self.target / "artist-annotations.txt"
        keep.write_bytes(b"preserve")
        self.invoke("install", 1)
        self.assertEqual(keep.read_bytes(), b"preserve")
        keep.unlink()
        self.target.rmdir()
        outside = self.source.parent / "external"
        outside.mkdir()
        (outside / "notes.txt").write_bytes(b"private")
        # cmd built-in mklink creates a local directory junction without elevation.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(self.target), str(outside)],
                       check=True, capture_output=True)
        try:
            self.invoke("install", 1)
            self.invoke("uninstall", 1)
            self.assertEqual((outside / "notes.txt").read_bytes(), b"private")
        finally:
            self.target.rmdir()  # Remove the junction itself.


if __name__ == "__main__":
    result = unittest.main(verbosity=2, exit=False).result
    if "PIXELTRACE_TEST_INSTALLER" not in os.environ and EXE.is_file():
        output = ROOT / "evidence/phase2/installer/lifecycle.json"
        output.parent.mkdir(parents=True, exist_ok=True)
        report = {"testedUTC":datetime.now(timezone.utc).isoformat(), "version":VERSION,
                  "installerSHA256":sha(EXE), "distFilesCompared":sum(p.is_file() for p in DIST.rglob("*")),
                  "originalAepSHA256":sha(ROOT / "tests/fixtures/PixelTrace.aep"),
                  "tests":result.testsRun, "failureCount":len(result.failures),
                  "errorCount":len(result.errors), "skipped":[str(t) for t, reason in result.skipped],
                  "passed":result.wasSuccessful(), "isolatedUserDirectory":True, "cleanWindowsVM":False}
        output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
