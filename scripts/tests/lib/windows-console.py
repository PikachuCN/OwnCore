"""Drive the real Windows setup prompt under ConPTY in a marked test tree.

Only anonymous pipes link the test runner and this process. Never print or save
a transcript, including on failure. Requires Python 3 on Windows 10 1809+.
"""
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path
import subprocess
import sys
import threading


class Startup(c.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR), ("title", w.LPWSTR),
        ("settings", w.DWORD * 8), ("show", w.WORD), ("reservedSize", w.WORD),
        ("reservedPtr", c.c_void_p), ("stdin", w.HANDLE), ("stdout", w.HANDLE),
        ("stderr", w.HANDLE), ("attributes", c.c_void_p),
    ]


class Process(c.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


def run():
    import msvcrt
    if sys.stdin.isatty() or sys.stdout.isatty() or not any(
        (root / ".owncore-temp-test-marker").is_file() and
        "owner=owncore-devctl" in (root / ".owncore-temp-test-marker").read_text().splitlines()
        for root in (Path.cwd(), *Path.cwd().parents)
    ):
        raise RuntimeError("An isolated test directory and private pipes are required")
    kernel = c.WinDLL("kernel32", use_last_error=True)
    # An inherited redirected standard stream can take precedence over the new
    # console. Keep the runner's pipe descriptors private to this process.
    kernel.FreeConsole()
    for stream in (-10, -11, -12):
        kernel.SetStdHandle(stream, None)
    size = c.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, 1, 0, c.byref(size))
    attributes = c.create_string_buffer(size.value)
    if not kernel.InitializeProcThreadAttributeList(attributes, 1, 0, c.byref(size)):
        raise c.WinError(c.get_last_error())
    startup, proc, console = Startup(), Process(), w.HANDLE()
    startup.cb = c.sizeof(startup)
    startup.attributes = c.addressof(attributes)
    incoming, outgoing = os.pipe(), os.pipe()
    try:
        if kernel.CreatePseudoConsole(240 | (48 << 16), w.HANDLE(msvcrt.get_osfhandle(incoming[0])),
                                      w.HANDLE(msvcrt.get_osfhandle(outgoing[1])), 0, c.byref(console)):
            raise RuntimeError("CreatePseudoConsole failed")
        os.close(incoming[0])
        os.close(outgoing[1])
        if not kernel.UpdateProcThreadAttribute(attributes, 0, 0x20016, console, c.sizeof(console), None, None):
            raise c.WinError(c.get_last_error())
        command = c.create_unicode_buffer(subprocess.list2cmdline(sys.argv[1:]))
        if not kernel.CreateProcessW(None, command, None, None, False, 0x80000, None, None,
                                     c.byref(startup), c.byref(proc)):
            raise c.WinError(c.get_last_error())
        kernel.CloseHandle(w.HANDLE(proc.thread))

        def relay(source, destination):
            try:
                while chunk := os.read(source, 4096):
                    os.write(destination, chunk)
            except OSError:
                pass

        reader = threading.Thread(target=relay, args=(outgoing[0], sys.stdout.fileno()), daemon=True)
        reader.start()

        def send():
            relay(sys.stdin.fileno(), incoming[1])
            os.close(incoming[1])

        writer = threading.Thread(target=send, daemon=True)
        writer.start()
        handle = w.HANDLE(proc.process)
        # The parent closes the input pipe to simulate closing the launcher.
        while kernel.WaitForSingleObject(handle, 100) == 258:
            if not writer.is_alive():
                kernel.ClosePseudoConsole(console)
                console = None
                kernel.WaitForSingleObject(handle, 10000)
                break
        result = w.DWORD()
        kernel.GetExitCodeProcess(handle, c.byref(result))
        kernel.CloseHandle(handle)
        return result.value
    finally:
        if console:
            kernel.ClosePseudoConsole(console)
        kernel.DeleteProcThreadAttributeList(attributes)


if __name__ == "__main__":
    sys.exit(run())
