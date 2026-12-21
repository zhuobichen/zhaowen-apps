# -*- coding: utf-8 -*-
"""构建 Lingtai.exe（PyInstaller 单文件、无控制台窗口）。

在 Lingtai/ 目录下运行:
    pip install pyinstaller pymupdf
    python build.py

产物: dist/Lingtai.exe（绿色免安装：数据与书架文件就存在 exe 同目录的 data/、books/）
说明: static/ 与 library/ 会一起打进 exe。library/files/ 里的电子书不进 Git 仓库；
      想连书一起打包，先执行 library/scripts/fetch-free-books.sh（或用旧的本地书库文件）。
"""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
NAME = "Lingtai"


def main():
    # PyInstaller 默认往用户目录写缓存（本机 .cache 可能不可写），统一重定向到仓库内
    os.environ.setdefault("PYINSTALLER_CONFIG_DIR", os.path.join(ROOT, ".pyinstaller-cache"))
    sep = os.pathsep
    debug_console = "--console" in sys.argv  # 调试用：保留控制台窗口 + 包名 LingtaiDebug
    name = "LingtaiDebug" if debug_console else NAME
    args = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean",
        "--onefile", "--console" if debug_console else "--windowed",
        "--name", name,
        "--icon", os.path.join(ROOT, "static", "img", "lingtai.ico"),
        "--add-data", os.path.join(ROOT, "static") + sep + "static",
        "--add-data", os.path.join(ROOT, "library") + sep + "library",
        "--hidden-import", "pymupdf",
        # pymupdf.table 里有一句 import pandas，PyInstaller 会顺着 pandas 把 scipy / torch /
        # onnxruntime 整条链打进来（实测 508MB）；这些本应用都用不到，全排掉
        "--exclude-module", "pandas",
        "--exclude-module", "numpy",
        "--exclude-module", "scipy",
        "--exclude-module", "torch",
        "--exclude-module", "onnxruntime",
        "--exclude-module", "matplotlib",
        "--exclude-module", "sympy",
        "--exclude-module", "cv2",
        "--exclude-module", "sklearn",
        "--exclude-module", "IPython",
        "--exclude-module", "pytest",
        "--exclude-module", "PIL",
        "--exclude-module", "tkinter",
        "--distpath", os.path.join(ROOT, "dist"),
        "--workpath", os.path.join(ROOT, "build"),
        "--specpath", os.path.join(ROOT, "build"),
        os.path.join(ROOT, "desktop.py"),
    ]
    subprocess.run(args, check=True, cwd=ROOT)
    print("构建完成:", os.path.join(ROOT, "dist", name + ".exe"))


if __name__ == "__main__":
    main()
