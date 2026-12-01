"""Read-only Win32 window capture restricted to the marked, isolated AE fixture."""
import ctypes
from ctypes import wintypes as w
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import sys

import psutil


def capture(session, stage, renderer_pid, viewport):
    session = session.resolve()
    token = (session/"launch.marker").read_text("ascii").strip()
    if not re.fullmatch(r"[a-f0-9]{32}", token) or not re.fullmatch(r"__PIXELTRACE_TMP__cep-[\w-]+", session.name):
        raise ValueError("Not an owned normal CEP session")
    m = re.fullmatch(r"desktop=winsta0\\(PixelTraceQA_[0-9a-f]{32})\s*", (session/"launcher.log").read_text("ascii"))
    if not m or stage not in ("welcome","workspace","heatmap"):
        raise ValueError("Unexpected desktop or capture stage")
    renderer = psutil.Process(renderer_pid)
    if renderer.name().lower() != "cephtmlengine.exe":
        raise ValueError("Caller is not a CEP renderer")
    ancestors = renderer.parents()
    host = next((p for p in ancestors if p.name().lower() == "afterfx.exe"), None)
    if not host or not any(Path(arg).is_absolute() and Path(arg).resolve() == session/"fixture.aep" for arg in host.cmdline()[1:]):
        raise ValueError("Renderer has no owning fixture process")
    user = ctypes.WinDLL("user32",use_last_error=True)
    kernel = ctypes.WinDLL("kernel32",use_last_error=True)
    user.OpenDesktopW.argtypes = (w.LPCWSTR,w.DWORD,w.BOOL,w.DWORD)
    user.OpenDesktopW.restype = w.HANDLE
    user.SetThreadDesktop.argtypes = (w.HANDLE,)
    user.GetThreadDesktop.argtypes = (w.DWORD,)
    user.GetThreadDesktop.restype = w.HANDLE
    user.CloseDesktop.argtypes = (w.HANDLE,)
    user.GetWindowThreadProcessId.argtypes = (w.HWND,ctypes.POINTER(w.DWORD))
    user.GetWindowTextW.argtypes = (w.HWND,w.LPWSTR,ctypes.c_int)
    user.GetClassNameW.argtypes = (w.HWND,w.LPWSTR,ctypes.c_int)
    user.GetWindowRect.argtypes = (w.HWND,ctypes.POINTER(w.RECT))
    user.IsWindowVisible.argtypes = (w.HWND,)
    user.GetUserObjectInformationW.argtypes = (w.HANDLE,ctypes.c_int,w.LPVOID,w.DWORD,ctypes.POINTER(w.DWORD))
    callback = ctypes.WINFUNCTYPE(w.BOOL,w.HWND,w.LPARAM)
    user.EnumWindows.argtypes = (callback,w.LPARAM)
    user.EnumChildWindows.argtypes = (w.HWND,callback,w.LPARAM)
    user.SetProcessDPIAware()
    desktop = user.OpenDesktopW(m[1],0,False,0x0081)  # read objects + write objects for the thread attachment
    if not desktop:
        raise ctypes.WinError(ctypes.get_last_error())
    previous = user.GetThreadDesktop(kernel.GetCurrentThreadId())
    target = session/"views/native"
    target.mkdir(parents=True,exist_ok=True)
    receipt = {"capturedAt":datetime.now(timezone.utc).isoformat(),"stage":stage,"method":"Pillow.ImageGrab.grab(window=HWND)",
               "platform":"Win32", "aePid":host.pid,"rendererPid":renderer.pid,"privateDesktop":m[1],"images":[],"captureErrors":[]}
    try:
        if not user.SetThreadDesktop(desktop):
            raise ctypes.WinError(ctypes.get_last_error())
        current = user.GetThreadDesktop(kernel.GetCurrentThreadId())
        name = ctypes.create_unicode_buffer(256)
        needed = w.DWORD()
        if not user.GetUserObjectInformationW(current,2,name,ctypes.sizeof(name),ctypes.byref(needed)) or name.value != m[1]:
            raise ValueError("Refused non-QA desktop")
        from PIL import ImageGrab
        branch = {renderer.pid}
        for p in ancestors:
            if p.pid == host.pid:
                break
            if p.name().lower()=="cephtmlengine.exe":
                branch.add(p.pid)
        siblings = {p.pid for p in host.children(recursive=True) if p.name().lower()=="cephtmlengine.exe"}
        eligible = branch | {host.pid}
        candidates = []
        def inspect(hwnd, root=0):
            if not user.IsWindowVisible(hwnd):
                return
            pid = w.DWORD()
            user.GetWindowThreadProcessId(hwnd,ctypes.byref(pid))
            if pid.value not in eligible and pid.value not in siblings:
                return
            title, klass, rect = ctypes.create_unicode_buffer(512), ctypes.create_unicode_buffer(256), w.RECT()
            user.GetWindowTextW(hwnd,title,len(title)); user.GetClassNameW(hwnd,klass,len(klass))
            if not user.GetWindowRect(hwnd,ctypes.byref(rect)):
                return
            width,height = rect.right-rect.left,rect.bottom-rect.top
            if width < 200 or height < 150:
                return
            parent = next((c for c in candidates if c["hwnd"]==root),{})
            if pid.value==host.pid and (klass.value.startswith("AE_CApplication")) and not root:
                role="host"
            elif "PixelTrace QA" in title.value or (pid.value in branch and title.value == "PixelTrace"):
                role="panel"
            elif parent.get("role")=="panel" and klass.value.startswith(("Chrome","Drover","CEF")):
                role="panel-child"
            elif pid.value in branch and klass.value.startswith("Chrome") and abs(width/height-viewport[0]/viewport[1])<0.13:
                role="renderer"
            elif pid.value==host.pid and klass.value.startswith(("DroverLord","AE_Palette")) and abs(width-viewport[0])<25 and abs(height-viewport[1])<90:
                # Some AE workspaces host the panel in an untitled floating
                # Doppler/Drover window. It is still owned by this private AE.
                role="fixture-pane"
            else:
                return
            candidates.append({"hwnd":hwnd,"pid":pid.value,"role":role,"class":klass.value,"width":width,"height":height})
        roots = []
        @callback
        def top(hwnd, _):
            owner = w.DWORD()
            user.GetWindowThreadProcessId(hwnd,ctypes.byref(owner))
            if owner.value in eligible or owner.value in siblings:
                roots.append(hwnd)
            inspect(hwnd)
            return True
        user.EnumWindows(top,0)
        for root in roots:
            @callback
            def children(hwnd, _, parent=root):
                inspect(hwnd,parent)
                return True
            user.EnumChildWindows(root,children,0)
        captured = set()
        for c in candidates:
            hwnd = c["hwnd"]
            if hwnd in captured:
                continue
            captured.add(hwnd)
            try:
                image = ImageGrab.grab(window=hwnd)
            except OSError as error:
                receipt["captureErrors"].append({"hwnd":hwnd,"role":c["role"],"error":str(error)})
                continue
            filename = f"{stage}-{c['role']}-{hwnd}.png"
            image.save(target/filename)
            receipt["images"].append(dict(**c,filename=filename,sha256=hashlib.sha256((target/filename).read_bytes()).hexdigest()))
        if not receipt["images"]:
            raise RuntimeError("No matching fixture window could be captured")
    finally:
        user.SetThreadDesktop(previous)
        user.CloseDesktop(desktop)
        (target/(stage+".json")).write_text(json.dumps(receipt,indent=2),encoding="utf-8")


if __name__ == "__main__":
    capture(Path(sys.argv[1]),sys.argv[2],int(sys.argv[3]),[int(sys.argv[4]),int(sys.argv[5])])
