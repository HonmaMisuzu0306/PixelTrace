"""Check CEP menu discovery and argument handling without launching AE."""

from contextlib import nullcontext, redirect_stderr, redirect_stdout
import ctypes
from ctypes import wintypes
import importlib.util
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

spec = importlib.util.spec_from_file_location("cep_runner", Path(__file__).resolve().parents[1] / "cep/run.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


@unittest.skipUnless(sys.platform == "win32", "Windows CEP fixture")
class CepRunnerTests(unittest.TestCase):
    def test_frame_link_cleanup_requires_exited_owner_and_matching_file_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            session = root / "session"
            session.mkdir()
            token = "d" * 32
            owner = runner.prepare_frame_links(session, token, 321, root)
            link_dir = Path(owner["directory"])
            source = session / "render.png"
            source.write_bytes(b"fixture frame")
            frame = link_dir / "case-1.png"
            os.link(source, frame)
            info = frame.stat()
            row = {"name": frame.name, "inode": str(info.st_ino), "birthtimeNs": runner.frame_birth_ns(info),
                   "bytes": str(info.st_size)}
            (session / "frame-link-intents.jsonl").write_text(json.dumps(row) + "\n", encoding="utf-8")
            self.assertEqual(runner.cleanup_frame_links(session, token, 321, False, owner, root)["status"], "FAIL")
            unclaimed = link_dir / "other-1.png"
            unclaimed.write_bytes(b"unclaimed")
            self.assertEqual(runner.cleanup_frame_links(session, token, 321, True, owner, root)["status"], "FAIL")
            self.assertTrue(frame.exists())
            unclaimed.unlink()
            self.assertEqual(runner.cleanup_frame_links(session, token, 321, True, owner, root)["status"], "PASS")
            self.assertFalse(link_dir.exists())
            self.assertEqual(source.read_bytes(), b"fixture frame")

    def test_32bit_ae_command_survives_nested_native_menu_lookup(self):
        user = runner.menu_api()
        user.CreateMenu.restype = wintypes.HMENU
        user.CreatePopupMenu.restype = wintypes.HMENU
        user.AppendMenuW.argtypes = (wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR)
        user.DestroyMenu.argtypes = (wintypes.HMENU,)
        menu, window, extensions = user.CreateMenu(), user.CreatePopupMenu(), user.CreatePopupMenu()
        try:
            self.assertTrue(user.AppendMenuW(menu, 0x10, window, "&Window"))
            self.assertTrue(user.AppendMenuW(window, 0x10, extensions, "E&xtensions"))
            self.assertTrue(user.AppendMenuW(extensions, 0, 2, "PixelTrace"))
            self.assertTrue(user.AppendMenuW(extensions, 0, 0x015e0002, "&PixelTrace QA"))
            self.assertEqual(runner.qa_commands(user, menu),
                             [(0x015e0002, ("Window", "Extensions", "PixelTrace QA"))])
        finally:
            user.DestroyMenu(menu)

    def test_help_and_removed_option_exit_before_acquiring_the_runner(self):
        with patch.object(runner, "single_runner") as guard, patch.object(runner, "run") as start:
            with redirect_stderr(StringIO()), redirect_stdout(StringIO()):
                for argv, code in ((["--help"], 0), (["--iterate"], 2), (["--scale", "--timeout", "0"], 2)):
                    with self.assertRaises(SystemExit) as exit_status:
                        runner.main(argv)
                    self.assertEqual(exit_status.exception.code, code)
            guard.assert_not_called()
            start.assert_not_called()

    def test_no_arguments_and_compatibility_flag_select_the_same_entry(self):
        with patch.object(runner, "single_runner", nullcontext), patch.object(runner, "run", return_value=0) as start:
            for argv in ([], ["--normal"]):
                self.assertEqual(runner.main(argv), 0)
            self.assertEqual(start.call_args_list, [call(scale=False, output_root=None, timeout=None)] * 2)
            self.assertEqual(runner.main(["--scale", "--output-root", "runs", "--timeout", "120"]), 0)
            start.assert_called_with(scale=True, output_root=Path("runs"), timeout=120)

    def test_mad_projects_have_serial_sessions_and_preserve_each_result(self):
        projects = [Path("first.aep"), Path("second.aep"), Path("third.aep")]
        argv = ["--phase1", "stress", "mad", "reliability", "--timeout", "123", "--output-root", "runs"]
        for project in projects:
            argv += ["--mad-project", str(project)]
        for codes in ([0, 0, 0], [1, 0, 0], [0, RuntimeError("Close AE before running CEP acceptance"), 1]):
            with self.subTest(codes=codes), patch.object(runner, "single_runner", return_value=nullcontext()) as guard, \
                    patch.object(runner, "run", side_effect=codes) as start, redirect_stdout(StringIO()) as out:
                self.assertEqual(runner.main(argv), int(any(codes)))
                guard.assert_called_once_with()
                self.assertEqual(start.call_args_list, [
                    call(output_root=Path("runs"), timeout=123, phase1=["stress", "mad", "reliability"], mad_projects=[projects[0]]),
                    call(output_root=Path("runs"), timeout=123, phase1=["mad"], mad_projects=[projects[1]]),
                    call(output_root=Path("runs"), timeout=123, phase1=["mad"], mad_projects=[projects[2]]),
                ])
                results = json.loads(out.getvalue())["sessions"]
                self.assertEqual([s["project"] for s in results], list(map(str, projects)))
                self.assertEqual([s["exitCode"] for s in results], [int(bool(code)) for code in codes])
                if isinstance(codes[1], RuntimeError):
                    self.assertIn("Close AE", results[1]["error"])

    def test_multiple_projects_never_launch_over_an_existing_ae(self):
        with patch.object(runner, "single_runner", nullcontext), patch.object(runner, "ae_processes",
                return_value=["AfterFX.exe (PID 100)"]), patch.object(runner, "find_afterfx") as executable, \
                redirect_stdout(StringIO()) as out:
            self.assertEqual(runner.main(["--phase1", "mad", "--mad-project", "a.aep", "--mad-project", "b.aep"]), 1)
            executable.assert_not_called()
            results = json.loads(out.getvalue())["sessions"]
            self.assertEqual(len(results), 2)
            self.assertTrue(all(s["exitCode"] == 1 and "PID 100" in s["error"] for s in results))

    def test_scale_installs_only_the_scale_verifier_and_its_fixture(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            dist = root / "dist"
            dist.mkdir()
            shutil.copytree(runner.ROOT / "CSXS", dist / "CSXS")
            shutil.copyfile(runner.ROOT / "index.html", dist / "index.html")
            for name in ("scale", "cep"):
                suite = root / "tests" / name
                suite.mkdir(parents=True)
                (suite / "verify.js").write_text(name)
            (root / "tests/scale/fixture.jsx").write_text("scale fixture")
            (root / "tests/cep/product.js").write_text("normal product acceptance")
            with patch.object(runner, "HERE", root / "tests/cep"):
                for scale in (True, False):
                    qa = root / ("qa" + str(scale))
                    qa.mkdir()
                    runner.prepare_panel(dist, qa, "test", scale)
                    self.assertEqual((qa / "pixeltrace-verify.js").read_text(), "scale" if scale else "cep")
                    self.assertEqual((qa / "scale-fixture.jsx").is_file(), scale)

    def test_phase1_selects_only_requested_real_suites(self):
        with patch.object(runner, "single_runner", nullcontext), patch.object(runner, "run", return_value=0) as start:
            self.assertEqual(runner.main(["--phase1", "stress", "stress", "mad", "--mad-project", "private.aep"]), 0)
            start.assert_called_once_with(output_root=None, timeout=None, phase1=["stress", "mad"],
                                          mad_projects=[Path("private.aep")])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            qa = root / "private-extension"
            qa.mkdir()
            dist = root / "dist"
            shutil.copytree(runner.ROOT / "CSXS", dist / "CSXS")
            shutil.copyfile(runner.ROOT / "index.html", dist / "index.html")
            runner.prepare_panel(dist, qa, "private", phase1=["reliability"])
            html = (qa / "index.html").read_text("utf-8")
            self.assertLess(html.index("reliability.js"), html.index("pixeltrace-verify.js"))
            self.assertTrue((qa / "reliability.jsx").is_file())
            self.assertFalse((qa / "mad.jsx").exists())
            self.assertFalse((dist / "pixeltrace-verify.js").exists())

    def test_sampler_identifies_descendant_cep_and_keeps_concurrent_working_sets_separate(self):
        def process(pid, parent, name, rss):
            proc = Mock(pid=pid)
            proc.name.return_value = name
            proc.ppid.return_value = parent
            proc.is_running.return_value = True
            proc.memory_info.return_value = SimpleNamespace(rss=rss)
            return proc

        ae = process(100, 1, "AfterFX.exe", 500)
        engine = process(101, 100, "CEPHtmlEngine.exe", 100)
        renderer = process(102, 101, "CEPHtmlEngine.exe", 50)
        other = process(103, 100, "other.exe", 300)
        ae.children.return_value = [engine, renderer, other]
        fake = Mock(NoSuchProcess=ProcessLookupError, AccessDenied=PermissionError)
        fake.Process.return_value = ae
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            (directory / "stage.txt").write_text("1920x1080", encoding="utf-8")
            sampler = runner.MemorySampler(fake, ae.pid, directory)
            row = sampler.sample(123)
            self.assertEqual((row["stage"], row["aeRssBytes"], row["cepRssBytes"]), ("1920x1080", 500, 150))
            self.assertEqual([child["pid"] for child in row["cep"]], [101, 102])
            ae.children.assert_called_once_with(recursive=True)
            fake.process_iter.assert_not_called()
            other.memory_info.assert_not_called()
            ae.children.return_value = []
            renderer.is_running.return_value = False
            self.assertEqual(sampler.sample(456)["cepRssBytes"], 100)
            # A partial read cannot silently become a lower memory measurement.
            engine.memory_info.side_effect = PermissionError()
            self.assertIsNone(sampler.sample(789)["cepRssBytes"])
            engine.memory_info.side_effect = None
            # Verify the actual JSONL writer, timer and summary on the same fixtures.
            sampler.start()
            until = time.monotonic() + 2
            while not sampler.summary["samples"] and time.monotonic() < until:
                time.sleep(0.01)
            summary = sampler.finish()
            self.assertEqual(summary["cepPids"], [101])
            self.assertEqual(summary["samplesWithCep"], len((directory / "memory.jsonl").read_text().splitlines()))
            self.assertEqual(json.loads((directory / "memory-summary.json").read_text())["sampleIntervalMs"], 500)

    def test_pre_menu_close_requires_clean_unique_fixture_and_preserves_other_windows(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(runner, "menu_api") as api, \
                patch.object(runner, "update_owned_windows", return_value=([90], [])) as windows:
            fixture = Path(folder) / "fixture.aep"
            shutil.copyfile(runner.ROOT / "tests/fixtures/PixelTrace.aep", fixture)
            process = SimpleNamespace(pid=123)
            user = api.return_value
            def title(text):
                user.GetWindowTextW.side_effect = lambda hwnd, buf, size: setattr(buf, "value", text)
            for text in ("Adobe After Effects - fixture.aep", f"Adobe After Effects - {fixture} *"):
                title(text)
                self.assertFalse(runner.request_close(process, set(), fixture))
                user.PostMessageW.assert_not_called()
            title(f"Adobe After Effects - {fixture}")
            self.assertTrue(runner.request_close(process, set(), fixture))
            user.PostMessageW.assert_called_once_with(90, 0x10, 0, 0)
            user.PostMessageW.reset_mock()
            windows.return_value = ([90], [91])
            self.assertFalse(runner.request_close(process, set(), fixture))
            windows.return_value = ([90], [])
            fixture.write_bytes(b"modified private fixture")
            self.assertFalse(runner.request_close(process, set(), fixture))
            user.PostMessageW.assert_not_called()


class MadCopyCleanupTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        root = Path(workspace.name)
        self.session = root / "__PIXELTRACE_TMP__phase1-abcdefgh"
        self.original = root / "collected" / "real.aep"
        self.copy = self.session / "mad-copies/0/real.aep"
        self.original.parent.mkdir()
        self.copy.parent.mkdir(parents=True)
        self.original.write_bytes(b"project")
        shutil.copyfile(self.original, self.copy)
        self.entry = self.record(self.original, self.copy)
        rel = Path("(Footage)/sub/image.png")
        self.image = self.original.parent / rel
        self.staged = self.copy.parent / rel
        self.image.parent.mkdir(parents=True)
        self.staged.parent.mkdir(parents=True)
        self.image.write_bytes(b"asset")
        shutil.copyfile(self.image, self.staged)
        self.media = {"rel": str(rel), **self.record(self.image, self.staged)}
        self.manifest = self.session / "mad-media-0.json"
        self.manifest.write_text(json.dumps([self.media]), encoding="utf-8")

    @staticmethod
    def record(original, target):
        return {"original": str(original), "copy": str(target), "bytes": original.stat().st_size,
                "sha256": runner.file_sha256(original)}

    def clean(self, exited=True):
        return runner.cleanup_mad_copies(self.session, [self.entry], owned_pid=123, child_exited=exited)

    def test_only_manifested_copies_removed_after_exit(self):
        fixture = self.session / "fixture.aep"
        fixture.write_bytes(b"evidence")
        self.assertEqual(self.clean(False)["status"], "FAIL")
        self.assertTrue(self.copy.is_file())
        receipt = self.clean()
        self.assertEqual(receipt["status"], "PASS", receipt)
        self.assertEqual(len(receipt["removedFiles"]), 2)
        self.assertFalse((self.session / "mad-copies").exists())
        self.assertEqual(self.original.read_bytes(), b"project")
        self.assertEqual(self.image.read_bytes(), b"asset")
        self.assertEqual(fixture.read_bytes(), b"evidence")
        self.assertEqual(self.clean()["removedFiles"], [])

    def test_modified_source_unknown_file_and_hardlink_fail_before_any_removal(self):
        self.image.write_bytes(b"wrong")
        self.assertIn("Source size or SHA256 mismatch", self.clean()["error"])
        self.assertTrue(self.copy.is_file())
        self.image.write_bytes(b"asset")
        unknown = self.copy.parent / "other.aep"
        unknown.write_bytes(b"private work")
        self.assertIn("Unregistered entry", self.clean()["error"])
        self.assertTrue(self.staged.is_file())
        unknown.unlink()
        self.staged.unlink()
        os.link(self.image, self.staged)
        self.assertIn("identity or SHA256 mismatch", self.clean()["error"])
        self.assertTrue(self.copy.is_file())
        self.assertEqual(self.image.read_bytes(), b"asset")

    def test_out_of_scope_media_paths_and_missing_manifest_keep_all_files(self):
        self.manifest.unlink()
        self.assertIn("Unregistered entry", self.clean()["error"])
        self.media["copy"] = str(self.image)
        self.manifest.write_text(json.dumps([self.media]), encoding="utf-8")
        self.assertIn("Unexpected MAD media mapping", self.clean()["error"])
        self.assertTrue(self.copy.is_file())
        self.assertTrue(self.staged.is_file())
        self.assertEqual(self.image.read_bytes(), b"asset")

    @unittest.skipUnless(sys.platform == "win32", "Windows reparse points")
    def test_junction_into_an_original_collection_is_never_followed(self):
        import _winapi
        top = self.copy.parent / "(Footage)"
        self.staged.unlink()
        self.staged.parent.rmdir()
        top.rmdir()
        _winapi.CreateJunction(str(self.original.parent / "(Footage)"), str(top))
        try:
            self.assertIn("Refusing linked path", self.clean()["error"])
            self.assertTrue(self.copy.is_file())
            self.assertEqual(self.image.read_bytes(), b"asset")
        finally:
            top.rmdir()

    def test_legacy_cleanup_requires_matching_historical_collection_fingerprint(self):
        self.manifest.unlink()
        import hashlib
        actual = hashlib.sha256(f"{self.media['rel']} {self.media['sha256']}".encode()).hexdigest()
        fingerprint = {"count": 1, "bytes": self.media["bytes"], "manifestSHA256": "0" * 64}
        record = {"sourceSHA256": self.entry["sha256"], "title": self.original.name, "sourceMedia": fingerprint}
        history = self.session / "validation.json"
        def verify():
            history.write_text(json.dumps({"suites": {"mad": {"projects": [record]}}}), encoding="utf-8")
            return runner.cleanup_mad_copies(self.session, [self.entry], owned_pid=123, child_exited=True, legacy=True)
        self.assertIn("Historical collection SHA256/count/byte total mismatch", verify()["error"])
        self.assertTrue(self.copy.is_file())
        fingerprint["manifestSHA256"] = actual
        self.staged.unlink()  # The CEP process had already released this copy.
        receipt = verify()
        self.assertEqual(receipt["status"], "PASS", receipt)
        self.assertEqual(len(receipt["previouslyAbsentFiles"]), 1)
        self.assertEqual(len(receipt["removedFiles"]), 1)


if __name__ == "__main__":
    unittest.main()
