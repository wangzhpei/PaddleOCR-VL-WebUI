"""本地模型权重完整性校验（install_check.py 与 webui/app.py 共用）。

为什么要这个模块
----------------
paddlex 判断「模型已经下载过」只看**目录存不存在**，日志原话是：

    Model files already exist. Using cached files. To redownload,
    please delete the directory manually.

于是一次中断的下载（断网、关窗口、杀进程）会留下一个只有壳的目录。之后
每次启动都跳过下载，接着在 paddle_inference.Config() 里炸：

    RuntimeError: (NotFound) Cannot open file ...\\PP-DocLayoutV4\\inference.json

对用户来说，最终只表现为一句「解析失败」或一个 HTTP 500，完全看不出是哪个
模型残了。这里把判据从「目录在不在」换成「权重文件全不全」。

不依赖 paddle / paddlex，纯文件系统检查，装环境之前就能跑。
"""
from __future__ import annotations

from pathlib import Path

MB = 1 << 20
# 静态推理模型的必需文件。paddle 3.x 的 PIR 格式只有 inference.json（程序结构）
# 和 inference.pdiparams（权重）两件，老 fluid 格式才多一个 inference.pdmodel；
# 实测 3.x 模型目录里没有 .pdmodel，所以它不能当必需项，只能当“有就要非空”。
STATIC_REQUIRED = ("inference.json", "inference.pdiparams")
STATIC_MIN_SIZE = {"inference.json": 1 << 10,          # 1 KB
                   "inference.pdiparams": 1 * MB}
STATIC_OPTIONAL = ("inference.pdmodel",)
# 权重类文件：这些是 0 字节就一定是下崩了
WEIGHT_SUFFIX = (".pdmodel", ".pdiparams", ".safetensors", ".bin", ".onnx", ".pt", ".pth")
# 非 static 模型（VLM 一类）的体量下限，低于这个数基本可以判定没下完
VLM_MIN_TOTAL = 20 * MB


def _walk(d: Path):
    out = []
    try:
        for p in d.rglob("*"):
            try:
                if p.is_file():
                    out.append(p)
            except OSError:
                continue
    except OSError:
        pass
    return out


def inspect_model(d: Path) -> dict:
    """看一个模型目录是不是完整的。

    返回 {name, path, ok, reason, files, mb, max_mb, missing}。
    """
    d = Path(d)
    files = _walk(d)
    sizes = []
    for f in files:
        try:
            sizes.append((f, f.stat().st_size))
        except OSError:
            sizes.append((f, 0))
    total = sum(s for _, s in sizes)
    biggest = max([s for _, s in sizes] or [0])
    info = {
        "kind": "dir",
        "name": d.name,
        "path": str(d),
        "ok": True,
        "reason": "",
        "files": len(files),
        "mb": round(total / MB, 1),
        "max_mb": round(biggest / MB, 1),
        "missing": [],
    }

    if not files:
        info["ok"] = False
        info["reason"] = "目录是空的，一个文件都没有"
        return info

    names = {f.name for f in files}
    size_of = {f.name: s for f, s in sizes}
    # 有 inference.json / inference.pdiparams / 旧的 inference.pdmodel 任一，就按静态推理模型判
    is_static = any(n in names for n in (STATIC_REQUIRED + STATIC_OPTIONAL))

    if is_static:
        missing = [n for n in STATIC_REQUIRED if n not in names]
        small = [n for n in STATIC_REQUIRED
                 if n in names and size_of.get(n, 0) < STATIC_MIN_SIZE[n]]
        empty_opt = [n for n in STATIC_OPTIONAL if n in names and size_of.get(n, 0) == 0]
        if missing or small or empty_opt:
            info["ok"] = False
            info["missing"] = missing + small + empty_opt
            bits = []
            if missing:
                bits.append("缺 %s" % "、".join(missing))
            if small:
                bits.append("%s 太小（下崩了）" % "、".join(
                    "%s %.1f KB" % (n, size_of.get(n, 0) / 1024.0) for n in small))
            if empty_opt:
                bits.append("%s 是 0 字节" % "、".join(empty_opt))
            info["reason"] = "静态推理模型不完整：" + "；".join(bits)
            return info
    else:
        # VLM / safetensors 类：没有 inference.json，靠体量判断
        if biggest < MB or total < VLM_MIN_TOTAL:
            info["ok"] = False
            info["reason"] = ("没有可用的权重文件（共 %d 个文件 / %.1f MB，最大 %.1f MB）"
                              % (len(files), info["mb"], info["max_mb"]))
            return info
        weights = [f.name for f, s in sizes
                   if s == 0 and f.suffix.lower() in WEIGHT_SUFFIX]
        if weights:
            info["ok"] = False
            info["missing"] = weights
            info["reason"] = "权重文件是 0 字节：%s" % "、".join(weights[:3])
            return info

    # 通用：关键 json 是空的也算残
    empty_json = [f.name for f, s in sizes
                  if s == 0 and f.suffix.lower() == ".json"]
    if empty_json:
        info["ok"] = False
        info["reason"] = "有 0 字节的 json：%s" % "、".join(empty_json[:3])
    return info


def scan_models(models_dir) -> list:
    """扫 models/official_models 下每个条目，返回检查结果列表。

    除了目录，也会把根下散落的**文件**算进来：paddlex 判断“已下载”只用
    os.path.exists()，一个叫 PP-DocLayoutV4 的文件同样会被当成“模型已存在”，
    然后永久跳过下载。这种残局必须能报出来，否则两边各说各话。
    """
    root = Path(models_dir)
    if not root.is_dir():
        return []
    out = []
    for d in sorted(root.iterdir(), key=lambda x: x.name.lower()):
        try:
            if d.is_dir():
                out.append(inspect_model(d))
            elif d.is_file():
                size = d.stat().st_size
                out.append({
                    "kind": "file",
                    "name": d.name,
                    "path": str(d),
                    "ok": False,
                    "reason": "这里应该是一个目录，实际落了个同名文件（下载/解压残留）",
                    "files": 1,
                    "mb": round(size / MB, 2),
                    "max_mb": round(size / MB, 2),
                    "missing": [],
                })
        except OSError:
            continue
    return out


def broken(results) -> list:
    return [r for r in (results or []) if not r.get("ok")]


def fix_hint(path: str) -> str:
    """给用户一句能照着敲的修复指令（不执行，只描述）。"""
    return ('删掉这个目录再重跑 install.bat，它会重新下载：\n'
            '            rmdir /s /q "%s"' % path)
