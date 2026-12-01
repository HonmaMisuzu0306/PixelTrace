"""Cold-open the installed PixelTrace panel and verify its own read-only startup trace."""

import ctypes
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import time
from urllib.parse import unquote
from xml.etree import ElementTree

from desktop_launch import DesktopProcess
from run import (ROOT, ae_processes, background_desktop, file_sha256, find_afterfx, menu_api,
                 open_normal_panel, request_close, single_runner, update_owned_windows)


APPDATA = Path(os.environ["APPDATA"])
EXTENSION = APPDATA / "Adobe/CEP/extensions/local.pixeltrace.panel"
TRACES = APPDATA / "PixelTrace/traces"
FIXTURE = ROOT / "tests/fixtures/PixelTrace.aep"


def trace_files():
    return {p for p in TRACES.glob("p-*.jsonl") if re.fullmatch(r"p-[0-9a-f]{24}-(panel|host)\.jsonl", p.name)}


def rows(path):
    if not path.is_file():
        return []
    # A final line still being appended by AE/CEP will be complete on the next poll.
    complete = path.read_bytes().rpartition(b"\n")[0]
    return [json.loads(line.decode("utf-8-sig")) for line in complete.splitlines() if line.strip()]


def evidence(files, expected_version=None):
    for p in files:
        if not p.name.endswith("-panel.jsonl"):
            continue
        panel_id = p.name[:-len("-panel.jsonl")]
        host = TRACES / (panel_id + "-host.jsonl")
        panel_rows, host_rows = rows(p), rows(host) if host in files else []
        pairs = {}
        for r in panel_rows:
            if r["taskId"] != panel_id or r["event"] != "request.sent" or r["method"] not in ("hello","pending","inspect"):
                continue
            key, method = r["requestId"], r["method"]
            client = [e for e in panel_rows if e["requestId"] == key and e["method"] == method]
            server = [e for e in host_rows if e["requestId"] == key and e["method"] == method and e["taskId"] == panel_id]
            reply = next((e for e in server if e["event"] == "host.returned"), None)
            terminal = next((e for e in client if e["event"] in ("promise.resolved","promise.rejected")), None)
            if (reply and terminal and any(e["event"] == "host.started" for e in server)
                    and any(e["event"] == "cep.callback" for e in client)):
                pairs[method] = {"requestId":key, "hostState":reply["state"], "promise":terminal["event"], "error":reply["error"]}
        loaded = next((e for e in panel_rows if e["event"] == "product.loaded"
                       and e["state"] == expected_version), None)
        if (set(pairs) == {"hello","pending","inspect"} and any(e["event"] == "host.connected" for e in panel_rows)
                and (expected_version is None or loaded)):
            return {"panelId":panel_id, "requests":pairs, "productVersion":loaded["state"] if loaded else None}
    return None


def wait_for(test, process, label, seconds=60):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if process.poll() is not None:
            raise RuntimeError(f"AE exited before {label}: {process.returncode}")
        value = test()
        if value:
            return value
        time.sleep(0.2)
    raise TimeoutError(label)


def loaded(process, fixture, restored, user):
    windows, dialogs = update_owned_windows(process.pid, restored)
    if len(windows) != 1 or dialogs:
        return False
    title = ctypes.create_unicode_buffer(32768)
    user.GetWindowTextW(windows[0], title, len(title))
    return "*" not in title.value and title.value.rstrip().casefold().endswith(str(fixture).casefold())


def loaded_extension_process(ae_pid, extension, seen):
    import psutil
    expected = extension.resolve()
    for child in psutil.Process(ae_pid).children(recursive=True):
        try:
            if child.name().lower() != "cephtmlengine.exe":
                continue
            args = child.cmdline()
            norm = [unquote(arg).replace("\\", "/").lower() for arg in args]
            expected_text = expected.as_posix().lower()
            product = "--params_extensionid=local.pixeltrace.panel" in norm
            matches = [a for a in norm if expected_text in a]
            parent = child.parent()
            parent_matches = (parent is not None and parent.name().lower() == "cephtmlengine.exe"
                              and any(expected_text in unquote(a).replace("\\", "/").lower()
                                      for a in parent.cmdline()))
            if product or matches or parent_matches:
                seen[str(child.pid)] = {"productionId":product, "matchingArgs":[a.split("=", 1)[0] if a.startswith("--")
                    else "path" for a in matches], "parentContainsInstallerPath":parent_matches,
                    "moduleDirLeaf":next((Path(a.split("=",1)[1].strip('"')).name
                        for a in args if a.startswith("--node-module-dir=")), None)}
            if product and (matches or parent_matches):
                return {"cepPid":child.pid, "extensionId":"local.pixeltrace.panel",
                        "runtimeArgumentsMatchInstallerPath":True, "source":seen[str(child.pid)]}
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return None


def run(extension=EXTENSION, output=None, expected_version=None):
    if ae_processes() or any(EXTENSION.parent.glob("local.pixeltrace.qa.*")):
        raise RuntimeError("Cold installed-panel smoke requires idle AE and no QA extension installed")
    manifest = extension / "CSXS/manifest.xml"
    dispatch = ElementTree.parse(manifest).find("DispatchInfoList/Extension[@Id='local.pixeltrace.panel']")
    if dispatch is None or not (title := dispatch.findtext("DispatchInfo/UI/Menu")):
        raise RuntimeError("Registered installed panel menu unavailable")
    output = output or ROOT / "evidence/phase1_1/installed-smoke"
    output.mkdir(parents=True, exist_ok=True)
    session = Path(tempfile.mkdtemp(prefix="cold-", dir=output))
    fixture = session / "fixture.aep"
    shutil.copyfile(FIXTURE, fixture)
    before = trace_files()
    result = {"status":"FAIL", "errors":[], "extension":str(extension), "menuTitle":title,
              "installedSHA256":{n:file_sha256(extension / n) for n in ("CSXS/manifest.xml","panel.js","host/extendscript/pixeltrace.jsx")},
              "fixtureOriginalSHA256":file_sha256(FIXTURE)}
    restored = set()
    try:
        with background_desktop() as desk:
            result["desktop"] = desk
            if ae_processes() or file_sha256(fixture) != result["fixtureOriginalSHA256"]:
                raise RuntimeError("AE inventory or fixture changed before launch")
            env = {k:v for k,v in os.environ.items() if not k.startswith("PIXELTRACE_")}
            args = [str(fixture)]
            if expected_version:
                env["PIXELTRACE_SETUP_CHECK_DIR"] = str(session)
                (session / "activate.marker").write_text("private fixture only", encoding="ascii")
            child = DesktopProcess([str(find_afterfx().with_suffix(".exe")), *args], desk, env, ROOT)
            result["pid"] = child.pid
            try:
                user = menu_api()
                user.GetWindowTextW.argtypes = (w.HWND, w.LPWSTR, ctypes.c_int)
                wait_for(lambda: loaded(child, fixture, restored, user), child, "private AEP title", 90)
                if expected_version:
                    inventory = ae_processes()
                    if len(inventory) != 1 or not inventory[0].endswith("(PID " + str(child.pid) + ")"):
                        raise RuntimeError("Private AEP instance is not the only AE process")
                    # Standard -r dispatch to the already-running GUI. Its script
                    # checks the exact private project, never opens or saves a file.
                    opener = DesktopProcess([str(find_afterfx().with_suffix(".exe")), "-r",
                        str(ROOT / "tests/installation/activate_fixture.jsx")], desk, env, ROOT)
                    if opener.wait(60) != 0:
                        raise RuntimeError("Could not activate the private composition")
                    activated = session / "activate-result.txt"
                    wait_for(activated.is_file, child, "private composition activation", 30)
                    result["fixtureActivation"] = activated.read_text("utf-8-sig")
                    if result["fixtureActivation"] != "active: PixelTrace verification":
                        raise RuntimeError(result["fixtureActivation"])
                result["menu"] = open_normal_panel(session, child, restored, menu_title=title)
                result["startup"] = wait_for(lambda: evidence(trace_files() - before, expected_version),
                                             child, "new installed panel version and host startup logs")
                if expected_version:
                    result["cepInventory"] = {}
                    result["runtime"] = wait_for(lambda: loaded_extension_process(child.pid, extension, result["cepInventory"]),
                                                 child, "CEP child using exact installer payload path", 20)
            finally:
                if child.poll() is None:
                    if not request_close(child, restored, fixture):
                        raise RuntimeError("Refused WM_CLOSE: private project title, open dialogs or unchanged fixture check failed")
                    result["closeRequest"] = "WM_CLOSE on unchanged private AEP"
                    child.wait(timeout=45)
                result["exitCode"] = child.returncode
    except Exception as exc:
        result["errors"].append(str(exc))
    new = sorted(trace_files() - before)
    for p in new:
        shutil.copyfile(p, session / p.name)
    renders = [e for p in new for e in rows(p) if e["event"] == "render.started" or e["method"] in ("begin","step")]
    result.update(newLogs=[p.name for p in new], analysisOrRenderEvents=len(renders),
                  fixtureCopySHA256=file_sha256(fixture), fixtureOriginalAfterSHA256=file_sha256(FIXTURE),
                  remainingAE=ae_processes())
    pairs = result.get("startup", {}).get("requests", {})
    if (set(pairs) != {"hello","pending","inspect"} or any(r["hostState"] != "completed" or r["promise"] != "promise.resolved"
            for r in pairs.values())):
        result["errors"].append("Incomplete startup or a host operation returned an error; inspect the recorded request outcomes")
    if (renders or not result.get("closeRequest") or result.get("exitCode") != 0 or result["remainingAE"]
            or len({result["fixtureOriginalSHA256"],result["fixtureCopySHA256"],result["fixtureOriginalAfterSHA256"]}) != 1):
        result["errors"].append("Read-only run, project identity or normal exit check failed")
    result["status"] = "FAIL" if result["errors"] else "PASS"
    (session / "installed-smoke.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(session, result["status"], flush=True)
    return int(bool(result["errors"]))


if __name__ == "__main__":
    with single_runner():
        raise SystemExit(run())
