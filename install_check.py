"""PaddleOCR-VL WebUI 安装自检 / 识别冒烟测试。

三种用法（都由 install.bat 调用，也可以自己跑）：

  .venv\\Scripts\\python.exe install_check.py
      只检查：Python 版本、依赖是否装全、Paddle 是否能用 GPU。

  .venv\\Scripts\\python.exe install_check.py --preload
      在检查之外，额外把识别权重下载到 models/ 并**真跑一次识别**（约 2 GB，只下一次）。

  .venv\\Scripts\\python.exe install_check.py --detect-cuda
      打印这台机器该装哪个 PaddlePaddle 构建（cu129 / cu126 / cu118 / cpu），给 install.bat 用。

  .venv\\Scripts\\python.exe install_check.py --verify-gpu
      安装后体检：有 N 卡却装了 CPU 版时退出码 2（install.bat 会自动补装 GPU 轮子）。

  .venv\\Scripts\\python.exe install_check.py --verify-extras
      检查 paddlex 的 ocr 扩展依赖是否齐全；缺包时退出码 3（install.bat 会自动补装）。
      不查这一项的话，缺包只会在真正上传 PDF 时表现为一句笼统的
      “A dependency error occurred during pipeline creation”。

  .venv\\Scripts\\python.exe install_check.py --smoke
      装完的最后一关：按 webui/app.py 的顺序导一遍（torch → paddle → paddlex →
      PaddleOCRVL）并真算一次矩阵乘，退出码 0 才算这套环境能跑。

  .venv\\Scripts\\python.exe install_check.py --check-models
      只查 models/official_models 下的权重是否完整；有残目录时退出码 4。
      背景：paddlex 只看「目录在不在」就认为模型下载好了，一次中断的下载会留下
      空壳目录，之后每次启动都跳过下载、然后在 paddle_inference 里报
      “Cannot open file ...\\inference.json”。这里把判据换成「文件全不全」。

  .venv\\Scripts\\python.exe install_check.py --fix-models
      把 --check-models 判出来的残局删掉（模型目录下缺文件的目录、或落成文件的残渣），
      删完重跑 install.bat 就会重新下载。

  .venv\\Scripts\\python.exe install_check.py --fetch-models
      不走 paddlex 自带下载器，自己把官方 tar 取回来：临时文件放在 models/.cache
      （同盘，move 只是改名）、解压异常逐个记录、落盘后用 model_check 校验，
      不合格就删掉，绝不留“目录在、文件不全”的残局。
      默认取 PP-DocLayoutV4 + PaddleOCR-VL-1.8，可用 --model 指定、--from-file
      用本地已下好的 *_infer.tar、--url 换源。

返回码：0 通过，1 有致命问题，2 有 N 卡却是 CPU 版飞桨，3 缺 paddlex 扩展依赖，
        4 本地模型权重不完整（空壳目录 / 残文件），5 --fetch-models 取权重失败。
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# 模型缓存都落在工程内的 models/，方便整个目录拷走。
# 但安装目录含中文时 paddle 的 C++ 引擎打不开那些文件（Cannot open file），
# 这时 path_guard 会在盘符根建一个纯英文名的目录联接指过来。
try:
    sys.path.insert(0, str(ROOT))
    import path_guard as _path_guard
except Exception:                                    # 老版本没带这个文件就按老行为
    _path_guard = None
if _path_guard is not None:
    try:
        CACHE_HOME = _path_guard.setup_env(ROOT, log=lambda s: print(s))
    except Exception as _exc:
        CACHE_HOME = ROOT / "models"
        print("[路径] 改道失败（%s），仍用 %s" % (_exc, CACHE_HOME))
else:
    CACHE_HOME = ROOT / "models"
    os.environ.setdefault("PADDLE_PDX_CACHE_HOME", str(CACHE_HOME))
    os.environ.setdefault("HF_HOME", str(ROOT / "models" / "hf"))
    os.environ.setdefault("MODELSCOPE_CACHE", str(ROOT / "models" / "modelscope"))
# 权重源：优先用 install.bat 探测后写下的 net.env，读不到才退回 BOS
try:
    import sys as _sys

    _sys.path.insert(0, str(ROOT))
    from net_detect import read_env as _read_net_env

    os.environ.setdefault(
        "PADDLE_PDX_MODEL_SOURCE", (_read_net_env(ROOT).get("PADDLE_PDX_MODEL_SOURCE") or "BOS")
    )
except Exception:
    os.environ.setdefault("PADDLE_PDX_MODEL_SOURCE", "BOS")
os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
os.environ.setdefault("PADDLEOCR_HOME", str(ROOT))
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

# torch 必须先于 paddle 导入（与 webui/app.py 同一处理）：反过来 torch 的 _C
# 会因 DLL 冲突加载失败，而 paddlex → modelscope 在 import 阶段就依赖 torch。
if os.environ.get("OCR_WEB_SKIP_TORCH") != "1":
    try:
        import torch  # noqa: F401
    except Exception:
        pass

# paddle 导入时会 `where ccache` 找编译器，找不到就在报告里吐一行 INFO: ... 噪音；
# 顺便把 “No ccache found” 的 UserWarning 压掉，让 _install_report.txt 干净可读。
import warnings

warnings.filterwarnings("ignore", message="No ccache found.*")
_orig_check_output = subprocess.check_output


def _quiet_check_output(*args, **kwargs):
    cmd = args[0] if args else kwargs.get("args")
    if (isinstance(cmd, (list, tuple)) and len(cmd) == 2
            and cmd[0] in ("where", "which") and cmd[1] == "ccache"):
        raise FileNotFoundError("ccache not installed")
    return _orig_check_output(*args, **kwargs)


subprocess.check_output = _quiet_check_output

# (import 名, pip 包名) —— 缺失即致命
REQUIRED = [
    ("torch", "torch"),
    ("paddle", "paddlepaddle-gpu"),
    ("paddleocr", "paddleocr"),
    ("paddlex", "paddlex"),
    ("flask", "Flask"),
    ("markdown", "Markdown"),
    ("docx", "python-docx"),
    ("openpyxl", "openpyxl"),
    ("pypdfium2", "pypdfium2"),
    ("reportlab", "reportlab"),
    ("PIL", "pillow"),
    ("numpy", "numpy"),
    ("cv2", "opencv-contrib-python"),
    # paddlex 的 ocr 扩展依赖（PaddleOCR-VL 管线类上的 @pipeline_requires_extra("ocr")）
    ("bs4", "beautifulsoup4"),
    ("einops", "einops"),
    ("ftfy", "ftfy"),
    ("latex2mathml", "latex2mathml"),
    ("premailer", "premailer"),
    ("regex", "regex"),
    ("sklearn", "scikit-learn"),
    ("scipy", "scipy"),
    ("sentencepiece", "sentencepiece"),
    ("tiktoken", "tiktoken"),
    ("tokenizers", "tokenizers"),
]

# 缺失只影响个别功能，不致命
OPTIONAL = [
    ("opencc", "opencc-python-reimplemented", "简繁互通（术语库里的繁简互查）"),
]


def _run(cmd) -> str:
    try:
        return subprocess.run(
            cmd, capture_output=True, text=True, timeout=25, encoding="utf-8", errors="ignore"
        ).stdout or ""
    except Exception:
        return ""


def _smi(args=None, tries: int = 3) -> str:
    """跑 nvidia-smi，没输出就重试。

    笔记本（Optimus）上刚开机 / 独显还在休眠时，nvidia-smi 第一次可能一个字
    都不吐；只问一次会误判成「没有显卡」，然后整台机器装上 CPU 版。
    """
    cmd = ["nvidia-smi"] + list(args or [])
    for i in range(tries):
        out = _run(cmd)
        if out.strip():
            return out
        if i + 1 < tries:
            time.sleep(1.5)
    return ""


def _nvidia_names() -> list:
    """不用 nvidia-smi 的判法：Windows 自己认到的 NVIDIA 适配器名字。"""
    out = _run(["powershell", "-NoProfile", "-Command",
                "(Get-CimInstance Win32_VideoController).Name"])
    names = [x.strip() for x in (out or "").splitlines() if x.strip()]
    return [n for n in names if "nvidia" in n.lower()]


def _driver_major(drv: str) -> int:
    m = re.match(r"(\d+)\.(\d+)", drv.strip().splitlines()[0] if drv.strip() else "")
    return int(m.group(1)) if m else 0


def _tag_from_driver(major: int) -> str:
    if major >= 576:      # 驱动 576+ 覆盖 CUDA 12.9 及以后
        return "cu129"
    if major >= 560:      # 560+ 覆盖 CUDA 12.6
        return "cu126"
    if major >= 452:      # 452+ 覆盖 CUDA 11.8
        return "cu118"
    return ""


def _decide():
    """返回 (构建标签, 诊断信息)。标签为空表示判不出来（按 CPU 处理）。"""
    info = {"gpu": "", "vram": "", "driver": "", "cuda": "", "via": "", "why": ""}

    row = _smi(["--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"]).strip()
    if row:
        parts = [x.strip() for x in row.splitlines()[0].split(",")]
        info["gpu"] = parts[0] if parts else ""
        info["driver"] = parts[1] if len(parts) > 1 else ""
        info["vram"] = parts[2] if len(parts) > 2 else ""

    m = re.search(r"CUDA Version\s*:\s*(\d+)\.(\d+)", _smi(tries=1) if row else "")
    if m:
        info["cuda"] = "%s.%s" % (m.group(1), m.group(2))
        v = (int(m.group(1)), int(m.group(2)))
        tag = ("cu129" if v >= (12, 9) else
               "cu126" if v >= (12, 6) else
               "cu118" if v >= (11, 8) else "")
        if tag:
            info["via"] = "nvidia-smi CUDA version"
            info["why"] = "driver reports CUDA %s.%s" % v
            return tag, info

    if info["driver"]:
        tag = _tag_from_driver(_driver_major(info["driver"]))
        if tag:
            info["via"] = "driver version"
            info["why"] = "driver %s -> %s" % (info["driver"], tag)
            return tag, info
        info["why"] = "driver %s is older than 452 (CUDA 11.8 minimum)" % info["driver"]
        return "", info

    # nvidia-smi 一个字都没说：再看 Windows 自己认到的卡
    nv = _nvidia_names()
    if nv:
        info["gpu"] = nv[0]
        info["via"] = "windows device list (nvidia-smi gave no output)"
        info["why"] = ("nvidia-smi did not answer, but an NVIDIA adapter is present - "
                       "assuming cu118; if the GPU build then fails, rerun with: install.bat cpu")
        return "cu118", info

    info["why"] = "no NVIDIA adapter found on this machine"
    return "", info


def detect_cuda() -> None:
    """给 install.bat 用：只打印构建标签（cu129 / cu126 / cu118 / cpu）。"""
    tag, _info = _decide()
    print(tag or "cpu")


def detect_info() -> None:
    """打印一段 ASCII 诊断，install.bat 会同时写进 _install_report.txt。"""
    tag, info = _decide()
    print("GPU    : %s" % (info.get("gpu") or "(nvidia-smi gave no answer)"))
    print("VRAM   : %s" % (info.get("vram") or "?"))
    print("Driver : %s" % (info.get("driver") or "(unknown)"))
    print("CUDA   : %s" % (info.get("cuda") or "n/a"))
    print("Source : %s" % (info.get("via") or "-"))
    print("Reason : %s" % (info.get("why") or "-"))
    print("Build  : %s" % (tag or "cpu"))


# 0.9B 的 PaddleOCR-VL 加版面模型实际占 5 GB 上下，但 6 GB 的卡要跟桌面抢显存，
# 跑起来照样 OOM。门槛定在 8 GB：>= 8 GB 用 GPU，低于 8 GB 一律 CPU / 在线。
# 8 GB 卡在 Windows 上常报 8188 MiB（=7.99 GB），门槛取 7.5 才不会误判。
VRAM_MIN_GB = 7.5


def total_vram_gb() -> float:
    """GPU 总显存（GB）。nvidia-smi 给的是 "4096 MiB" 这种，也认 "8 GB"。

    nvidia-smi 不出声时（常见于驱动刚装、PATH 没刷新的机器）退一步问 paddle，
    两条路都拿不到才返回 0（= 判不出来）。
    """
    try:
        _tag, info = _decide()
        s = str(info.get("vram") or "")
        m = re.search(r"(\d+(?:\.\d+)?)", s)
        if m:
            num = float(m.group(1))
            low = s.lower()
            if "gib" in low or "gb" in low:
                return round(num, 1)
            return round(num / 1024.0, 1)            # MiB / MB -> GB
    except Exception:
        pass
    try:
        import paddle

        props = paddle.device.cuda.get_device_properties(0)
        gb = float(getattr(props, "total_memory", 0) or 0) / (1024.0 ** 3)
        if gb > 0:
            return round(gb, 1)
    except Exception:
        pass
    return 0.0


def local_capability():
    """这台机器能不能跑本地识别（只有 GPU 一条路，v2.1.12 起 CPU 那条拆了）。

    返回 (ok, reason)。显存 >= 8 GB 且飞桨是 CUDA 版才有本地；否则整台机器
    只提供「在线」识别 —— 4 GB 的卡在 CPU 上一页要好几分钟，不如不给。
    """
    try:
        import paddle
    except Exception as exc:
        return False, "没装 PaddlePaddle（%s），只能用「在线」识别" % exc
    try:
        if not paddle.is_compiled_with_cuda():
            nv = ""
            try:
                nv = (_smi(["--query-gpu=name", "--format=csv,noheader"], tries=2) or "").strip()
            except Exception:
                nv = ""
            if nv:
                return False, ("装了 CPU 版 PaddlePaddle（显卡 %s 没被用上），本地识别不可用；"
                               "重跑 install.bat 装 GPU 版，在那之前用「在线」识别" % nv.splitlines()[0])
            return False, "这台机器没有可用的 NVIDIA 显卡，本地识别不可用，只能用「在线」识别"
        if paddle.device.cuda.device_count() < 1:
            return False, "飞桨是 CUDA 版但认不到显卡（驱动没装好？），只能用「在线」识别"
    except Exception as exc:
        return False, "探测显卡失败（%s），只能用「在线」识别" % exc
    gb = total_vram_gb()
    if gb and gb < VRAM_MIN_GB:
        return False, ("显卡显存只有 %.1f GB，本地识别至少要 8 GB（0.9B 模型加版面模型实测占 5 GB "
                       "上下，4 GB 的卡连第一个 4 GB 都放不下，直接 OOM）。"
                       "这台机器只提供「在线」识别；换 >= 8 GB 的卡才会出现「本地」选项" % gb)
    return True, ("" if gb else "读不到显存，先按 GPU 试，OOM 时请改用在线识别")


def choose_device(log=print) -> str:
    """冒烟测试用哪个设备：能跑本地就 gpu:0，不能就返回空串（不跑冒烟）。"""
    ok, reason = local_capability()
    if not ok:
        log("      %s" % reason)
        log("      跳过本地识别冒烟（本机不再支持 CPU 识别）")
        return ""
    gb = total_vram_gb()
    if not gb:
        log("      读不到显存，先按 GPU 试；万一 OOM 会给出改用在线识别的提示")
    return "gpu:0"


def has_nvidia() -> bool:
    """这台机器有没有 NVIDIA 独显（nvidia-smi 或 Windows 设备列表任一认到就算）。"""
    if _smi(["--query-gpu=name", "--format=csv,noheader"], tries=2).strip():
        return True
    return bool(_nvidia_names())


def verify_gpu() -> int:
    """安装完体检：0 = 正常；2 = 有 N 卡却装着 CPU 版（必须补装 GPU 轮子）。

    探测只在安装那一刻做一次，笔记本独显休眠就会漏判，整台机器就装上
    CPU 版、本地识别彻底不可用。所以装完再验一次：只要机器确实有 N 卡而
    paddle 不是 CUDA 版，就让 install.bat 自动补装。
    """
    cuda = False
    ver = "?"
    try:
        import paddle
        cuda = bool(paddle.is_compiled_with_cuda())
        ver = getattr(paddle, "__version__", "?")
    except Exception as exc:
        print("paddle import failed: %s" % exc)
    nv = has_nvidia()
    print("nvidia card : %s" % ("yes" if nv else "no"))
    print("paddle      : %s (%s build)" % (ver, "cuda" if cuda else "cpu"))
    if nv and not cuda:
        print("verdict     : an NVIDIA card is present but the CPU build got installed")
        return 2
    print("verdict     : ok")
    return 0


def _missing_extra_deps(extra: str) -> list:
    """paddlex 的 <extra> 组里哪些依赖还没装（装齐返回空列表）。"""
    try:
        from paddlex.utils.deps import _get_extras, is_dep_available
    except Exception as exc:
        return ["(paddlex cannot be imported: %s)" % exc]
    specs = (_get_extras() or {}).get(extra) or []
    missing = []
    for spec in specs:
        try:
            ok = is_dep_available(spec, check_version=True)
        except Exception:
            ok = False
        if not ok:
            # "scipy>=1.9,<2" -> "scipy"（给人看的包名）
            name = re.split(r"[<>=!~\[; ]", str(spec).strip())[0].strip()
            if name not in missing:
                missing.append(name)
    return missing


def verify_extras() -> int:
    """0 = paddlex 的 ocr 依赖齐全；3 = 缺包（本地识别一定建不起流水线）。

    PaddleOCR-VL 的管线类上有 @pipeline_requires_extra("ocr"），paddlex 在建流水
    线时若发现这组依赖缺任何一个，就抛 DependencyError；paddleocr 又把它包成一句
    笼统的 “A dependency error occurred during pipeline creation”。结果就是用户上传
    PDF 只看到这句话，完全不知道缺什么。装完就查一次，缺什么当场补。
    """
    print("[extras] paddlex ocr dependencies")
    try:
        import paddle  # noqa: F401
        from paddlex.utils.deps import is_extra_available
    except Exception as exc:
        print("  [FAIL] import paddle/paddlex failed: %r" % (exc,))
        print("         (torch has to be imported before paddle - see the shim at the top)")
        return 3
    if is_extra_available("ocr"):
        print("  verdict: ok - all ocr dependencies are present")
        return 0
    missing = _missing_extra_deps("ocr")
    print("  [MISSING] %d package(s):" % len(missing))
    for name in missing:
        print("            - %s" % name)
    print("  fix    : pip install \"paddlex[ocr]==3.8.0\"   (or rerun install.bat)")
    return 3


def smoke() -> int:
    """装完的最后一关：按 webui/app.py 的导入顺序走一遍，并真算一次。

    顺序很关键：torch 必须在 paddle 之前加载，否则 torch 的 _C 会因 libiomp5md
    的 DLL 冲突报 “DLL load failed while importing _C”，而 paddlex → modelscope
    在 import 阶段就依赖 torch，于是 paddlex 也一起崩。
    """
    print("[smoke] import order + compute")
    try:
        import torch  # noqa: F401

        print("  torch      : %s" % torch.__version__)
    except Exception as exc:
        print("  torch      : SKIP (%s)" % type(exc).__name__)
    try:
        import paddle

        cuda = bool(paddle.is_compiled_with_cuda())
        print("  paddle     : %s (cuda build: %s)" % (paddle.__version__, cuda))
    except Exception as exc:
        print("  paddle     : [FAIL] %r" % (exc,))
        return 1
    try:
        import paddlex

        print("  paddlex    : %s" % paddlex.__version__)
    except Exception as exc:
        print("  paddlex    : [FAIL] %r" % (exc,))
        return 1
    try:
        from paddleocr import PaddleOCRVL  # noqa: F401

        print("  PaddleOCRVL: import ok")
    except Exception as exc:
        print("  PaddleOCRVL: [FAIL] %r" % (exc,))
        return 1
    try:
        if cuda:
            paddle.set_device("gpu:0")
            x = paddle.to_tensor([[1.0, 2.0], [3.0, 4.0]], place=paddle.CUDAPlace(0))
            got = paddle.matmul(x, x).numpy().tolist()
            print("  cuda matmul: ok %s  (devices: %d)" % (got, paddle.device.cuda.device_count()))
        else:
            x = paddle.to_tensor([[1.0, 2.0], [3.0, 4.0]])
            print("  cpu  matmul: ok %s" % (paddle.matmul(x, x).numpy().tolist(),))
    except Exception as exc:
        print("  compute    : [FAIL] %r" % (exc,))
        return 1
    print("  verdict    : ok")
    return 0


def _has(mod: str) -> bool:
    import importlib.util

    try:
        return importlib.util.find_spec(mod) is not None
    except Exception:
        return False


def check_deps() -> bool:
    print("[1/3] Python 与依赖")
    print("      解释器 : %s" % sys.executable)
    print("      版本   : %s" % sys.version.split()[0])
    if sys.version_info[:2] != (3, 11):
        print("      [警告] 本项目在 3.11 上验证；其它版本可能装不上 Paddle。")

    missing = [(mod, pip) for mod, pip in REQUIRED if not _has(mod)]
    if missing:
        print("      [缺失] 以下依赖没装：")
        for _mod, pip in missing:
            print("             - %s" % pip)
        print("      解决   : 重跑 install.bat，或 .venv\\Scripts\\python.exe -m pip install -r requirements.txt")
        return False
    print("      核心依赖 : 全部就位（%d 项）" % len(REQUIRED))

    lack = [(mod, pip, why) for mod, pip, why in OPTIONAL if not _has(mod)]
    if lack:
        print("      可选依赖 : 缺 %d 项（不影响识别与校对）" % len(lack))
        for _mod, pip, why in lack:
            print("             - %s  → %s" % (pip, why))
    else:
        print("      可选依赖 : 全部就位")
    return True


def check_paddle() -> bool:
    print("[2/3] PaddlePaddle")
    try:
        import paddle
    except Exception as exc:
        print("      [失败] import paddle 出错：%r" % (exc,))
        return False
    print("      版本   : %s" % paddle.__version__)
    cuda = bool(paddle.is_compiled_with_cuda())
    print("      GPU 构建: %s" % ("是" if cuda else "否（CPU 版，识别会很慢）"))
    if cuda:
        try:
            n = paddle.device.cuda.device_count()
            print("      GPU 数量: %d" % n)
            if n:
                print("      第 0 号  : %s" % paddle.device.cuda.get_device_name(0))
        except Exception as exc:
            print("      GPU 查询失败: %r" % (exc,))
        for tag, val in (("CUDA", getattr(paddle.version, "cuda", lambda: "")()), ("cuDNN", getattr(paddle.version, "cudnn", lambda: "")())):
            if val:
                print("      %-7s: %s" % (tag, val))
    return cuda


def _make_sample_image(path: Path) -> None:
    """造一张带中英文的图，用来真跑一次识别。"""
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (1000, 620), "white")
    draw = ImageDraw.Draw(img)

    def font(size: int):
        for name in ("msyh.ttc", "simsun.ttc", "arial.ttf"):
            try:
                return ImageFont.truetype(name, size)
            except Exception:
                continue
        try:
            return ImageFont.load_default()
        except Exception:
            return None

    big, small = font(44), font(30)
    draw.text((60, 70), "PaddleOCR-VL WebUI", fill="black", font=big)
    draw.text((60, 170), "安装自检：识别这一行中文，说明流程通了。", fill="black", font=small)
    draw.text((60, 240), "If you can read this line, OCR works.", fill="black", font=small)
    draw.line((60, 320, 940, 320), fill="black", width=2)
    draw.text((60, 360), "Page 1 - install_check.py", fill="gray", font=small)
    img.save(str(path))


def models_dir() -> Path:
    return ROOT / "models" / "official_models"


def check_models(quiet: bool = False) -> bool:
    """查 models/official_models 下每个模型目录的权重是否完整。

    paddlex 只看目录在不在就跳过下载，所以「目录存在、文件没下全」的空壳不会
    自己恢复：每次启动都跳过下载，然后在 paddle_inference.Config() 里报
    Cannot open file ...\\inference.json。必须在安装期就把这种目录揪出来。
    """
    try:
        from model_check import scan_models, broken
    except Exception as exc:            # 缺文件时不要因此判定安装失败
        print("      [提示] 模型完整性检查不可用（%r）" % (exc,))
        return True
    res = scan_models(models_dir())
    if not res:
        if not quiet:
            print("      本地模型 : 还没有权重目录（--preload 时会自动下载，约 2 GB）")
        return True
    bad = broken(res)
    if bad:
        print("      [失败] 有 %d 个条目不能用：目录在、权重没下全（或落成了文件）" % len(bad))
        for r in bad:
            print("             · %s：%s" % (r["name"], r["reason"]))
            print("               路径：%s" % r["path"])
        print("      这不是显卡或驱动的问题。paddlex 只要路径存在就会跳过下载，")
        print("      所以这些残局不会自愈，必须删掉再重跑 install.bat：")
        for r in bad:
            if r.get("kind") == "file":
                print('             del "%s"' % r["path"])
            else:
                print('             rmdir /s /q "%s"' % r["path"])
        print("      一键清理：install_check.py --fix-models")
        print("      重新下载：install_check.py --fetch-models（自带校验，坏了不会留残局）")
        return False
    if not quiet:
        print("      本地模型 : %d 个目录，权重齐全" % len(res))
        for r in res:
            print("             · %-18s %6.1f MB / %d 个文件" % (r["name"], r["mb"], r["files"]))
    return True


def fix_models() -> int:
    """删掉判出来的残局（只动 models/official_models 的直接子项）。"""
    import shutil

    try:
        from model_check import scan_models, broken
    except Exception as exc:
        print("[失败] 找不到 model_check.py（%r）：它必须和 install_check.py 放在同一目录。" % (exc,))
        return 1
    base = models_dir()
    bad = broken(scan_models(base))
    if not bad:
        print("没有发现不完整的模型目录，不用修。")
        return 0
    for r in bad:
        p = Path(r["path"])
        # 双重保险：只动 official_models 的直接子项，绝不越界
        try:
            if p.resolve().parent != base.resolve():
                print("跳过（不在 official_models 下）：%s" % p)
                continue
        except OSError:
            continue
        print("删除残局：%s（%s）" % (p, r["reason"]))
        if p.is_file():
            try:
                p.unlink()
            except OSError as exc:
                print("  [警告] 删不掉，可能被占用：%s（%r）" % (p, exc))
        else:
            shutil.rmtree(p, ignore_errors=True)
        if p.exists():
            print("  [警告] 没删干净，可能被占用：%s" % p)
    print("处理完 %d 个。接着跑 install_check.py --fetch-models 或 install.bat 重新下载。" % len(bad))
    return 0


BOS_BASE = "https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0"
# 默认要拿的两个权重（v1.8 流水线必需）
DEFAULT_FETCH_MODELS = ("PP-DocLayoutV4", "PaddleOCR-VL-1.8")


def dump_models_state() -> None:
    """把 models/official_models 实际落盘的样子打出来（诊断用）。

    paddlex 自己的下载器有三个坑：解压异常被吞（download.py 的
    _extract_tar_file 只 print 一行）、临时目录在 %TEMP%、以及「os.listdir 恰好
    只剩 1 个条目就把那一个当模型搬走」——所以「下载 100% / 解压 100%」之后
    完全可能落成一个同名文件或半个目录。光看报错看不出这些，必须看盘上。
    """
    import shutil as _sh

    base = models_dir()
    print("      —— 盘上实际状态（诊断）——")
    print("      %s" % base)
    if not base.is_dir():
        print("      目录不存在")
    else:
        rows = []
        try:
            rows = sorted(base.iterdir(), key=lambda x: x.name.lower())
        except OSError:
            pass
        if not rows:
            print("      （空）")
        for p in rows:
            try:
                if p.is_file():
                    print("      [文件] %-22s %9.2f MB   ← 这个会让 paddlex 以为模型已存在"
                          % (p.name, p.stat().st_size / (1 << 20)))
                    continue
                fs = [f for f in p.rglob("*") if f.is_file()]
                total = sum(f.stat().st_size for f in fs)
                print("      [目录] %-22s %3d 个文件 / %8.1f MB" % (p.name, len(fs), total / (1 << 20)))
                for f in sorted(fs, key=lambda x: -x.stat().st_size)[:6]:
                    print("               %-30s %8.2f MB" % (f.name, f.stat().st_size / (1 << 20)))
            except OSError:
                continue
    for label, p in (("程序盘", ROOT), ("临时目录", Path(_tempdir()))):
        try:
            du = _sh.disk_usage(str(p))
            print("      %s %-3s 空闲 %.1f GB / 共 %.1f GB"
                  % (label, p.anchor, du.free / (1 << 30), du.total / (1 << 30)))
        except Exception:
            continue


def _tempdir() -> str:
    import tempfile

    try:
        return tempfile.gettempdir()
    except Exception:
        return str(ROOT)


def _download_tar(url: str, dst: Path) -> bool:
    """下载 tar，边下边报进度，落盘大小与 Content-Length 不符就判失败。"""
    import requests

    mb = 1 << 20
    print("      下载 %s" % url)
    try:
        with requests.get(url, stream=True, timeout=60) as r:
            if r.status_code != 200:
                print("      [失败] HTTP %s（这个模型可能不在 BOS 上）" % r.status_code)
                return False
            total = int(r.headers.get("Content-Length") or 0)
            done, last = 0, -1
            with open(dst, "wb") as fh:
                for chunk in r.iter_content(chunk_size=1 << 20):
                    if not chunk:
                        continue
                    fh.write(chunk)
                    done += len(chunk)
                    if total:
                        pct = int(done * 100 / total)
                        if pct // 5 != last // 5:
                            last = pct
                            print("        %3d%%  %6.0f / %6.0f MB" % (pct, done / mb, total / mb))
    except Exception as exc:
        print("      [失败] 下载出错：%r" % (exc,))
        return False
    if total and done != total:
        print("      [失败] 下载不完整：%d / %d 字节" % (done, total))
        return False
    print("        100%%  %6.0f MB 完成" % (done / mb))
    return True


def _extract_tar(tar_path: Path, dest: Path) -> list:
    """逐个成员解压，失败的记下来（不静默吞掉，也不中断整体）。"""
    import tarfile

    failed = []
    with tarfile.open(str(tar_path), "r:*") as tf:
        members = tf.getmembers()
        for i, m in enumerate(members, 1):
            try:
                try:
                    tf.extract(m, str(dest), filter="data")
                except TypeError:                     # 老 tarfile 没有 filter
                    tf.extract(m, str(dest))
            except Exception as exc:
                failed.append((m.name, repr(exc)))
            if len(members) >= 5 and i % max(1, len(members) // 5) == 0:
                print("        解压 %d/%d" % (i, len(members)))
    return failed


def fetch_one(name: str, url: str = "", from_file: str = "") -> bool:
    """自己把官方 tar 取下来、解压、校验，合格了才放进 official_models。

    和 paddlex 自带下载器的区别：
      · 临时文件放在 models/.cache（和最终位置同一块盘，move 就是改名，不跨盘复制）
      · 解压异常逐个记录，不静默当成功
      · 落盘后用 model_check 校验，不合格就删掉、绝不留残局
    """
    import shutil as _sh

    try:
        from model_check import inspect_model
    except Exception as exc:
        print("      [失败] 找不到 model_check.py（%r）" % (exc,))
        return False

    mb = 1 << 20
    base = models_dir()
    base.mkdir(parents=True, exist_ok=True)
    cache = ROOT / "models" / ".cache"
    cache.mkdir(parents=True, exist_ok=True)
    target = base / name

    if target.is_dir() and inspect_model(target)["ok"]:
        print("      已完整，跳过（%s）" % target)
        return True
    if target.exists():
        print("      清掉旧残局：%s" % target)
        if target.is_file():
            try:
                target.unlink()
            except OSError as exc:
                print("      [失败] 删不掉：%r" % (exc,))
                return False
        else:
            _sh.rmtree(target, ignore_errors=True)

    if from_file:
        tar_path = Path(from_file)
        if not tar_path.is_file():
            print("      [失败] 找不到本地 tar：%s" % tar_path)
            return False
        print("      使用本地 tar：%s" % tar_path)
    else:
        tar_path = cache / ("%s_infer.tar" % name)
        u = url or "%s/%s_infer.tar" % (BOS_BASE, name)
        if not _download_tar(u, tar_path):
            return False

    ext = cache / ("%s_extract" % name)
    _sh.rmtree(ext, ignore_errors=True)
    ext.mkdir(parents=True, exist_ok=True)
    print("      解压 ...")
    try:
        failed = _extract_tar(tar_path, ext)
    except Exception as exc:
        print("      [失败] 解压出错：%r" % (exc,))
        return False
    if failed:
        print("      [警告] %d 个成员解压失败，例如：%s" % (len(failed), failed[:3]))

    entries = sorted(ext.iterdir(), key=lambda x: x.name.lower())
    payload = entries[0] if (len(entries) == 1 and entries[0].is_dir()) else ext
    print("      落到 %s ..." % target)
    try:
        _sh.move(str(payload), str(target))
    except Exception as exc:
        print("      [失败] 落盘出错：%r" % (exc,))
        return False

    info = inspect_model(target)
    if not info["ok"]:
        print("      [失败] 校验没过：%s" % info["reason"])
        print("             已删掉这个坏目录，不会留给下一次安装")
        _sh.rmtree(target, ignore_errors=True)
        return False

    print("      · %s 就绪：%.1f MB / %d 个文件" % (name, info["mb"], info["files"]))
    try:
        if not from_file:
            tar_path.unlink()
    except OSError:
        pass
    _sh.rmtree(ext, ignore_errors=True)
    return True


def fetch_models(names=None, from_file: str = "", url: str = "") -> int:
    names = list(names or DEFAULT_FETCH_MODELS)
    print("从官方源取权重（自带校验，坏的不留残局）")
    print("目标：%s" % models_dir())
    bad = 0
    for n in names:
        print("  → %s" % n)
        if not fetch_one(n, url=url, from_file=from_file):
            bad += 1
    if bad:
        print("[失败] %d 个模型没取成。也可以从另一台环境完好的机器上直接拷 "
              "models\\official_models\\<模型名> 整个目录过来，绕开下载。" % bad)
        return 5
    print("全部就绪。跑 install_check.py --check-models 复核，然后装完重启 WebUI。")
    return 0


def preload() -> bool:
    print("[3/3] 识别冒烟测试（首次会下载权重，约 2 GB，之后走本地缓存）")
    # v2.1.12：本地识别只有 GPU 一条路。显存不够 / 没 CUDA 的机器只提供在线识别，
    # 这时候再下 2 GB 权重、再磨几分钟 CPU 都是白费，直接跳过并说清楚。
    cap_ok, cap_reason = local_capability()
    if not cap_ok:
        print("      本机不做本地识别：%s" % cap_reason)
        print("      跳过权重检查与冒烟测试 —— 装完直接用「在线」识别即可。")
        print()
        print("全部就绪（在线模式）。启动 WebUI：双击 webui\\run_webui.bat ，"
              "浏览器打开 http://127.0.0.1:7860")
        return True
    # 先验存量：空壳目录会让 paddlex 跳过下载，白等一场然后报一句看不懂的错
    if not check_models(quiet=False):
        print()
        print("自检未通过：先按上面的提示清掉空壳模型目录，再重跑 install.bat。")
        return False
    t0 = time.time()
    tmp = ROOT / "output" / "_install_check.png"
    tmp.parent.mkdir(parents=True, exist_ok=True)
    _make_sample_image(tmp)

    dev = choose_device()
    print("      设备   : %s" % dev)

    def _run(device):
        import paddle

        try:
            paddle.set_device(device)
        except Exception as exc:
            print("      [警告] set_device(%s) 失败：%s" % (device, exc))
        from paddleocr import PaddleOCRVL

        print("      加载 pipeline ...（第一次要下载权重，盯着进度条即可）")
        # 必须显式传 device：paddlex 的流水线自己按 get_default_device() 挑卡，
        # 光 paddle.set_device("cpu") 管不住它 —— 会照样往 GPU 上建模型然后 OOM。
        pl = PaddleOCRVL(pipeline_version="v1.8", device=device)
        print("      识别测试图 ...")
        return list(pl.predict(str(tmp)))

    try:
        # 不再回落 CPU：本地只剩 GPU 这一条路，OOM 就让用户改在线（下面会提示）
        res = _run(dev)
        blocks, lines = 0, []
        for r in res:
            data = {}
            try:
                data = r.json.get("res", r.json)
            except Exception:
                data = {}
            for b in (data.get("parsing_res_list") or []):
                blocks += 1
                text = (b.get("block_content") or "").strip()
                if text:
                    lines.append(text)
            if not lines:
                md = (getattr(r, "markdown", None) or {}).get("markdown_texts", "")
                for ln in (md or "").splitlines():
                    if ln.strip():
                        lines.append(ln.strip())
        print("      结果   : %d 页，%d 个版面块，用时 %.1f 秒（%s）"
              % (len(res), blocks, time.time() - t0, dev))
        for t in lines[:5]:
            print("             · %s" % t[:80])
        if not lines:
            print("      [警告] 没识别出文字，检查显卡驱动 / 模型是否下载完整。")
            return False
    except Exception as exc:
        print("      [失败] %r" % (exc,))
        import traceback

        traceback.print_exc()
        print()
        dump_models_state()
        print()
        low = str(exc).lower()
        print("      下一步：")
        if "out of memory" in low or "resourceexhausted" in low:
            gb = total_vram_gb()
            print("        显卡 %.1f GB 显存，用 GPU 跑本地识别要 >= 8 GB（0.9B 的模型加版面"
                  "模型实际占 5 GB 上下，6 GB 的卡也留不出余量）：" % gb
                  if gb else "        显卡显存不足（用 GPU 跑本地识别要 >= 8 GB）：")
            print("        · 换一台显存 >= 8 GB 的机器，或")
            print("        · 把识别引擎切到「在线」（本机只做显示和翻译）")
            print("        （v2.1.12 起不再提供本地 CPU 识别：CPU 上一页要几分钟。）")
        else:
            if _path_guard is not None and not _path_guard.is_ascii_path(ROOT):
                print("        安装目录含中文（%s）—— paddle 的 C++ 引擎打不开中文路径下的"
                      % ROOT)
                print("        模型文件，且这次没能建出英文联接。建议把整个程序目录挪到")
                print("        D:\\PaddleOCR-VL 这类纯英文路径下，再双击 install.bat。")
                print("        ")
            print("        1) install_check.py --fix-models     清掉上面这些残局")
            print("        2) install_check.py --fetch-models   用自带校验的下载器重取")
            print("        3) 或者从另一台完好的机器直接拷 models\\official_models\\<模型名> 过来")
        return False
    finally:
        try:
            tmp.unlink()
        except Exception:
            pass
    return True


def main() -> int:
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--preload", action="store_true", help="额外下载权重并真跑一次识别")
    ap.add_argument("--detect-cuda", action="store_true", help="只打印建议的 Paddle 构建标签")
    ap.add_argument("--detect-info", action="store_true", help="打印显卡/驱动/判断依据（给 _install_report.txt 用）")
    ap.add_argument("--verify-gpu", action="store_true", help="安装后体检：有 N 卡却装了 CPU 版时退出码 2")
    ap.add_argument("--verify-extras", action="store_true", help="检查 paddlex 的 ocr 扩展依赖，缺包时退出码 3")
    ap.add_argument("--smoke", action="store_true", help="按 app.py 的顺序导入并真算一次，退出码 0 才算能跑")
    ap.add_argument("--local-cap", action="store_true",
                    help="只判断本机能不能跑本地识别：能 = 退出码 0，不能 = 1（install.bat 据此跳过 2 GB 权重）")
    ap.add_argument("--check-models", action="store_true", help="只查本地权重是否完整（空壳目录退出码 4）")
    ap.add_argument("--fix-models", action="store_true", help="删掉不完整的模型目录/残文件，让下次安装重新下载")
    ap.add_argument("--fetch-models", action="store_true",
                    help="自己从官方源取权重并校验（默认 PP-DocLayoutV4 + PaddleOCR-VL-1.8）")
    ap.add_argument("--model", action="append", default=None,
                    help="配合 --fetch-models：只取指定模型，可重复")
    ap.add_argument("--from-file", default="", help="配合 --fetch-models：用本地已下好的 *_infer.tar")
    ap.add_argument("--url", default="", help="配合 --fetch-models：自定义 tar 地址")
    args = ap.parse_args()

    if args.fix_models:
        return fix_models()

    if args.fetch_models:
        return fetch_models(args.model, from_file=args.from_file, url=args.url)

    if args.check_models:
        print("本地模型权重完整性：%s" % models_dir())
        okm = check_models(quiet=False)
        return 0 if okm else 4

    if args.detect_cuda:
        detect_cuda()
        return 0

    if args.detect_info:
        detect_info()
        return 0

    if args.verify_gpu:
        return verify_gpu()

    if args.verify_extras:
        return verify_extras()

    if args.smoke:
        return smoke()

    if args.local_cap:
        okc, why = local_capability()
        print("本地识别：%s" % ("可用（gpu:0）" if okc else "不可用 —— " + why))
        return 0 if okc else 1

    print("=" * 60)
    print(" PaddleOCR-VL WebUI 安装自检")
    print(" 工程目录：%s" % ROOT)
    print("=" * 60)

    ok = check_deps()
    if not ok:
        return 1
    ok = check_paddle()
    if not ok:
        print("      识别需要 GPU 版 Paddle；这台机器只用「在线」识别，第 3 步跳过。")
        if args.preload:
            print("      跳过权重下载与冒烟测试（不提供本地 CPU 识别，在线识别不受影响）。")
        print()
        print("就绪（在线模式）：装依赖没报错就可以直接用。")
        print("启动 WebUI：双击 webui\\run_webui.bat ，浏览器打开 http://127.0.0.1:7860")
        print("设置里填 Access Token 就能在线识别。")
        return 0

    if args.preload:
        if not preload():
            print()
            print("自检未通过，请把上面的报错贴到 issue 里。")
            return 1
    else:
        print("[3/3] 识别冒烟测试：跳过（加 --preload 才会下载权重并试识别）")

    print()
    print("全部就绪。启动 WebUI：双击 webui\\run_webui.bat ，浏览器打开 http://127.0.0.1:7860")
    return 0


if __name__ == "__main__":
    sys.exit(main())
