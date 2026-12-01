"""Exercise the real Win32 desktop launch path with one Python GUI thread."""

import ctypes
from ctypes import wintypes as w
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


def user32():
    api = ctypes.WinDLL("user32", use_last_error=True)
    api.OpenInputDesktop.argtypes = (w.DWORD, w.BOOL, w.DWORD)
    api.OpenInputDesktop.restype = w.HANDLE
    api.OpenDesktopW.argtypes = (w.LPCWSTR, w.DWORD, w.BOOL, w.DWORD)
    api.OpenDesktopW.restype = w.HANDLE
    api.CloseDesktop.argtypes = (w.HANDLE,)
    api.GetThreadDesktop.argtypes = (w.DWORD,)
    api.GetThreadDesktop.restype = w.HANDLE
    api.GetUserObjectInformationW.argtypes = (w.HANDLE, ctypes.c_int, w.LPVOID, w.DWORD, ctypes.POINTER(w.DWORD))
    api.CreateWindowExW.argtypes = (w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID)
    api.CreateWindowExW.restype = w.HWND
    api.DestroyWindow.argtypes = (w.HWND,)
    api.GetWindowThreadProcessId.argtypes = (w.HWND, ctypes.POINTER(w.DWORD))
    api.GetWindowThreadProcessId.restype = w.DWORD
    return api


def object_name(api, handle):
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    length = w.DWORD()
    api.GetUserObjectInformationW(handle, 2, None, 0, ctypes.byref(length))  # UOI_NAME, byte count
    name = ctypes.create_unicode_buffer(length.value // ctypes.sizeof(ctypes.c_wchar))
    if not api.GetUserObjectInformationW(handle, 2, name, ctypes.sizeof(name), ctypes.byref(length)):
        raise ctypes.WinError(ctypes.get_last_error())
    return name.value


def input_desktop(api):
    handle = api.OpenInputDesktop(0, False, 1)  # DESKTOP_READOBJECTS
    try:
        return object_name(api, handle)
    finally:
        if handle:
            api.CloseDesktop(handle)


def has_window(api, desktop, hwnd):
    callback_type = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    api.EnumDesktopWindows.argtypes = (w.HANDLE, callback_type, w.LPARAM)
    matches = []

    @callback_type
    def visit(window, _):
        if window == hwnd:
            matches.append(window)
        return True

    if not api.EnumDesktopWindows(desktop, visit, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return bool(matches)


def child_probe(directory):
    api = user32()
    hwnd = api.CreateWindowExW(0, "STATIC", "PixelTrace hidden launch probe", 0, 0, 0, 1, 1, None, None, None, None)
    if not hwnd:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        tid = ctypes.windll.kernel32.GetCurrentThreadId()
        proof = {"hwnd":hwnd, "pid":os.getpid(), "threadDesktop":object_name(api, api.GetThreadDesktop(tid)),
                 "inputDesktop":input_desktop(api)}
        draft = directory / "ready.part"
        draft.write_text(json.dumps(proof), encoding="utf-8")
        draft.rename(directory / "ready.json")
        deadline = time.monotonic() + 15
        while not (directory / "release").is_file():
            if time.monotonic() >= deadline:
                return 2
            time.sleep(0.02)
        return 0
    finally:
        api.DestroyWindow(hwnd)


def load_fixture(name):
    source = Path(__file__).resolve().parents[1] / "cep" / (name + ".py")
    spec = importlib.util.spec_from_file_location("desktop_test_" + name, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(sys.platform == "win32", "Win32 desktop isolation")
class CepDesktopTest(unittest.TestCase):
    def test_child_uses_private_noninput_desktop_and_releases_it_after_normal_exit(self):
        runner, launcher = load_fixture("run"), load_fixture("desktop_launch")
        api = user32()
        tid = ctypes.windll.kernel32.GetCurrentThreadId()
        original = object_name(api, api.GetThreadDesktop(tid))
        interactive = input_desktop(api)
        with tempfile.TemporaryDirectory(prefix="PixelTrace 桌面 ") as location:
            directory = Path(location)
            with runner.background_desktop() as qualified:
                station, private = qualified.split("\\")
                self.assertEqual(station.lower(), "winsta0")
                self.assertRegex(private, r"^PixelTraceQA_[0-9a-f]{32}$")
                self.assertNotEqual(private, interactive)
                self.assertEqual(object_name(api, api.GetThreadDesktop(tid)), private)
                child = launcher.DesktopProcess([sys.executable, "-B", str(Path(__file__).resolve()), "--desktop-child",
                                                 location], qualified, os.environ.copy(), directory)
                try:
                    ready = directory / "ready.json"
                    deadline = time.monotonic() + 10
                    while not ready.exists():
                        self.assertIsNone(child.poll(), "Child exited before publishing its real window")
                        self.assertLess(time.monotonic(), deadline, "Child did not create a window")
                        time.sleep(0.02)
                    observed = json.loads(ready.read_text(encoding="utf-8"))
                    actual_pid = w.DWORD()
                    actual_tid = api.GetWindowThreadProcessId(observed["hwnd"], ctypes.byref(actual_pid))
                    self.assertEqual((actual_pid.value, observed["pid"]), (child.pid, child.pid))
                    self.assertTrue(actual_tid)
                    self.assertTrue(has_window(api, api.GetThreadDesktop(tid), observed["hwnd"]))
                    input_handle = api.OpenInputDesktop(0, False, 0x41)  # ENUMERATE | READOBJECTS
                    if not input_handle:
                        raise ctypes.WinError(ctypes.get_last_error())
                    try:
                        self.assertFalse(has_window(api, input_handle, observed["hwnd"]))
                    finally:
                        api.CloseDesktop(input_handle)
                    self.assertEqual(observed["threadDesktop"], private)
                    self.assertEqual(observed["inputDesktop"], interactive)
                    self.assertEqual(input_desktop(api), interactive)
                finally:
                    (directory / "release").touch()
                    try:
                        child.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        child.terminate()
                        child.wait(timeout=5)
                        raise
                self.assertEqual(child.poll(), 0)
                self.assertIsNone(child.handle)
            self.assertEqual(object_name(api, api.GetThreadDesktop(tid)), original)
            self.assertEqual(input_desktop(api), interactive)
            handle = api.OpenDesktopW(private, 0, False, 1)
            if handle:
                api.CloseDesktop(handle)
                self.fail("Named private desktop still exists after normal child exit and context cleanup")
            self.assertEqual(ctypes.get_last_error(), 2)  # ERROR_FILE_NOT_FOUND


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--desktop-child":
        sys.exit(child_probe(Path(sys.argv[2])))
    unittest.main()
