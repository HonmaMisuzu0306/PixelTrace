"""Run the PixelTrace fixture in a separate AE process on Windows."""

import argparse
from contextlib import contextmanager
import csv
import ctypes
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
MUTEX_NAME = "Local\\PixelTrace.Phase0.SingleRunner"


@contextmanager
def single_runner():
    # Named kernel objects disappear when their last handle closes, even on crash.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p)
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = (ctypes.c_void_p,)
    ctypes.set_last_error(0)
    handle = kernel.CreateMutexW(None, False, MUTEX_NAME)
    already_open = ctypes.get_last_error() == 183  # ERROR_ALREADY_EXISTS
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if already_open:
            raise RuntimeError("Another PixelTrace fixture runner is active.")
        yield
    finally:
        kernel.CloseHandle(handle)


def ae_processes():
    tasklist = Path(os.environ["SystemRoot"]) / "System32" / "tasklist.exe"
    result = subprocess.run([str(tasklist), "/fo", "csv", "/nh"], capture_output=True,
                            check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    rows = [row for row in csv.reader(result.stdout.decode("mbcs", errors="replace").splitlines())
            if len(row) > 1 and row[1].isdigit()]
    if not rows:
        raise RuntimeError("Cannot verify running processes. AE launch was blocked.")
    return [f"{row[0]} (PID {row[1]})" for row in rows if row[0].lower() in ("afterfx.exe", "afterfx.com")]


def find_afterfx():
    adobe = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Adobe"
    versions = sorted(adobe.glob("Adobe After Effects 20[0-9][0-9]/Support Files/AfterFX.com"))
    if not versions:
        raise RuntimeError("AfterFX.com not found. Specify --afterfx.")
    return versions[-1]


def read_report(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def wait_for(run_dir, stage, timeout):
    deadline = time.monotonic() + timeout
    report = run_dir / (stage + ".json")
    while time.monotonic() < deadline:
        if report.is_file():
            return read_report(report)
        if stage == "stopped":
            errors = list(run_dir.glob("stop_refused.json")) + list(run_dir.glob("startup_error.json"))
        else:
            errors = list(run_dir.glob("startup_error.json")) + list(run_dir.glob("phase_error.json"))
        if errors:
            path = sorted(errors)[-1]
            raise RuntimeError(f"{path.name}: {read_report(path)}")
        time.sleep(0.25)
    raise TimeoutError(f"Timed out waiting for {report.name} after {timeout:g} seconds")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--afterfx", type=Path, help="Full path to AfterFX.com")
    parser.add_argument("--benchmark", action="store_true", help="Also render 10, 30 and 50 layers")
    parser.add_argument("--output-root", type=Path, default=ROOT / "evidence" / "runs",
                        help="Parent directory for new unique run directories")
    parser.add_argument("--timeout", type=int, default=900, help="Maximum seconds per AE stage")
    args = parser.parse_args()
    if sys.platform != "win32":
        parser.error("This fixture launcher requires Windows.")
    if args.timeout < 1:
        parser.error("--timeout must be positive")
    afterfx = (args.afterfx or find_afterfx()).resolve()
    if not afterfx.is_file() or afterfx.name.lower() != "afterfx.com":
        parser.error("--afterfx must be an existing AfterFX.com")
    node = shutil.which("node")
    if not node:
        parser.error("Node.js is required to verify the rendered PNGs")
    # Fail before launching a GUI if node cannot load the TS module or PNG decoder.
    subprocess.run([node, "--input-type=module", "-e",
                    "import 'pngjs'; import './src/features/difference-engine/index.ts'"],
                   cwd=ROOT, check=True)

    try:
        with single_runner():
            running = ae_processes()
            if running:
                raise RuntimeError("AE is already running. Close it before starting the fixture: "
                                   + ", ".join(running))
            return run_fixture(args, afterfx, node)
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        return 1


def run_fixture(args, afterfx, node):
    output_root = args.output_root.resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    prefix = "__PIXELTRACE_TMP__phase0-" + datetime.now().strftime("%Y%m%d-%H%M%S") + "-"
    run_dir = Path(tempfile.mkdtemp(prefix=prefix, dir=output_root))
    marker = run_dir / "launch.marker"
    marker.touch(exist_ok=False)
    print(f"Evidence: {run_dir}", flush=True)
    status = {"status": "FAIL", "afterfx": str(afterfx), "benchmarkRequested": args.benchmark}
    process = None
    ready = False
    problems = []
    try:
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 7  # SW_SHOWMINNOACTIVE
        env = {**os.environ, "PIXELTRACE_PHASE0_RUN": str(run_dir), "PIXELTRACE_PHASE0_DIRECT": "1",
               "PIXELTRACE_BENCHMARK": "1" if args.benchmark else "0"}
        process = subprocess.Popen([str(afterfx), "-m", "-r", str(ROOT / "scripts" / "phase0_probe.jsx")],
                                   cwd=ROOT, env=env,
                                   startupinfo=startup)
        info = wait_for(run_dir, "ready", args.timeout)
        ready = True
        if info.get("fixtureLayers") != 5 or not (run_dir / "fixture.aep").is_file():
            raise RuntimeError("Missing isolated five-layer fixture")
        print(f"AE {info.get('version')} ready. Rendering fixture.", flush=True)
        phase = wait_for(run_dir, "phase", args.timeout)
        if phase["render"]["total"] != 6 or phase["render"]["candidates"] != 5:
            raise RuntimeError("Fixture must render one baseline and five ablations")
        if not phase["originalStateMatch"] or phase["residualTempItems"] or phase["finalQueueItems"]:
            raise RuntimeError("Original-state/cleanup checks failed")
        if not phase["cancelCleanedBaseline"] or not phase["locator"]["selectedByIdentity"]:
            raise RuntimeError("Cancel/locator checks failed")
        # The verifier writes its JSON (including errors), returns nonzero on a failed pixel assertion.
        subprocess.run([node, str(ROOT / "scripts" / "phase0_pixels.mjs"), str(run_dir / "frames"),
                        str(run_dir / "pixels.json")], cwd=ROOT, stdout=subprocess.DEVNULL, check=True)
        print("Fixture and pixel assertions passed.", flush=True)
        if args.benchmark:
            print("Rendering benchmark. 11 + 31 + 51 frames.", flush=True)
            result = wait_for(run_dir, "benchmark", args.timeout)
            for count in (10, 30, 50):
                stats = result["runs"][str(count)]
                if stats["candidates"] != count or stats["total"] != count + 1:
                    raise RuntimeError(f"Incomplete benchmark for {count} layers")
                print(f"{count} layers: {stats['wallMsIncludingEvidenceCopies'] / 1000:.3f} s", flush=True)
    except (Exception, KeyboardInterrupt) as exc:
        problems.append(str(exc) or type(exc).__name__)
    finally:
        if process is not None:
            try:
                # The JSX closes only a project whose path matches this private fixture.
                # Never terminate by PID/name or dispatch a second -r command.
                if ready or (run_dir / "ready.json").is_file():
                    stopped = wait_for(run_dir, "stopped", min(60, args.timeout))
                    if stopped.get("fixtureClosed") is not True:
                        raise RuntimeError("Isolated fixture close was not confirmed")
                    status["fixtureClosed"] = True
                    try:
                        process.wait(timeout=15)
                        status["processExit"] = "normal"
                    except subprocess.TimeoutExpired:
                        # Receipt was published only after closing the private project.
                        # This handle refers to the exact child we created.
                        process.terminate()
                        process.wait(timeout=15)
                        status["processExit"] = "terminated own child after fixture closed"
                    status["launcherPid"] = process.pid
                    status["launcherExitCode"] = process.returncode
                    remaining = ae_processes()
                    deadline = time.monotonic() + 10
                    while remaining and time.monotonic() < deadline:
                        time.sleep(0.5)
                        remaining = ae_processes()
                    if remaining:
                        raise RuntimeError("AE process still active; left untouched: " + ", ".join(remaining))
                    marker.unlink()
                else:
                    problems.append("No ready handshake. Check the isolated instance if it remains open.")
            except (Exception, KeyboardInterrupt) as exc:
                problems.append("Stop: " + (str(exc) or type(exc).__name__))
        else:
            marker.unlink()
        if problems:
            status["errors"] = problems
            for problem in problems:
                print(problem, file=sys.stderr)
        else:
            status["status"] = "PASS"
        (run_dir / "runner.json").write_text(json.dumps(status, indent=2, ensure_ascii=False), encoding="utf-8")
    return int(bool(problems))


if __name__ == "__main__":
    raise SystemExit(main())
