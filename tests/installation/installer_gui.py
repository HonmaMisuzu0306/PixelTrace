"""Exercise both visible setup buttons on a private, non-input Windows desktop."""

import ctypes
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time

from PIL import ImageGrab

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/cep"))
from desktop_launch import DesktopProcess
from run import background_desktop


def windows(user, process, parent=None):
    found = []
    callback = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)

    @callback
    def visit(hwnd, _):
        pid = w.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value == process.pid and user.IsWindowVisible(hwnd):
            title = ctypes.create_unicode_buffer(1024)
            user.GetWindowTextW(hwnd, title, len(title))
            found.append((hwnd, title.value))
        return True

    if parent:
        user.EnumChildWindows(parent, visit, 0)
    else:
        user.EnumWindows(visit, 0)
    return found


def lookup(user, process, title, parent=None):
    end = time.monotonic() + 12
    while time.monotonic() < end and process.poll() is None:
        for hwnd, name in windows(user, process, parent):
            if name == title:
                return hwnd
        time.sleep(0.05)
    raise RuntimeError(f"Setup window or control did not appear: {title}")


def capture(window, path):
    time.sleep(.3)
    image = ImageGrab.grab(window=window)
    if image.width < 150 or image.height < 50 or len(image.resize((30, 18)).getcolors(600) or []) < 5:
        raise RuntimeError("Native window capture was empty")
    image.save(path)


def run():
    version = json.loads((ROOT / "package.json").read_text("utf-8"))["version"]
    exe = ROOT / f"release/PixelTrace-{version}-Setup.exe"
    output = ROOT / "evidence/phase2/installer"
    output.mkdir(parents=True, exist_ok=True)
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
    user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
    user.IsWindowVisible.argtypes = [w.HWND]
    user.EnumChildWindows.argtypes = [w.HWND, ctypes.c_void_p, w.LPARAM]
    user.GetDlgCtrlID.argtypes = [w.HWND]
    user.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    with tempfile.TemporaryDirectory(prefix="pixeltrace-setup-ui-") as profile, background_desktop() as desktop:
        env = dict(os.environ, APPDATA=profile)
        payload = Path(profile) / "Adobe/CEP/extensions/local.pixeltrace.panel"
        for install in [True, False]:
            child = DesktopProcess([str(exe)], desktop, env, ROOT)
            try:
                main = lookup(user, child, "PixelTrace 安装与维护")
                if install:
                    capture(main, output / "windows-setup.png")
                    help_link = lookup(user, child, "加载条件与首次启动", main)
                    user.PostMessageW(help_link, 0xF5, 0, 0)
                    guide = lookup(user, child, "PixelTrace 加载条件与首次启动")
                    ok = lookup(user, child, "确定", guide)
                    user.PostMessageW(guide, 0x111, user.GetDlgCtrlID(ok), ok)
                button = lookup(user, child, "安装 / 升级" if install else "卸载", main)
                user.PostMessageW(button, 0xF5, 0, 0)  # BM_CLICK, real WinForms handler.
                if not install:
                    confirm = lookup(user, child, "确认卸载")
                    user.PostMessageW(confirm, 0x111, 1, 0)  # WM_COMMAND / IDOK
                done = lookup(user, child, "PixelTrace")
                if install:
                    capture(done, output / "open-in-ae.png")
                ok = lookup(user, child, "确定", done)
                user.PostMessageW(done, 0x111, user.GetDlgCtrlID(ok), ok)
                if child.wait(12) != 0 or payload.is_dir() != install:
                    raise RuntimeError("Unexpected visible installer outcome")
            finally:
                if child.poll() is None:
                    child.terminate()
                    child.wait(10)
    print("PASS: visible install and confirmed uninstall; captured", output)
    (output / "gui.json").write_text(json.dumps({
        "version":version, "installerSHA256":hashlib.sha256(exe.read_bytes()).hexdigest(),
        "openOfflineHelp":True, "clickedInstall":True, "confirmedUninstall":True,
        "uninstalledDirectoryAbsent":not payload.exists(), "desktop":"private Win32 desktop",
        "screenshots":["windows-setup.png", "open-in-ae.png"]}, indent=2), encoding="utf-8")


if __name__ == "__main__":
    run()
