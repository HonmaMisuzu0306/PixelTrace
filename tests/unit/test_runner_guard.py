"""Check the Windows fixture launcher without starting After Effects."""

from pathlib import Path
from contextlib import nullcontext
import subprocess
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import phase0_run as runner


@unittest.skipUnless(sys.platform == "win32", "Windows process guard")
class RunnerGuardTests(unittest.TestCase):
    def test_mutex_blocks_an_independent_python_process_and_releases(self):
        name = "Local\\PixelTrace.Test." + uuid4().hex
        command = [sys.executable, "-B", str(Path(__file__).resolve()), "--acquire", name]
        with patch.object(runner, "MUTEX_NAME", name):
            with runner.single_runner():
                self.assertEqual(subprocess.run(command, timeout=10).returncode, 23)
            self.assertEqual(subprocess.run(command, timeout=10).returncode, 0)

    def test_either_ae_executable_blocks_the_launcher(self):
        for image in ("AfterFX.exe", "AfterFX.com"):
            with self.subTest(image=image), patch.object(sys, "argv", ["phase0_run.py"]), \
                    patch.object(runner, "find_afterfx", return_value=Path("AfterFX.com")), \
                    patch.object(Path, "is_file", return_value=True), \
                    patch.object(runner.shutil, "which", return_value="node"), \
                    patch.object(runner.subprocess, "run"), \
                    patch.object(runner, "single_runner", nullcontext), \
                    patch.object(runner, "ae_processes", return_value=[image]), \
                    patch.object(runner, "run_fixture") as start:
                self.assertEqual(runner.main(), 1)
                start.assert_not_called()

    def test_process_inventory_rejects_an_unreadable_listing(self):
        result = subprocess.CompletedProcess([], 0, stdout=b"no process data")
        with patch.object(runner.subprocess, "run", return_value=result), self.assertRaises(RuntimeError):
            runner.ae_processes()


if __name__ == "__main__" and "--acquire" in sys.argv:
    runner.MUTEX_NAME = sys.argv[-1]
    try:
        with runner.single_runner():
            pass
    except RuntimeError:
        raise SystemExit(23)
elif __name__ == "__main__":
    unittest.main()
