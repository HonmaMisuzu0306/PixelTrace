"""Exercise the packaged CEP panel in one private background AE instance."""

import argparse
import ctypes
from ctypes import wintypes
from contextlib import contextmanager
import filecmp
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from uuid import uuid4
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from phase0_run import ae_processes, find_afterfx, single_runner


@contextmanager
def background_desktop():
    """Use an invisible Windows desktop for AE, its splash, modal dialogs and CEP children."""
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.CreateDesktopW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPVOID,
                                    wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID)
    user.CreateDesktopW.restype = wintypes.HANDLE
    user.GetThreadDesktop.argtypes = (wintypes.DWORD,)
    user.GetThreadDesktop.restype = wintypes.HANDLE
    user.SetThreadDesktop.argtypes = (wintypes.HANDLE,)
    user.CloseDesktop.argtypes = (wintypes.HANDLE,)
    old = user.GetThreadDesktop(ctypes.windll.kernel32.GetCurrentThreadId())
    name = "PixelTraceQA_" + uuid4().hex
    private = user.CreateDesktopW(name, None, None, 0, 0x01FF, None)
    if not private:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not user.SetThreadDesktop(private):
            raise ctypes.WinError(ctypes.get_last_error())
        yield "winsta0\\" + name
    finally:
        restored = user.SetThreadDesktop(old)
        restore_error = ctypes.get_last_error() if not restored else None
        released = user.CloseDesktop(private)
        if not restored or not released:
            raise ctypes.WinError(restore_error or ctypes.get_last_error())


def prepare_panel(dist, qa, token, scale=False, phase1=None):
    (qa / ".pixeltrace-qa-owner").write_text(token, encoding="ascii")
    shutil.copytree(dist, qa, dirs_exist_ok=True)
    manifest = qa / "CSXS" / "manifest.xml"
    tree = ElementTree.parse(manifest)
    root = tree.getroot()
    root.set("ExtensionBundleId", qa.name)
    root.set("ExtensionBundleName", "PixelTrace QA")
    declarations = root.findall("ExtensionList/Extension")
    dispatches = root.findall("DispatchInfoList/Extension")
    if len(declarations) != 1 or len(dispatches) != 1 or declarations[0].get("Id") != dispatches[0].get("Id"):
        raise ValueError("Expected one panel with matching declaration/dispatch IDs")
    for element in declarations + dispatches:
        element.set("Id", qa.name + ".panel")
    menu = dispatches[0].find("DispatchInfo/UI/Menu")
    if menu is None:
        raise ValueError("Packaged panel has no menu entry")
    menu.text = "PixelTrace QA"
    # A restored 0.1 panel may come up after the test panel and retire its
    # handshake. Isolate just this QA copy's global export. The included host
    # and the production panel bundle themselves stay byte-identical to dist.
    alias = "PixelTraceQA_" + re.sub(r"[^A-Za-z0-9_]", "", token)
    script_path = dispatches[0].find("DispatchInfo/Resources/ScriptPath")
    script_path.text = "./qa-host.jsx"
    (qa / "qa-host.jsx").write_text(
        'if (typeof $.global.' + alias + ' === "undefined") {\n'
        '  var qaScope = {global:{}};\n  (function($){\n'
        '    #include "host/extendscript/pixeltrace.jsx"\n'
        '  })(qaScope);\n  $.global.' + alias + ' = qaScope.global.PixelTrace;\n}\n', encoding="utf-8")
    (qa / "qa-route.js").write_text(
        "(function(){var real=CSInterface.prototype.evalScript;"
        "CSInterface.prototype.evalScript=function(source,cb){return real.call(this,"
        "source.replace(/^PixelTrace\\.(?=call\\(|requestStatus\\()/,'" + alias + ".'),cb);};})();", encoding="utf-8")
    tree.write(manifest, encoding="utf-8", xml_declaration=True)

    suite = HERE.parent / "phase1" if phase1 else HERE.parent / "scale" if scale else HERE
    shutil.copyfile(suite / "verify.js", qa / "pixeltrace-verify.js")
    extra_scripts = []
    if phase1:
        for case in phase1:
            for suffix in ("js", "jsx"):
                shutil.copyfile(suite / f"{case}.{suffix}", qa / f"{case}.{suffix}")
            extra_scripts.append(f'<script src="./{case}.js"></script>')
    if scale:
        shutil.copyfile(suite / "fixture.jsx", qa / "scale-fixture.jsx")
    if not scale and not phase1:
        shutil.copyfile(suite / "product.js", qa / "qa-product.js")
        extra_scripts.append('<script src="./qa-product.js"></script>')
    index = qa / "index.html"
    html = index.read_text(encoding="utf-8")
    html = html.replace('<script src="./panel.js">', '<script src="./qa-route.js"></script><script src="./panel.js">')
    if html.count("</body>") != 1:
        raise ValueError("Missing packaged HTML body")
    extra_scripts.append('<script src="./pixeltrace-verify.js"></script>')
    index.write_text(html.replace("</body>", "\n".join(extra_scripts) + "\n</body>"),
                     encoding="utf-8")


def remove_owned_panel(extensions, qa, token):
    expected = extensions.resolve() / ("local.pixeltrace.qa." + token)
    owner = qa / ".pixeltrace-qa-owner"
    if qa.resolve() != expected or owner.resolve() != expected / owner.name or owner.read_text("ascii") != token:
        raise RuntimeError("QA extension identity changed: " + str(qa))
    shutil.rmtree(qa.resolve())


def update_owned_windows(pid, restored):
    user = ctypes.WinDLL("user32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.EnumWindows.argtypes = (callback_type, wintypes.LPARAM)
    user.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user.IsWindowVisible.argtypes = (wintypes.HWND,)
    user.ShowWindowAsync.argtypes = (wintypes.HWND, ctypes.c_int)
    user.GetClassNameW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user.SetWindowPos.argtypes = (wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                                  ctypes.c_int, ctypes.c_int, wintypes.UINT)
    mains, dialogs = [], []

    @callback_type
    def visit(hwnd, unused):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            name = ctypes.create_unicode_buffer(256)
            user.GetClassNameW(hwnd, name, len(name))
            main_window = name.value == "AE_CApplication" or name.value.startswith("AE_CApplication_")
            if main_window:
                mains.append(hwnd)
                if hwnd not in restored:
                    user.ShowWindowAsync(hwnd, 4)  # SW_SHOWNOACTIVATE
                    restored.add(hwnd)
                # HWND_BOTTOM; NOMOVE | NOSIZE | NOACTIVATE | ASYNCWINDOWPOS
                user.SetWindowPos(hwnd, 1, 0, 0, 0, 0, 0x4013)
            if name.value == "#32770" and user.IsWindowVisible(hwnd):
                dialogs.append(hwnd)
        return True

    user.EnumWindows(visit, 0)
    return mains, dialogs


def menu_api():
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.GetMenu.argtypes = (wintypes.HWND,)
    user.GetMenu.restype = wintypes.HMENU
    user.GetMenuItemCount.argtypes = (wintypes.HMENU,)
    user.GetMenuStringW.argtypes = (wintypes.HMENU, wintypes.UINT, wintypes.LPWSTR, ctypes.c_int, wintypes.UINT)
    user.GetSubMenu.argtypes = (wintypes.HMENU, ctypes.c_int)
    user.GetSubMenu.restype = wintypes.HMENU
    user.GetMenuItemID.argtypes = (wintypes.HMENU, ctypes.c_int)
    user.GetMenuItemID.restype = wintypes.UINT
    user.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    user.SendMessageTimeoutW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
                                         wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t))
    return user


def qa_commands(user, menu, hwnd=None, parents=(), menu_title="PixelTrace QA"):
    result = []
    for index in range(max(0, user.GetMenuItemCount(menu))):
        label = ctypes.create_unicode_buffer(512)
        user.GetMenuStringW(menu, index, label, len(label), 0x400)  # MF_BYPOSITION
        text = label.value.partition("\t")[0].replace("&", "").strip()
        path = (*parents, text)
        submenu = user.GetSubMenu(menu, index)
        if submenu:
            # AE can fill Window/Extensions lazily. Request just the popup setup;
            # this message neither opens a visible menu nor activates its window.
            if hwnd and (text.lower() in ("window", "extensions") or text.startswith(("窗口", "扩展"))):
                response = ctypes.c_size_t()
                user.SendMessageTimeoutW(hwnd, 0x0117, submenu, index, 2, 300, ctypes.byref(response))
            result.extend(qa_commands(user, submenu, hwnd, path, menu_title))
        elif text == menu_title:
            command = user.GetMenuItemID(menu, index)
            if 0 < command < 0xffffffff:
                result.append((command, path))
    return result


def open_normal_panel(session, process, restored, *, reopen=False, menu_title="PixelTrace QA"):
    user = menu_api()
    deadline = time.monotonic() + 90
    next_scan = 0
    reported_dialog = False
    last_state = "waiting for the main window"
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Normal AE exited before opening the panel ({process.returncode})")
        mains, dialogs = update_owned_windows(process.pid, restored)
        if dialogs and not reported_dialog:
            print("AE startup dialog detected. Waiting for it to be dismissed.", flush=True)
            reported_dialog = True
        if not reopen and (session / "events.txt").exists():
            return {"method": "QA panel already opened in AE"}
        if time.monotonic() >= next_scan:
            running = ae_processes()
            if any(not row.endswith(f"(PID {process.pid})") for row in running):
                raise RuntimeError("Unexpected AE process. " + ", ".join(running))
            next_scan = time.monotonic() + 1
            if len(mains) == 1:
                hwnd = mains[0]
                menu = user.GetMenu(hwnd)
                matches = qa_commands(user, menu, hwnd, menu_title=menu_title) if menu else []
                last_state = "main window has no Win32 menu" if not menu else "QA command missing from Win32 menu"
                if len(matches) > 1:
                    raise RuntimeError(f"Multiple {menu_title} commands in the AE menu")
                if len(matches) == 1 and not dialogs:
                    command, path = matches[0]
                    if not user.PostMessageW(hwnd, 0x0111, command, 0):  # WM_COMMAND
                        raise ctypes.WinError(ctypes.get_last_error())
                    details = {"method": "WM_COMMAND", "id": command, "path": path}
                    (session / ("reopen-menu.json" if reopen else "menu.json")).write_text(json.dumps(details, ensure_ascii=False), encoding="utf-8")
                    return details
            else:
                last_state = f"{len(mains)} AE main windows under PID {process.pid}"
        time.sleep(0.15)
    raise TimeoutError(f"Could not open {menu_title}: " + last_state)


def wait_file(folder, filename, errors, process, seconds, restored):
    deadline = time.monotonic() + seconds
    next_inventory = 0
    while time.monotonic() < deadline:
        alive = process.poll() is None
        if alive:
            update_owned_windows(process.pid, restored)
        if filename != "closed" and time.monotonic() >= next_inventory:
            running = ae_processes()
            if any(not row.endswith(f"(PID {process.pid})") for row in running):
                raise RuntimeError("Unexpected AE process. Stopping test: " + ", ".join(running))
            next_inventory = time.monotonic() + 2
        for name in errors:
            path = folder / name
            if path.is_file():
                reason = path.read_text(encoding="utf-8-sig").strip()
                if reason:
                    raise RuntimeError(name + ": " + reason)
        path = folder / filename
        if path.is_file():
            value = path.read_text(encoding="utf-8-sig").strip()
            if value:
                return value
        if not alive:
            raise RuntimeError(f"Owned AE process exited ({process.returncode}) before {filename}")
        time.sleep(0.15)
    raise TimeoutError(f"Timed out after {seconds}s waiting for {filename}")


def request_close(process, restored, untouched_fixture=None):
    """Only signal the unique AE frame of this child. Let AE handle save prompts."""
    mains, dialogs = update_owned_windows(process.pid, restored)
    if len(mains) != 1 or dialogs:
        return False
    hwnd = mains[0]
    user = menu_api()
    if untouched_fixture is not None:
        title = ctypes.create_unicode_buffer(32768)
        user.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
        user.GetWindowTextW(hwnd, title, len(title))
        full_path = str(untouched_fixture.resolve()).casefold()
        if ("*" in title.value or not title.value.rstrip().casefold().endswith(full_path)
                or not filecmp.cmp(untouched_fixture, ROOT / "tests/fixtures/PixelTrace.aep", shallow=False)):
            return False
    return bool(user.PostMessageW(hwnd, 0x0010, 0, 0))  # WM_CLOSE


class MemorySampler(threading.Thread):
    """Sample only the AE child handle and CEP engines discovered within its process tree."""

    interval = 0.5

    def __init__(self, psutil, pid, folder):
        super().__init__(name="PixelTrace memory sampler", daemon=True)
        self.psutil = psutil
        self.root = psutil.Process(pid)
        self.folder = folder
        self.stop_event = threading.Event()
        self.engines = {}  # psutil Process identities also check OS process creation time.
        self.summary = {"sampleIntervalMs": int(1000 * self.interval), "aePid": pid, "samples": 0,
                        "samplesWithCep": 0, "aePeakSampledRssBytes": 0, "cepPeakSampledRssBytes": 0,
                        "cepPids": [], "source": "psutil memory_info().rss (Windows working set)",
                        "cepAccounting": "Sum of simultaneous descendant CEPHtmlEngine.exe working sets; shared pages may be counted by multiple processes."}
        self.error = None

    def sample(self, elapsed_ms):
        try:
            stage = (self.folder / "stage.txt").read_text(encoding="utf-8-sig").strip()
        except (OSError, UnicodeError):
            stage = ""
        unreadable = []
        row = {"epochMs": time.time_ns() // 1_000_000, "elapsedMs": elapsed_ms, "stage": stage,
               "aeRssBytes": None, "cepRssBytes": None, "aePrivateBytes": None, "cepPrivateBytes": None, "cep": []}
        if self.root.is_running():
            try:
                memory = self.root.memory_info()
                row["aeRssBytes"] = memory.rss
                row["aePrivateBytes"] = getattr(memory, "private", None)
                for child in self.root.children(recursive=True):
                    try:
                        if child.name().casefold() == "cephtmlengine.exe":
                            self.engines[child] = child.ppid()
                    except self.psutil.NoSuchProcess:
                        pass
                    except self.psutil.AccessDenied:
                        unreadable.append(child.pid)
            except self.psutil.NoSuchProcess:
                pass
            except self.psutil.AccessDenied:
                unreadable.append(self.root.pid)
        # An observed helper remains attributable if its parent exits between samples.
        for engine, parent_pid in list(self.engines.items()):
            try:
                if engine.is_running():
                    memory = engine.memory_info()
                    row["cep"].append({"pid": engine.pid, "parentPid": parent_pid, "rssBytes": memory.rss,
                                       "privateBytes": getattr(memory, "private", None)})
                    continue
            except self.psutil.NoSuchProcess:
                pass
            except self.psutil.AccessDenied:
                unreadable.append(engine.pid)
                continue
            del self.engines[engine]
        if unreadable:
            row["unreadablePids"] = sorted(set(unreadable))
        else:
            row["cepRssBytes"] = sum(item["rssBytes"] for item in row["cep"])
            if row["cep"] and all(item["privateBytes"] is not None for item in row["cep"]):
                row["cepPrivateBytes"] = sum(item["privateBytes"] for item in row["cep"])
        return row

    def run(self):
        started = time.monotonic()
        next_sample = started
        seen = set()
        try:
            with (self.folder / "memory.jsonl").open("x", encoding="utf-8", buffering=1) as out:
                while not self.stop_event.is_set():
                    row = self.sample(round((time.monotonic() - started) * 1000))
                    out.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
                    self.summary["samples"] += 1
                    self.summary["samplesWithCep"] += bool(row["cep"] and row["cepRssBytes"] is not None)
                    self.summary["aePeakSampledRssBytes"] = max(self.summary["aePeakSampledRssBytes"], row["aeRssBytes"] or 0)
                    self.summary["cepPeakSampledRssBytes"] = max(self.summary["cepPeakSampledRssBytes"], row["cepRssBytes"] or 0)
                    seen.update(engine["pid"] for engine in row["cep"])
                    next_sample = max(next_sample + self.interval, time.monotonic())
                    self.stop_event.wait(max(0, next_sample - time.monotonic()))
        except Exception as error:
            self.error = str(error) or type(error).__name__
        finally:
            self.summary["cepPids"] = sorted(seen)

    def finish(self):
        self.stop_event.set()
        self.join()
        if self.error:
            self.summary["error"] = self.error
        elif not self.summary["aePeakSampledRssBytes"] or not self.summary["samplesWithCep"]:
            self.summary["error"] = "Incomplete working-set evidence for owned AE/CEP processes"
        (self.folder / "memory-summary.json").write_text(json.dumps(self.summary, indent=2), encoding="utf-8")
        return self.summary


def file_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


MEDIA_FOLDERS = {"(素材)", "(Footage)", "(素材文件)"}


def check_plain_path(path):
    """Reject traversal and every symlink, junction or other reparse component, including dangling ones."""
    if not path.is_absolute() or ".." in path.parts or any(":" in part for part in path.parts[1:]):
        raise ValueError(f"Unexpected noncanonical path: {path}")
    for item in (*reversed(path.parents), path):
        try:
            info = item.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f"Refusing linked path: {item}")


def prepare_frame_links(session, token, pid, temp_root):
    """Claim a fresh NTFS directory before the panel receives its location."""
    if not re.fullmatch(r"[0-9a-f]{32}", token):
        raise ValueError("Invalid QA frame-link owner")
    directory = temp_root / ("__PIXELTRACE_TMP__phase1-links-" + token)
    check_plain_path(directory)
    ledger = session / "frame-link-intents.jsonl"
    check_plain_path(ledger)
    ledger.touch(exist_ok=False)
    ledger_info = ledger.stat()
    directory.mkdir()
    info = directory.stat()
    return {"token": token, "pid": pid, "session": str(session), "directory": str(directory),
            "inode": str(info.st_ino), "birthtimeNs": frame_birth_ns(info),
            "ledgerInode": str(ledger_info.st_ino), "ledgerBirthNs": frame_birth_ns(ledger_info)}


def frame_birth_ns(info):
    # On Windows 3.9–3.11 st_ctime_ns is file creation time.
    return str(getattr(info, "st_birthtime_ns", info.st_ctime_ns))


def cleanup_frame_links(session, token, pid, child_exited, owner, temp_root):
    """Only unlink recorded frame identities in the directory this runner actually created."""
    directory = temp_root / ("__PIXELTRACE_TMP__phase1-links-" + token)
    receipt = {"status": "FAIL", "path": str(directory), "pid": pid, "childExited": child_exited, "removedLinks": []}
    try:
        if (not child_exited or not pid or owner["token"] != token or owner["pid"] != pid
                or owner["session"] != str(session) or owner["directory"] != str(directory)):
            raise ValueError("Live child or different session owner")
        check_plain_path(directory)
        info = directory.stat()
        if (not stat.S_ISDIR(info.st_mode) or str(info.st_ino) != owner["inode"]
                or frame_birth_ns(info) != owner["birthtimeNs"]):
            raise ValueError("Frame-link directory identity changed")
        entries = list(directory.iterdir())
        registered = {}
        if entries:
            ledger = session / "frame-link-intents.jsonl"
            check_plain_path(ledger)
            ledger_info = ledger.stat()
            if str(ledger_info.st_ino) != owner["ledgerInode"] or frame_birth_ns(ledger_info) != owner["ledgerBirthNs"]:
                raise ValueError("Frame-link journal identity changed")
            # A terminated write without its newline precedes the matching linkSync.
            # Earlier complete intents can still release their own files.
            complete, _, tail = ledger.read_bytes().rpartition(b"\n")
            receipt["incompleteJournalTailBytes"] = len(tail)
            for line in complete.splitlines():
                row = json.loads(line)
                registered[row["name"]] = (row["inode"], row["birthtimeNs"], row["bytes"])
        def verified(entry):
            check_plain_path(entry)
            item = entry.stat()
            if (not re.fullmatch(r"[\w.-]+-\d+\.png", entry.name, re.ASCII) or not stat.S_ISREG(item.st_mode)
                    or registered.get(entry.name) != (str(item.st_ino), frame_birth_ns(item), str(item.st_size))):
                raise ValueError(f"Unregistered or replaced frame retained: {entry.name}")
        for entry in entries:
            verified(entry)
        for entry in entries:
            verified(entry)
            entry.unlink()
            receipt["removedLinks"].append(entry.name)
        directory.rmdir()
        receipt["status"] = "PASS"
    except (OSError, ValueError, TypeError, KeyError) as exc:
        receipt["error"] = str(exc)
    return receipt


def legacy_media_manifest(session, index, source, target):
    """Recover an old completed staging manifest only from its full, previously recorded fingerprint."""
    result_file = session / "validation.json"
    check_plain_path(result_file)
    report = json.loads(result_file.read_text(encoding="utf-8-sig"))["suites"]["mad"]["projects"][index]
    if report["sourceSHA256"] != file_sha256(source) or report["title"] != source.name:
        raise ValueError("Historical MAD project fingerprint mismatch")
    folders = [source.parent / name for name in MEDIA_FOLDERS if os.path.lexists(source.parent / name)]
    if len(folders) != 1:
        raise ValueError("Historical collection does not have one recognized footage folder")
    media = []
    pending = folders[:]
    while pending:
        path = pending.pop()
        check_plain_path(path)
        if path.is_dir():
            pending.extend(path.iterdir())
        elif path.is_file():
            rel = path.relative_to(source.parent)
            media.append({"rel": str(rel), "original": str(path), "copy": str(target.parent / rel),
                          "bytes": path.stat().st_size, "sha256": file_sha256(path)})
        else:
            raise ValueError(f"Unexpected historical source entry: {path}")
    # The CEP verifier sorts JavaScript UTF-16 code units, then hashes the UTF-8 text.
    lines = sorted((f"{m['rel']} {m['sha256']}" for m in media), key=lambda s: s.encode("utf-16-be"))
    actual = {"count": len(media), "bytes": sum(m["bytes"] for m in media),
              "manifestSHA256": hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()}
    if actual != report["sourceMedia"]:
        raise ValueError("Historical collection SHA256/count/byte total mismatch")
    return media, actual


def cleanup_mad_copies(session, inputs, *, owned_pid, child_exited, legacy=False):
    """Remove only fully identified, unchanged copies. Any unowned entry fails the entire preflight."""
    receipt = {"session": session.name, "status": "FAIL", "ownedPid": owned_pid, "childExitConfirmed": child_exited,
               "removedFiles": [], "removedDirectories": [], "previouslyAbsentFiles": [], "mediaManifests": []}
    try:
        if not owned_pid or not child_exited:
            raise RuntimeError("Owned child exit has not been confirmed")
        check_plain_path(session)
        if not session.is_dir() or not re.fullmatch(r"__PIXELTRACE_TMP__phase1-[a-z0-9_]{8}", session.name):
            raise ValueError(f"Unexpected private Phase 1 session: {session}")
        base = session / "mad-copies"
        check_plain_path(base)
        directories, files, deletions = {base}, {}, []
        for index, entry in enumerate(inputs):
            source, target = Path(entry["original"]), Path(entry["copy"])
            project_dir = base / str(index)
            if source.suffix.lower() != ".aep" or target != project_dir / source.name or source.is_relative_to(session):
                raise ValueError("MAD project paths do not match the private staging layout")
            check_plain_path(source)
            check_plain_path(target)
            directories.add(project_dir)
            files[target] = (source, entry)
            manifest = session / f"mad-media-{index}.json"
            check_plain_path(manifest)
            if manifest.is_file():
                media = json.loads(manifest.read_text(encoding="utf-8-sig"))
                receipt["mediaManifests"].append({"file": manifest.name, "count": len(media),
                                                  "sha256": file_sha256(manifest)})
            elif legacy and any(os.path.lexists(project_dir / name) for name in MEDIA_FOLDERS):
                media, fingerprint = legacy_media_manifest(session, index, source, target)
                receipt["mediaManifests"].append({"file": "validation.json/sourceMedia", **fingerprint})
            else:
                media = []
            for item in media:
                rel = Path(item["rel"])
                original, copy = Path(item["original"]), Path(item["copy"])
                if (rel.anchor or len(rel.parts) < 2 or rel.parts[0] not in MEDIA_FOLDERS or ".." in rel.parts
                        or original != source.parent / rel or copy != project_dir / rel or copy in files):
                    raise ValueError(f"Unexpected MAD media mapping: {rel}")
                files[copy] = (original, item)
                directories.update(p for p in copy.parents if p.is_relative_to(base))
        for copy, (original, item) in files.items():
            check_plain_path(original)
            check_plain_path(copy)
            if (original.is_relative_to(session) or not original.is_file() or original.stat().st_size != item["bytes"]
                    or file_sha256(original) != item["sha256"]):
                raise ValueError(f"Source size or SHA256 mismatch: {original}")
            rel = str(copy.relative_to(session))
            if not copy.exists():
                receipt["previouslyAbsentFiles"].append(rel)
                continue
            stamp = copy.stat()
            if (not stat.S_ISREG(stamp.st_mode) or stamp.st_nlink != 1 or copy.samefile(original)
                    or stamp.st_size != item["bytes"] or file_sha256(copy) != item["sha256"]):
                raise ValueError(f"Private file identity or SHA256 mismatch: {copy}")
            deletions.append((copy, stamp, {"path": rel, "bytes": stamp.st_size, "sha256": item["sha256"]}))
        for folder in directories:
            check_plain_path(folder)
            if folder.exists():
                for child in folder.iterdir():
                    if child not in directories and child not in files:
                        raise ValueError(f"Unregistered entry retained: {child}")
        for copy, before, audit in deletions:
            check_plain_path(copy)
            current = copy.stat()
            if (not os.path.samestat(before, current) or current.st_nlink != 1 or current.st_size != before.st_size
                    or current.st_mtime_ns != before.st_mtime_ns):
                raise ValueError(f"Private file changed after preflight: {copy}")
            copy.unlink()
            receipt["removedFiles"].append(audit)
        for folder in sorted(directories, key=lambda p: (-len(p.parts), str(p))):
            check_plain_path(folder)
            if folder.exists():
                folder.rmdir()
                receipt["removedDirectories"].append(str(folder.relative_to(session)))
        receipt.update(status="PASS", originalsHashVerified=len(files), copiesDirectoryAbsent=not os.path.lexists(base))
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, IndexError) as exc:
        receipt["error"] = str(exc)
    return receipt


def cleanup_archived_mad_copies(session):
    """Recheck actual PID absence for a finished repository run, without opening AE."""
    import psutil
    session = Path(session).absolute()
    check_plain_path(session)
    if session.parent != ROOT / "evidence" / "runs":
        raise ValueError(f"Unexpected archived session location: {session}")
    for name in ("runner.json", "mad-inputs.json"):
        check_plain_path(session / name)
    summary = json.loads((session / "runner.json").read_text(encoding="utf-8-sig"))
    if ("mad" not in summary.get("phase1Suites", []) or summary.get("sourceAepHashesUnchanged") is not True
            or not re.fullmatch(r"local\.pixeltrace\.qa\.[a-f0-9]{32}", summary.get("bundleId", ""))
            or not isinstance(summary.get("pid"), int) or summary["pid"] <= 0):
        raise ValueError("Archived QA owner or original project identity is unavailable")
    inputs = json.loads((session / "mad-inputs.json").read_text(encoding="utf-8-sig"))
    receipt = cleanup_mad_copies(session, inputs, owned_pid=summary["pid"],
                                 child_exited=not psutil.pid_exists(summary["pid"]), legacy=True)
    receipt["exitCheck"] = "Archived runner child PID checked for absence with psutil.pid_exists"
    return receipt


def stage_native_collection(session, entry):
    base, target = Path(entry["original"]).parent, Path(entry["copy"]).parent
    folders = [base / name for name in MEDIA_FOLDERS if (base / name).is_dir()]
    if len(folders) != 1:
        raise ValueError("Expected one collected footage directory")
    files = []
    for source in sorted(folders[0].rglob("*")):
        check_plain_path(source)
        rel = source.relative_to(base)
        copy = target / rel
        if source.is_dir():
            continue
        copy.parent.mkdir(parents=True, exist_ok=True)
        checksum = file_sha256(source)
        shutil.copyfile(source, copy)
        if file_sha256(copy) != checksum:
            raise RuntimeError(f"Collection copy mismatch: {rel}")
        files.append(dict(rel=str(rel), original=str(source), copy=str(copy), bytes=copy.stat().st_size, sha256=checksum))
    (session / "mad-media-0.json").write_text(json.dumps(files, ensure_ascii=False), encoding="utf-8")


def run(scale=False, output_root=None, timeout=None, phase1=None, mad_projects=()):
    busy = ae_processes()
    if busy:
        raise RuntimeError("Close AE before running CEP acceptance: " + ", ".join(busy))
    afterfx = find_afterfx().with_suffix(".exe")
    if not afterfx.is_file():
        raise FileNotFoundError(afterfx)
    dist = ROOT / "dist"
    suite = HERE.parent / "phase1" if phase1 else HERE.parent / "scale" if scale else HERE
    for path in (dist / "panel.js", dist / "index.html", dist / "CSXS" / "manifest.xml",
                 suite / "verify.js", ROOT / "tests/fixtures/PixelTrace.aep"):
        if not path.is_file():
            raise FileNotFoundError(f"Missing {path}. Build the panel with npm run build first.")
    if phase1:
        for case in phase1:
            if case not in ("reliability", "stress", "mad", "offset", "dynamic", "communication"):
                raise ValueError("Unknown Phase 1 suite")
            for suffix in ("js", "jsx"):
                if not (suite / f"{case}.{suffix}").is_file():
                    raise FileNotFoundError(suite / f"{case}.{suffix}")
        if "mad" in phase1 and not mad_projects:
            raise RuntimeError("Specify a real collected project with --mad-project for MAD acceptance.")
        for project in mad_projects:
            if not project.is_file() or project.suffix.lower() != ".aep":
                raise FileNotFoundError(project)
    if scale or phase1:
        if scale and not (suite / "fixture.jsx").is_file():
            raise FileNotFoundError(suite / "fixture.jsx")
        try:
            import psutil
        except ImportError as exc:
            raise RuntimeError("The scale test needs Python psutil for external working-set sampling.") from exc
    timeout = timeout or (900 if phase1 else 300 if scale else 90)
    extensions = (Path(os.environ["APPDATA"]) / "Adobe/CEP/extensions").resolve()
    extensions.mkdir(parents=True, exist_ok=True)
    if any(extensions.glob("local.pixeltrace.qa.*")):
        raise RuntimeError("A previous PixelTrace QA installation exists. Its menu would be ambiguous.")
    token = uuid4().hex
    qa = extensions / ("local.pixeltrace.qa." + token)
    if (scale or phase1) and output_root is None:
        output_root = ROOT / "evidence" / "runs"
    if output_root is not None:
        output_root = Path(output_root).resolve()
        output_root.mkdir(parents=True, exist_ok=True)
    prefix = "__PIXELTRACE_TMP__phase1-" if phase1 else "__PIXELTRACE_TMP__scale-" if scale else "__PIXELTRACE_TMP__cep-"
    session = Path(tempfile.mkdtemp(prefix=prefix, dir=output_root))
    print(f"CEP acceptance evidence: {session}", flush=True)
    native = os.environ.get("PIXELTRACE_QA_NATIVE_PROJECT") == "1" and phase1 and "mad" in phase1
    if not native:
        shutil.copyfile(ROOT / "tests/fixtures/PixelTrace.aep", session / "fixture.aep")
    inputs = []
    if phase1:
        for i, original in enumerate(mad_projects):
            source = original.resolve(strict=True)
            target = session / "mad-copies" / str(i) / source.name
            target.parent.mkdir(parents=True)
            shutil.copyfile(source, target)
            checksum = file_sha256(source)
            if file_sha256(target) != checksum:
                raise RuntimeError("Project copy does not match its source.")
            inputs.append({"original": str(source), "copy": str(target), "bytes": source.stat().st_size, "sha256": checksum})
        (session / "phase1.json").write_text(json.dumps(phase1), encoding="utf-8")
        (session / "mad-inputs.json").write_text(json.dumps(inputs, ensure_ascii=False), encoding="utf-8")
        if inputs:
            targets = {}
            for frozen in (ROOT / "evidence/phase1/accepted").glob("mad-*.json"):
                for project in json.loads(frozen.read_text(encoding="utf-8-sig"))["suite"]["projects"]:
                    if any(entry["sha256"] == project["sourceSHA256"] for entry in inputs):
                        ordered = sorted(project["cases"], key=lambda row: row["status"] == "PASS")
                        targets[project["sourceSHA256"]] = [
                            [row["comp"], row["frame"], [layer["index"] for layer in row["layers"]],
                             [layer["name"] for layer in row["layers"]]] for row in ordered]
            (session / "mad-historical-targets.json").write_text(json.dumps(targets, ensure_ascii=False), encoding="utf-8")
        if native:
            if len(inputs) != 1:
                raise ValueError("Native bootstrap requires one private project")
            stage_native_collection(session, inputs[0])
    elif scale:
        (session / "scale").touch()
    else:
        shutil.copytree(ROOT / "evidence/phase0/frames", session / "reference")
    (session / "launch.marker").write_text(token, encoding="ascii")
    qa.mkdir()  # exact fresh directory, no overwrite
    process = None
    summary = {"status": "FAIL", "bundleId": qa.name, "scale": scale, "errors": []}
    sampler = None
    frame_link_owner = None
    restored = set()
    menu_timed_out = False
    try:
        prepare_panel(dist, qa, token, scale, phase1)
        files = ("panel.js", "panel.css", "frame-worker.js", "host/extendscript/pixeltrace.jsx")
        summary["runtimeSHA256"] = {name: file_sha256(qa / name) for name in files}
        if any(summary["runtimeSHA256"][name] != file_sha256(dist / name) for name in files):
            raise RuntimeError("QA runtime differs from the production build")
        busy = ae_processes()
        if busy:
            raise RuntimeError("AE started during QA setup. Launch blocked: " + ", ".join(busy))
        desktop_context = background_desktop()
        desktop_name = desktop_context.__enter__()
        summary["desktop"] = desktop_name
        from desktop_launch import DesktopProcess
        child_env = {**os.environ, "PIXELTRACE_CEP_ACCEPTANCE": str(session)}
        if not phase1 and not scale:
            child_env.update(PIXELTRACE_QA_CAPTURE_PY=sys.executable,
                             PIXELTRACE_QA_CAPTURE_SCRIPT=str(HERE / "native_window_capture.py"))
        with (session / "launcher.log").open("wb") as log:
            start_args = ["-r", str(suite / "native-start.jsx")] if native else [str(session / "fixture.aep")]
            log.write(("desktop=" + desktop_name + "\n").encode("ascii"))
            log.flush()
            process = DesktopProcess([str(afterfx), *start_args], desktop_name, child_env, ROOT)
            if native:
                summary["nativePreparationPid"] = process.pid
                wait_file(session, "native-ready", ("host-error",), process, 120, restored)
                if process.wait(timeout=60) != 0 or ae_processes():
                    raise RuntimeError("Native conversion did not exit cleanly before panel launch")
                restored.clear()
                process = DesktopProcess([str(afterfx), str(session / "fixture.aep")], desktop_name, child_env, ROOT)
        summary["pid"] = process.pid
        if phase1:
            frame_link_owner = prepare_frame_links(session, token, process.pid, Path(tempfile.gettempdir()))
            config = session / "frame-links.json"
            draft = config.with_suffix(".part")
            draft.write_text(json.dumps(frame_link_owner), encoding="utf-8")
            draft.rename(config)
        if scale or phase1:
            sampler = MemorySampler(psutil, process.pid, session)
            sampler.start()
        try:
            if native:
                wait_file(session, "native-ready", ("host-error",), process, 120, restored)
            summary["menu"] = open_normal_panel(session, process, restored)
        except TimeoutError:
            menu_timed_out = True
            raise
        if phase1 and "communication" in phase1:
            summary["panelOpenings"] = []
            for cycle in range(1, 21):
                opened = json.loads(wait_file(session, f"opening-{cycle}.json", ("host-error", "cep.json"), process, 50, restored))
                summary["panelOpenings"].append(opened)
                if cycle == 20:
                    break
                try:
                    renderer = psutil.Process(opened["pid"])
                    if renderer.name().lower() != "cephtmlengine.exe" or process.pid not in [p.pid for p in renderer.parents()]:
                        raise RuntimeError("Cannot identify the QA renderer for physical reopen")
                    renderer.wait(timeout=10)
                except psutil.NoSuchProcess:
                    pass
                except psutil.TimeoutExpired:
                    if not (session / f"panel-unload-{cycle}").is_file():
                        raise RuntimeError("QA extension did not unload")
                open_normal_panel(session, process, restored, reopen=True)
            if len({v["handshake"]["requestId"] for v in summary["panelOpenings"]}) != 20:
                raise RuntimeError("Panel instances reused a previous handshake")
        report = json.loads(wait_file(session, "cep.json", ("host-error",), process, timeout, restored))
        if report.get("status") != "PASS":
            raise RuntimeError("CEP: " + str(report.get("error", "failed without an error description")))
    except (Exception, KeyboardInterrupt) as exc:
        summary["errors"].append(str(exc) or type(exc).__name__)
    finally:
        if process is not None:
            try:
                if menu_timed_out and not (session / "events.txt").exists():
                    if not request_close(process, restored, session / "fixture.aep"):
                        raise RuntimeError("Cannot confirm current unchanged fixture by its full title; left AE running")
                    summary["closeRequest"] = "WM_CLOSE on unchanged private fixture"
                else:
                    (session / "stop").touch()
                    try:
                        value = wait_file(session, "closed", ("refused",), process, 30, restored)
                    except TimeoutError:
                        # A broken panel may never register its stop listener. Only an
                        # unmodified private project can use this normal-close fallback.
                        if not request_close(process, restored, session / "fixture.aep"):
                            raise
                        summary["closeRequest"] = "WM_CLOSE on unchanged private fixture"
                    else:
                        if value != "fixture closed":
                            raise RuntimeError("No fixture-close confirmation")
                        summary["fixtureClosed"] = True
                        if process.poll() is None:
                            request_close(process, restored)
                try:
                    process.wait(timeout=45)
                    summary["processExit"] = "normal"
                except subprocess.TimeoutExpired:
                    if not summary.get("fixtureClosed"):
                        raise RuntimeError("AE did not exit after WM_CLOSE; left AE running")
                    # The QA panel acknowledged the empty project and this is our child handle.
                    process.terminate()
                    process.wait(timeout=12)
                    summary["processExit"] = "terminated own child after fixture closed"
                summary["exitCode"] = process.returncode
                if process.returncode != 0:
                    summary["errors"].append(f"Owned AE exited with code {process.returncode}")
            except (Exception, KeyboardInterrupt) as exc:
                summary["errors"].append("Stop: " + (str(exc) or type(exc).__name__))
            if process.poll() is not None:
                try:
                    marker = session / "launch.marker"
                    check_plain_path(marker)
                    if marker.read_text(encoding="ascii") != token:
                        raise ValueError("Private launch marker identity changed")
                    marker.unlink()
                except (OSError, ValueError) as exc:
                    summary["errors"].append("Launch marker cleanup: " + str(exc))
            try:
                remaining = ae_processes()
                summary["remainingAeProcesses"] = remaining
                if remaining:
                    summary["errors"].append("Remaining AE process, left untouched: " + ", ".join(remaining))
            except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                summary["errors"].append("Final process inventory: " + str(exc))
        if sampler is not None:
            try:
                stats = sampler.finish()
                if "error" in stats:
                    summary["errors"].append("Memory sampling: " + stats["error"])
            except Exception as exc:
                summary["errors"].append("Memory sampling: " + str(exc))
        if phase1:
            summary["phase1Suites"] = phase1
            if frame_link_owner is not None:
                receipt = cleanup_frame_links(session, token, process.pid, process.poll() is not None,
                                              frame_link_owner, Path(tempfile.gettempdir()))
                summary["frameLinksCleanup"] = receipt
                if receipt["status"] != "PASS":
                    summary["errors"].append("QA frame-link cleanup: " + receipt["error"])
            try:
                summary["sourceAepHashesUnchanged"] = (all(file_sha256(entry["original"]) == entry["sha256"]
                                                            for entry in inputs) if inputs else None)
                if summary["sourceAepHashesUnchanged"] is False:
                    summary["errors"].append("Source AEP hash changed during acceptance")
            except OSError as exc:
                summary["sourceAepHashesUnchanged"] = None
                summary["errors"].append("Source AEP hash could not be checked: " + str(exc))
            if inputs:
                cleanup = cleanup_mad_copies(session, inputs, owned_pid=process.pid if process is not None else None,
                                             child_exited=process is not None and process.poll() is not None)
                summary["madCopyCleanup"] = cleanup
                if cleanup["status"] != "PASS":
                    summary["errors"].append("Private MAD cleanup: " + cleanup["error"])
        try:
            remove_owned_panel(extensions, qa, token)
            summary["qaRemoved"] = True
        except Exception as exc:
            summary["errors"].append("QA cleanup: " + str(exc))
        if summary.get("desktop"):
            try:
                desktop_context.__exit__(None, None, None)
                summary["desktopReleased"] = True
            except OSError as exc:
                summary["errors"].append("Private desktop cleanup: " + str(exc))
        if not summary["errors"]:
            summary["status"] = "PASS"
        output = json.dumps(summary, ensure_ascii=False, indent=2)
        (session / "runner.json").write_text(output, encoding="utf-8")
        print(output, flush=True)
    return int(summary["status"] != "PASS")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--normal", action="store_true", help="Select the default five-layer CEP fixture")
    mode.add_argument("--scale", action="store_true", help="Run the scale fixture and sample owned AE/CEP working sets")
    mode.add_argument("--phase1", nargs="*", choices=("reliability", "stress", "mad", "offset", "dynamic", "communication"), metavar="SUITE",
                      help="Run selected Phase 1 suites in order (default: reliability stress mad offset)")
    parser.add_argument("--mad-project", type=Path, action="append",
                        help="Collected AEP; repeating this option runs one separate background AE session per project, in order")
    parser.add_argument("--output-root", type=Path, help="Store a fresh evidence directory under this parent")
    parser.add_argument("--timeout", type=int, help="Panel result timeout in seconds (normal 90, scale 300)")
    args = parser.parse_args(argv)
    if args.timeout is not None and args.timeout < 1:
        parser.error("--timeout must be positive")
    try:
        with single_runner():
            if args.phase1 is not None:
                suites = list(dict.fromkeys(args.phase1 or ["reliability", "stress", "mad", "offset"]))
                if args.mad_project and "mad" not in suites:
                    parser.error("--mad-project requires the mad suite")
                if args.mad_project and len(args.mad_project) > 1:
                    # Opening another production project can tear down the CEP
                    # panel's process tree. Keep the named lock across all runs;
                    # each run still checks for existing AE before launching.
                    sessions = []
                    for index, project in enumerate(args.mad_project):
                        session_suites = suites if index == 0 else ["mad"]
                        result = {"project": str(project), "suites": session_suites}
                        try:
                            result["exitCode"] = run(output_root=args.output_root, timeout=args.timeout,
                                                     phase1=session_suites, mad_projects=[project])
                        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                            result.update(exitCode=1, error=str(exc))
                        sessions.append(result)
                    print(json.dumps({"sessions": sessions}, ensure_ascii=False, indent=2), flush=True)
                    return int(any(session["exitCode"] for session in sessions))
                return run(output_root=args.output_root, timeout=args.timeout,
                           phase1=suites, mad_projects=args.mad_project or [])
            if args.mad_project:
                parser.error("--mad-project requires --phase1")
            return run(scale=args.scale, output_root=args.output_root, timeout=args.timeout)
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
