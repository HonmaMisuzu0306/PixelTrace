"""Launch the owned GUI child on the specified Win32 desktop without switching the input desktop."""

import ctypes
from ctypes import wintypes as w
from pathlib import Path
import subprocess


class StartupInfo(ctypes.Structure):
    _fields_ = [("cb", w.DWORD), ("lpReserved", w.LPWSTR), ("lpDesktop", w.LPWSTR), ("lpTitle", w.LPWSTR),
                *[(name, w.DWORD) for name in ("dwX", "dwY", "dwXSize", "dwYSize", "dwXCountChars",
                                              "dwYCountChars", "dwFillAttribute", "dwFlags")],
                ("wShowWindow", w.WORD), ("cbReserved2", w.WORD), ("lpReserved2", ctypes.c_void_p),
                ("hStdInput", w.HANDLE), ("hStdOutput", w.HANDLE), ("hStdError", w.HANDLE)]


class ProcessInfo(ctypes.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


class DesktopProcess:
    def __init__(self, args, desktop, env, cwd):
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.CreateProcessW.argtypes = [w.LPCWSTR, w.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, w.BOOL,
                                            w.DWORD, ctypes.c_void_p, w.LPCWSTR,
                                            ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInfo)]
        self.api.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
        self.api.WaitForSingleObject.restype = w.DWORD
        self.api.GetExitCodeProcess.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
        self.api.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
        self.api.CloseHandle.argtypes = [w.HANDLE]
        startup, info = StartupInfo(), ProcessInfo()
        startup.cb = ctypes.sizeof(startup)
        startup.lpDesktop = desktop
        startup.dwFlags = 1
        startup.wShowWindow = 4
        command = ctypes.create_unicode_buffer(subprocess.list2cmdline(args))
        environment = ctypes.create_unicode_buffer("\0".join(f"{k}={v}" for k,v in sorted(env.items())) + "\0")
        if not self.api.CreateProcessW(str(Path(args[0]).resolve()), command, None, None, False,
                                       subprocess.CREATE_NO_WINDOW | 0x400, environment, str(cwd),
                                       ctypes.byref(startup), ctypes.byref(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        self.api.CloseHandle(info.thread)
        self.handle, self.pid, self.returncode = info.process, info.pid, None

    def poll(self):
        if self.returncode is not None:
            return self.returncode
        state = self.api.WaitForSingleObject(self.handle, 0)
        if state not in (0, 258):
            raise ctypes.WinError(ctypes.get_last_error())
        if state == 0:
            code = w.DWORD()
            if not self.api.GetExitCodeProcess(self.handle, ctypes.byref(code)):
                raise ctypes.WinError(ctypes.get_last_error())
            self.returncode = code.value
            self.api.CloseHandle(self.handle)
            self.handle = None
        return self.returncode

    def wait(self, timeout):
        if self.returncode is None:
            result = self.api.WaitForSingleObject(self.handle, round(timeout * 1000))
            if result == 258:
                raise subprocess.TimeoutExpired(str(self.pid), timeout)
            if result != 0:
                raise ctypes.WinError(ctypes.get_last_error())
        return self.poll()

    def terminate(self):
        if self.poll() is None and not self.api.TerminateProcess(self.handle, 1):
            raise ctypes.WinError(ctypes.get_last_error())
