# -*- coding: utf-8 -*-
"""把「模型缓存目录」搬到纯 ASCII 路径下 —— 中文安装目录的救命补丁。

问题背景（在 3050 笔记本上实测确认）
------------------------------------
paddle 的 C++ 推理引擎（paddle_inference）在 Windows 上用 ANSI 接口打开模型
文件。安装目录里只要出现非 ASCII 字符（`D:\\下载\\...`、`C:\\Users\\张三\\Desktop\\...`、
`...\\我的文档\\...`），建流水线时就会抛：

    RuntimeError: (NotFound) Cannot open file
    D:\\下载\\...\\official_models\\PP-DocLayoutV4\\inference.json
    [Hint: ... IsFileExists(prog_file_):0 != true:1]

而文件其实完好（实测：同一份 inference.json，中文路径下打不开，拷到
`%TEMP%` 就正常，用 ASCII 名字的目录联接指回中文目录也正常）。paddlex 那边
"Model files already exist" 的日志也不是骗人，权重一直是好的。

做法
----
安装目录含非 ASCII 字符时，在盘符根（或 %LOCALAPPDATA%）建一个纯英文名的
目录联接（junction）指向 `<ROOT>\\models`，再把模型缓存相关的环境变量都指到
这个英文路径上。程序照旧可以放在中文目录，权重不用搬家、也不用重下一遍。

注意：必须在 import paddle / paddlex 之前调用 `setup_env()`。
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

LINK_NAME = "PaddleOCR-VL-cache"
# 这些环境变量都指向 <ROOT>\models 底下的子目录，得一起改道
CACHE_ENV = ("PADDLE_PDX_CACHE_HOME", "HF_HOME", "MODELSCOPE_CACHE",
             "PADDLE_PDX_MODELSCOPE_CACHE")

__all__ = [
    "is_ascii_path",
    "models_dir",
    "ascii_cache_home",
    "ensure_cache_home",
    "setup_env",
    "describe",
]


def is_ascii_path(p) -> bool:
    """路径里有没有非 ASCII 字符（中文、全角符号、日文、emoji……）。"""
    try:
        str(p).encode("ascii")
        return True
    except (UnicodeEncodeError, AttributeError):
        return False


def models_dir(root) -> Path:
    return Path(root) / "models"


def _is_reparse_point(p) -> bool:
    """是不是 junction / symlink（Windows 上判断目录联接只能用属性位）。"""
    try:
        import ctypes

        FILE_ATTRIBUTE_REPARSE_POINT = 0x400
        attrs = ctypes.windll.kernel32.GetFileAttributesW(str(p))
        if attrs == -1:                      # INVALID_FILE_ATTRIBUTES
            return False
        return bool(attrs & FILE_ATTRIBUTE_REPARSE_POINT)
    except Exception:
        try:
            return os.path.islink(str(p))
        except Exception:
            return False


def _link_target(p) -> str:
    """读 junction 指向哪里；读不出来返回空串（老 Python 对 junction 支持不稳）。"""
    try:
        return os.readlink(str(p))
    except Exception:
        return ""


def _same_place(link: Path, target: Path) -> bool:
    """这个联接确实指着我们的 models 吗？（读不到目标就退化成"能看见模型目录"）"""
    def _norm(p):
        s = str(p)
        if s.startswith("\\\\?\\"):          # os.readlink 返回的样子：\\?\D:\...
            s = s[4:]
        try:
            return Path(s).resolve().as_posix().lower()
        except Exception:
            return s.replace("\\", "/").lower()

    tgt = _link_target(link)
    if tgt:
        return _norm(tgt) == _norm(target)
    try:
        return (link / "official_models").exists() == (target / "official_models").exists() \
            and (link / "official_models").exists()
    except Exception:
        return False


def _rm_link(link: Path) -> bool:
    """删掉目录联接本身（不动它指向的内容）。"""
    try:
        os.rmdir(str(link))                  # 对 junction 是"删链接"，不递归删内容
        return True
    except Exception:
        try:
            link.unlink()
            return True
        except Exception:
            return False


def _mklink(link: Path, target: Path) -> bool:
    """建目录联接。

    注意：必须用「列表形式 + 每个参数一个元素」调 cmd。把整条
    `mklink /J "a" "b"` 拼成一个字符串塞给 subprocess，Python 会给内部引号
    加反斜杠转义，cmd 那边的 mklink 直接报
    "The filename, directory name, or volume label syntax is incorrect."
    """
    try:
        link.parent.mkdir(parents=True, exist_ok=True)
        if _is_reparse_point(link) and not link.exists():
            # 悬空联接（目标被删/被搬走）：占着名字，得先拆掉才能重建
            _rm_link(link)
        r = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True, timeout=30,
            encoding="mbcs", errors="ignore")
        return r.returncode == 0 and link.exists()
    except Exception:
        return False


def _candidates(root) -> list:
    """候选位置，按优先级：装在同一块盘根目录 → %LOCALAPPDATA% → %PROGRAMDATA%。"""
    root = Path(root)
    out = []
    try:
        drive = root.anchor                      # 例如 "D:\\"
        if drive:
            out.append(Path(drive) / LINK_NAME)
    except Exception:
        pass
    for env, sub in (("LOCALAPPDATA", "cache"), ("PROGRAMDATA", "cache")):
        base = os.environ.get(env)
        if not base:
            continue
        try:
            out.append(Path(base) / "PaddleOCR-VL" / sub)
        except Exception:
            pass
    # 只留纯 ASCII 的候选（用户目录本身带中文时 %LOCALAPPDATA% 也没用）
    return [c for c in out if is_ascii_path(c)]


def ascii_cache_home(root, log=None):
    """已有的 ASCII 缓存入口（不新建）；没有就返回 None。"""
    root = Path(root)
    want = models_dir(root)
    for c in _candidates(root):
        if c.exists() and _is_reparse_point(c) and _same_place(c, want):
            return c
    return None


def ensure_cache_home(root, log=None) -> Path:
    """保证有一个 ASCII 路径能用来看 models，返回它。

    - 安装目录本来就是纯 ASCII：直接返回 `<ROOT>\\models`，什么都不做。
    - 中文目录：找一个 ASCII 候选位置建 junction；已经指向本机 models 的复用。
    - 全都建不起来：退回 `<ROOT>\\models` 并打印警告（老行为，中文路径会报错）。
    """
    root = Path(root)
    want = models_dir(root)
    say = log or (lambda *a, **k: None)
    if is_ascii_path(root):
        return want

    say("[路径] 安装目录含中文（%s），paddle 的 C++ 推理引擎打不开中文路径下的模型文件。" % root)
    want.mkdir(parents=True, exist_ok=True)

    for c in _candidates(root):
        try:
            if c.exists():
                if _is_reparse_point(c):
                    if _same_place(c, want):
                        say("       复用已有的目录联接：%s → %s" % (c, want))
                        return c
                    say("       旧联接指向别处，重建：%s" % c)
                    if not _rm_link(c):
                        continue
                else:
                    # 是个真目录（不是我们建的），别动它，换下一个候选
                    say("       %s 是个真实目录，跳过" % c)
                    continue
            if _mklink(c, want):
                say("       已建目录联接：%s → %s" % (c, want))
                return c
            say("       建联接失败：%s" % c)
        except Exception as exc:
            say("       %s 不可用（%s）" % (c, exc))

    say("[路径] 警告：找不到可用的纯英文路径，仍用中文路径 —— 中文目录下建流水线会报 "
        "Cannot open file。建议把整个程序目录挪到 D:\\PaddleOCR-VL 这类纯英文路径下。")
    return want


def setup_env(root, log=None) -> Path:
    """把模型缓存相关环境变量指到 ASCII 路径上（必须在 import paddle 之前调）。"""
    home = ensure_cache_home(root, log=log)
    base = Path(root) / "models"
    os.environ["PADDLE_PDX_CACHE_HOME"] = str(home)
    os.environ["HF_HOME"] = str(home / "hf")
    os.environ["MODELSCOPE_CACHE"] = str(home / "modelscope")
    os.environ["PADDLE_PDX_MODELSCOPE_CACHE"] = str(home / "modelscope")
    if home != base:
        # paddlex 有些代码路径直接读 HOME 下的 .paddlex，一并改道，双保险
        os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
    return home


def describe(root) -> str:
    """给自检用的一句话说明。"""
    root = Path(root)
    if is_ascii_path(root):
        return "纯英文路径，正常"
    home = ascii_cache_home(root)
    if home:
        return "目录含中文，已用英文联接 %s 指到模型目录" % home
    return "目录含中文，且没建出英文联接 —— 建流水线会报 Cannot open file"
