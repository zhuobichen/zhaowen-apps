# -*- coding: utf-8 -*-
"""灵台 桌面启动器：起本地服务 + 打开一个应用窗口。

- 源码运行:  python desktop.py
- 打包后:    双击 Lingtai.exe
- 调试参数:  --no-open（只起服务不弹窗） / --port N

窗口优先用 Edge / Chrome 的 --app 模式（无地址栏），关窗即退出；
找不到就退回系统默认浏览器。
"""
import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser


def _ensure_stdio():
    """打包成窗口程序后 sys.stdout / sys.stderr 是 None；print / traceback 会炸。
    统一重定向到 exe 同目录的 data/lingtai.log（失败就丢弃）。"""
    if sys.stdout is not None and sys.stderr is not None:
        return
    try:
        base = os.path.dirname(os.path.abspath(sys.executable))
        d = os.path.join(base, "data")
        os.makedirs(d, exist_ok=True)
        log = open(os.path.join(d, "lingtai.log"), "a", encoding="utf-8")
    except Exception:
        log = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = log
    if sys.stderr is None:
        sys.stderr = log


_ensure_stdio()

from server.app import Server  # noqa: E402
from server.routes import Handler  # noqa: E402


def _find_port(start=8769):
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError("找不到可用端口")


def _browser_exe():
    env = os.environ
    candidates = [
        os.path.join(env.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                     "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(env.get("ProgramFiles", r"C:\Program Files"),
                     "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(env.get("LOCALAPPDATA", ""),
                     "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(env.get("ProgramFiles", r"C:\Program Files"),
                     "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return ""


def _profile_dir():
    """应用窗口单独的 profile：关窗即退出，不干扰日常浏览器。"""
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    d = os.path.join(base, "Lingtai", "browser-profile")
    os.makedirs(d, exist_ok=True)
    return d


def main():
    args = sys.argv[1:]
    no_open = "--no-open" in args
    port = None
    for i, a in enumerate(args):
        if a == "--port" and i + 1 < len(args):
            try:
                port = int(args[i + 1])
            except ValueError:
                pass
    if port is None:
        port = _find_port()

    srv = Server(("127.0.0.1", port), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = "http://127.0.0.1:{}/".format(port)

    if no_open:
        print("灵台已启动: " + url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            srv.shutdown()
        return

    exe = _browser_exe()
    if exe:
        proc = subprocess.Popen([
            exe,
            "--app=" + url,
            "--user-data-dir=" + _profile_dir(),
            "--window-size=1300,880",
            "--no-first-run",
        ])
        proc.wait()          # 关窗即退出整个程序
        srv.shutdown()
    else:
        webbrowser.open(url)
        print("灵台已启动: " + url + "（关掉这个窗口即停止服务）")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            srv.shutdown()


if __name__ == "__main__":
    main()
