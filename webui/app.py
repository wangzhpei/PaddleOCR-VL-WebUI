"""PaddleOCR-VL-1.8 local WebUI backend.

A small Flask service that exposes the locally deployed PaddleOCR-VL pipeline
through a browser UI similar to the official online demo:
upload -> layout boxes on the original page -> rendered Markdown / JSON.

Parsing is streamed page by page (predict_iter) so the UI can show a real
percentage, stop a running job, and queue several files.

Run with:  <project root>\\.venv\\Scripts\\python.exe app.py
"""
import os
import re
import sys
import json
import time
import gc
import uuid
import shutil
import socket
import zipfile
import copy
import io
import collections
import threading
import subprocess
import traceback
from html.parser import HTMLParser
from pathlib import Path

WEB = Path(__file__).resolve().parent
ROOT = WEB.parent

# 模型完整性检查（和 install_check.py 共用 ROOT 下的 model_check.py）
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
try:
    from model_check import scan_models as _scan_models, broken as _broken_models
except Exception:                        # 缺文件时只降级，不影响主流程
    _scan_models = None
    _broken_models = None
try:
    import path_guard as _path_guard
except Exception:
    _path_guard = None

# Model/cache paths must be set BEFORE importing paddle / paddleocr.
# 安装目录含中文时 paddle 的 C++ 引擎打不开模型文件（Cannot open file），
# path_guard 会在盘符根建一个纯英文名的目录联接指过来。
if _path_guard is not None:
    try:
        CACHE_HOME = _path_guard.setup_env(ROOT, log=lambda s: print(s, file=sys.stderr))
    except Exception as _exc:
        CACHE_HOME = ROOT / "models"
        print("[路径] 改道失败（%s）" % _exc, file=sys.stderr)
        os.environ.setdefault("PADDLE_PDX_CACHE_HOME", str(CACHE_HOME))
        os.environ.setdefault("HF_HOME", str(ROOT / "models" / "hf"))
        os.environ.setdefault("MODELSCOPE_CACHE", str(ROOT / "models" / "modelscope"))
else:
    CACHE_HOME = ROOT / "models"
    os.environ.setdefault("PADDLE_PDX_CACHE_HOME", str(CACHE_HOME))
    os.environ.setdefault("HF_HOME", str(ROOT / "models" / "hf"))
    os.environ.setdefault("MODELSCOPE_CACHE", str(ROOT / "models" / "modelscope"))

# 权重下载源：优先用 install.bat 探测后写下的 net.env（bos / modelscope /
# aistudio / huggingface），读不到才退回 bos。
try:
    from net_env import model_source as _net_model_source

    os.environ.setdefault("PADDLE_PDX_MODEL_SOURCE", _net_model_source(ROOT))
except Exception:
    os.environ.setdefault("PADDLE_PDX_MODEL_SOURCE", "BOS")
os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

# torch 必须比 paddle 先加载，否则本地翻译引擎 import 时 _C 的 DLL 会冲突。
# 没装 torch 的机器上静默跳过，不影响识别主流程。
if os.environ.get("OCR_WEB_SKIP_TORCH") != "1":
    try:
        import torch  # noqa: F401
    except Exception:
        pass

from flask import Flask, jsonify, request, send_file, send_from_directory, abort, Response


def _patch_paddle_amp():
    """Paddlex calls paddle.amp.is_*_supported() with no device argument.

    That relies on a thread-local "expected place", which is Place(undefined:0)
    in a Flask worker thread and raises a TypeError on Windows. Pass a valid
    Place explicitly so model construction works from any thread.
    """
    try:
        import warnings
        import subprocess
        warnings.filterwarnings("ignore", message="No ccache found.*")
        _orig_check_output = subprocess.check_output

        def _quiet_check_output(*args, **kwargs):
            cmd = args[0] if args else kwargs.get("args")
            if (isinstance(cmd, (list, tuple)) and len(cmd) == 2
                    and cmd[0] in ("where", "which") and cmd[1] == "ccache"):
                raise FileNotFoundError("ccache not installed")
            return _orig_check_output(*args, **kwargs)

        subprocess.check_output = _quiet_check_output
        try:
            import paddle
        finally:
            subprocess.check_output = _orig_check_output
        try:
            paddle.set_device("gpu:0" if paddle.is_compiled_with_cuda() else "cpu")
        except Exception:
            pass
        import paddle.amp as _amp
        for name in ("is_bfloat16_supported", "is_float16_supported"):
            orig = getattr(_amp, name, None)
            if orig is None:
                continue

            def make_safe(fn):
                def safe(device=None):
                    if device is None:
                        try:
                            device = (paddle.CUDAPlace(0) if paddle.is_compiled_with_cuda()
                                      else paddle.CPUPlace())
                        except Exception:
                            device = paddle.CPUPlace()
                    return fn(device)
                return safe
            setattr(_amp, name, make_safe(orig))
        print("[patch] paddle.amp device guard installed")
    except Exception as exc:
        print("[patch] failed:", exc)


_patch_paddle_amp()

UPLOADS = WEB / "uploads"
RESULTS = WEB / "results"
CHUNK_PAGES = 0  # 多页 PDF 每批识别的默认页数：0 = 自动（在线 5 页 / CPU 1 页 / 8G 卡 2 页 / 16G 以上 5 页）
CHUNK_PAGES_MAX = 8  # 上限：再大显存容易不够
# 在线识别不吃显存，没必要一页一页送：一次提交 5 页，请求数降到 1/5，
# 排队和「临时出错」的概率跟着降，整份书的墙钟时间明显缩短。
ONLINE_CHUNK_PAGES = 5
# 0.9B 的 PaddleOCR-VL 加版面模型实际占用 5 GB 上下，但 6 GB 的卡要跟显示/桌面
# 抢显存，跑起来仍会 OOM 或频繁回收，所以门槛定在 8 GB：>= 8 GB 才上 GPU，
# 低于 8 GB 一律走 CPU 或在线。8 GB 卡在 Windows 上通常报 8188 MiB（=7.99 GB），
# 门槛取 7.5 就不会把 8 GB 的卡误判成小卡。
VRAM_MIN_GB = 7.5
SETTINGS_FILE = WEB / "settings.json"
INDEX_FILE = UPLOADS / "index.json"
for d in (UPLOADS, RESULTS):
    d.mkdir(parents=True, exist_ok=True)

app = Flask(__name__, static_folder=None)
app.json.ensure_ascii = False
app.config["MAX_CONTENT_LENGTH"] = 512 * 1024 * 1024  # 512 MB

DEFAULT_SETTINGS = {
    "pipeline_version": "v1.8",
    "device": "gpu:0",
    "use_layout_deform": False,
    "use_doc_unwarping": False,
    "use_doc_orientation_classify": False,
    "use_chart_recognition": False,
    "use_seal_recognition": False,
    "use_ocr_for_image_block": False,
    "merge_layout_blocks": True,
    "format_block_content": False,
    "allow_lan": False,
    "lan_port": 7861,
    # 识别分辨率上限（像素数）。VLM 会把整页缩到这个上限内，古籍密集小字调大更清晰。
    "max_pixels": 28 * 28 * 3600,
    # 自动折叠 VLM 退化产生的连续重复字（“你好好好好好好好”→“你好”）
    "collapse_repeats": True,
    # 每批送进模型的页数：0 = 自动（CPU 1 页 / 8G 卡 2 页 / 16G 及以上 5 页），也可手填 1~8
    "chunk_pages": 0,
    # 翻译引擎：off 关闭 / local 本地小模型 / baidu / deepl / google / openai 兼容
    "translate_engine": "off",
    # DeepL / OpenAI 共用这个 Key
    "translate_key": "",
    # 百度专用密钥与 AppID
    "translate_bkey": "",
    "translate_appid": "",
    # Google 云翻译专用 API Key
    "translate_gkey": "",
    "translate_base": "",
    "translate_model": "",
    # 译文里专名后是否附英文原文（霞浦（Xiapu））
    "translate_bilingual": True,
    # 翻译方向：源语言 auto = 自动识别；目标语言默认简体中文（老行为不变）
    "tr_from": "auto",
    "tr_to": "zh",
    # 本地 Hy-MT3 用哪个模型：1.8b 快 / 7b 准（都放在 webui/models/hy-mt3 下）
    "hymt_model": "1.8b",
    # 用户点过「忽略」的专名，不再自动补双语
    "name_skip": [],
    # 识别后端：local 本地 GPU / online PaddleOCR 官方 API（AI Studio token）
    "ocr_backend": "local",
    "paddle_token": "",
    "online_model": "PaddleOCR-VL-1.8",
    # 在线识别的预处理拆成两项：
    #   online_orient 方向纠正（0/90/180/270 转正）——页面摆正时角度=0、什么都不动，框不受影响，默认开；
    #   online_unwarp 页面拉平（治书脊弯曲/曲面）——会重采样页面，返回的框落在拉平后的图上，
    #                 而左栏显示的是原页 → 框会整段漂移，默认关。
    "online_orient": True,
    "online_unwarp": False,
    # 网络代理：留空=跟随 Windows 系统代理（WinINET 设置）；off=不代理；也可填 http://127.0.0.1:7897
    "proxy": "",
    # 界面语言：en 英语（默认）/ zh 简体 / zh-TW 繁体
    "ui_lang": "en",
}

STATE = {
    "pipeline": None,
    "pipeline_key": None,
    "jobs": {},
    "queue": collections.deque(),
    "worker": None,
    "worker_stop": False,
    "cond": threading.Condition(threading.RLock()),
    "deleted": set(),
    "lan": {"server": None, "thread": None, "closing": None},
}

ALLOWED_EXTS = {".png", ".jpg", ".jpeg", ".bmp", ".webp", ".tif", ".tiff", ".pdf"}


class Cancelled(Exception):
    pass


# --------------------------------------------------------------------------- helpers
def load_settings():
    s = dict(DEFAULT_SETTINGS)
    try:
        if SETTINGS_FILE.exists():
            s.update(json.loads(SETTINGS_FILE.read_text(encoding="utf-8")))
    except Exception:
        pass
    return s


def save_settings(s):
    SETTINGS_FILE.write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding="utf-8")


_APP_VERSION = ""


def app_version():
    """程序版本，读根目录的 VERSION；读不到就 unknown（不影响运行）。"""
    global _APP_VERSION
    if _APP_VERSION:
        return _APP_VERSION
    try:
        _APP_VERSION = (ROOT / "VERSION").read_text(encoding="utf-8").strip() or "unknown"
    except Exception:
        _APP_VERSION = "unknown"
    return _APP_VERSION


def _missing_ocr_deps():
    """paddlex 的 ocr 扩展依赖里还没装上的那些（装齐了返回空列表）。"""
    missing = []
    try:
        from paddlex.utils.deps import _get_extras, is_dep_available
        for spec in ((_get_extras() or {}).get("ocr") or []):
            try:
                ok = is_dep_available(spec, check_version=True)
            except Exception:
                ok = False
            if not ok:
                name = re.split(r"[<>=!~\[; ]", str(spec).strip())[0].strip()
                if name not in missing:
                    missing.append(name)
    except Exception:
        pass
    return missing


def _dup_paddlex_dirs():
    """sys.path 上能找到几份 paddlex。>1 就是在线的 PDX 报错之源（同一个进程里
    第二次 import 落到另一份上，会抛 already initialized）。"""
    found = []
    try:
        import site
        for d in list(sys.path) + list(site.getsitepackages() or []):
            if not d or not os.path.isdir(d):
                continue
            p = os.path.join(d, "paddlex", "__init__.py")
            if os.path.isfile(p):
                real = os.path.normcase(os.path.dirname(os.path.dirname(p)))
                if real not in [os.path.normcase(x) for x in found]:
                    found.append(os.path.dirname(os.path.dirname(p)))
    except Exception:
        pass
    return found


def _broken_model_dirs():
    """本地 official_models 下不完整的模型目录（空壳）。没有就是空列表。"""
    if not _scan_models:
        return []
    try:
        return _broken_models(_scan_models(ROOT / "models" / "official_models"))
    except Exception:
        return []


def _model_dir_from_msg(raw):
    """从 “Cannot open file ...\\official_models\\XXX\\inference.json” 里抠出模型目录。"""
    m = re.search(r"cannot open file[:\s]+([^\s,]+)", raw, re.I)
    if not m:
        return ""
    path = m.group(1).strip("'\"").replace("/", "\\")
    i = path.lower().find("official_models\\")
    if i < 0:
        return ""
    head = path[: i + len("official_models\\")]
    rest = path[i + len("official_models\\"):].split("\\")[0]
    return head + rest if rest else ""


def pipeline_error_hint(exc):
    """把「建流水线失败」翻成能照着做的中文。

    paddleocr 会把 paddlex 的 DependencyError 重新包成一句笼统的
    “A dependency error occurred during pipeline creation”，真正的缺失包名只
    留在 __cause__ 里，用户看到的等于什么信息都没有。这里顺手把缺失的包列出来。

    另一类常见失败长得完全不一样：模型目录在、权重没下全，paddlex 见到目录就跳过
    下载，于是直接抛 RuntimeError (NotFound) Cannot open file ...\\inference.json。
    这种情况给「删哪个目录」的具体指令。
    """
    chain, cur, seen = [], exc, 0
    while cur is not None and seen < 6:
        chain.append(cur)
        cur = getattr(cur, "__cause__", None) or getattr(cur, "__context__", None)
        seen += 1
    raw = " | ".join("%s: %s" % (type(c).__name__, c) for c in chain)
    text = raw.lower()

    # ① 显存不够（< 8 GB 的卡一跑 0.9B 的 VLM 就炸）
    if "out of memory" in text or "resourceexhausted" in text or "cuda_allocator" in text:
        gb = _gpu_total_gb()
        head = ("显存不够：本地识别用 GPU 至少要 8 GB 显存（0.9B 的 PaddleOCR-VL 加版面模型"
                "实际要 5 GB 上下，6 GB 的卡也留不出余量），这台机器只有 %.1f GB。" % gb) if gb else \
               ("显存不够：本地识别用 GPU 至少要 8 GB 显存"
                "（0.9B 的 PaddleOCR-VL 加版面模型实际要 5 GB 上下）。")
        return (head + "\n两条出路：\n"
                "  1) 换一台显存 >= 8 GB 的机器跑本地识别；\n"
                "  2) 把识别引擎切到「在线」（PaddleOCR 官方 API），本机只做显示和翻译。\n"
                "（v2.1.12 起本地识别不再支持 CPU：CPU 上一页要几分钟，所以不提供这条路。）")

    # ② 模型权重打不开：中文安装路径 or 权重残缺
    if ("cannot open file" in text or "isfileexists" in text
            or "inference.json" in text or "pdiparams" in text):
        broken = _broken_model_dirs()
        bad = _model_dir_from_msg(raw)
        chinese = (_path_guard is not None and not _path_guard.is_ascii_path(ROOT))
        if chinese and not broken:
            # 文件是好的、路径是中文的 —— 这是最常见的一类，别再让用户删模型重下
            return ("paddle 的 C++ 推理引擎打不开中文路径下的模型文件（文件本身没坏）：\n"
                    "  %s\n"
                    "paddle_inference 在 Windows 上用 ANSI 接口读文件，路径里有中文（下载、桌面、"
                    "我的文档……）就读不出来。程序启动时会在盘符根建一个纯英文的目录联接"
                    "（%s）绕过去，并把它设成模型缓存目录。\n"
                    "如果这条还在报：\n"
                    "  1) 关掉程序，重新双击 install.bat（会重建联接并复核权重）；\n"
                    "  2) 还是不行就把整个程序目录挪到 D:\\PaddleOCR-VL 这类纯英文路径下，"
                    "权重不用重下，搬 models 目录即可。"
                    % (ROOT, _path_guard.ascii_cache_home(ROOT) or "PaddleOCR-VL-cache"))
        if bad or broken:
            lines = []
            if bad:
                lines.append("本地模型文件不完整：%s 这个目录存在、权重没下全。" % bad)
            else:
                lines.append("本地模型文件不完整：有模型目录存在、权重没下全。")
            if broken:
                for d in broken:
                    lines.append("  · %s：%s" % (d["name"], d["reason"]))
            extra = [d for d in broken if d.get("path") != bad]
            lines.append("paddlex 只要见到目录存在就跳过下载，所以它不会自己恢复。"
                         "解决：先关掉本程序，删掉上面的目录，再双击 install.bat 重新下载。")
            lines.append("    rmdir /s /q \"%s\"" % (bad or (broken[0]["path"] if broken else "")))
            if extra:
                for d in extra:
                    lines.append("    rmdir /s /q \"%s\"" % d["path"])
            return "\n".join(lines)

    if "pipeline creation" not in text and "dependencyerror" not in text:
        return ""
    missing = _missing_ocr_deps()
    if missing:
        return ("本地识别管线建不起来：缺少 OCR 运行依赖（%s）。解决：回到程序目录双击 "
                "install.bat，装完看 _install_report.txt 的 extras 一段；或手动执行 "
                ".venv\\Scripts\\python.exe -m pip install \"paddlex[ocr]==3.8.0\" 再重开本程序。"
                % "、".join(missing))
    return ("本地识别管线建不起来：paddlex 的 OCR 运行依赖不齐或版本不匹配。"
            "解决：双击 install.bat 重装一次（缺什么它会自动补上），装完看 "
            "_install_report.txt 里的 extras 与 smoke 两段。")


def _port_free(port, host="127.0.0.1"):
    import socket
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind((host, port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def _who_is_on(port):
    """占着这个端口的如果是另一个 PaddleOCR-VL 实例，把它的 /api/health 拿回来。"""
    try:
        import urllib.request
        with urllib.request.urlopen("http://127.0.0.1:%d/api/health" % port, timeout=2) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore") or "{}")
        if isinstance(data, dict) and "model" in data:
            return data
    except Exception:
        pass
    return None


def pick_port(preferred):
    """端口被占时往后找一个空的，并把「7860 上是谁」说清楚。

    以前这里不管端口，浏览器打不开就重开一次，很容易出现「新窗口起不来、浏览器
    还连着旧实例」的假象：看到的报错来自另一个版本，改什么都没用。
    """
    if _port_free(preferred):
        return preferred
    other = _who_is_on(preferred)
    if other:
        print(" [!] 端口 %d 上已经有一个 PaddleOCR-VL 实例在跑（版本 %s，装了 %s 版）。"
              % (preferred, other.get("version") or "?", "CUDA" if other.get("cuda") else "CPU"),
              file=sys.stderr)
        print("     两个窗口会抢显卡和模型，建议先关掉那个窗口，再只留一个。", file=sys.stderr)
    else:
        print(" [!] 端口 %d 被别的程序占着。" % preferred, file=sys.stderr)
    for p in range(preferred + 1, preferred + 11):
        if _port_free(p):
            print("     这个窗口改用 %d：http://127.0.0.1:%d" % (p, p))
            return p
    raise SystemExit("端口 %d..%d 都被占用，无法启动。先关掉占用它们的程序。" % (preferred, preferred + 10))


def device_autocorrect(cfg):
    """启动时把设置纠正到「这台机器真能做到」的状态，没人会自己去点设置页。

    三条规矩（v2.1.12）：
      1. 本地识别只有 GPU 一条路 —— device 里存着 cpu 的老配置一律改回 gpu:0；
      2. 显存不到 8 GB（4 GB 的 3050 / 6 GB 的 2060……）或没有 CUDA 版飞桨：
         本地识别这条路根本不给，引擎直接落到「在线」并写回设置；
      3. 反过来，显卡够用的机器上，配置里被写成 online 的保持不动（用户自己的选择）。
    """
    cfg = dict(cfg)
    changed = False

    dev = str(cfg.get("device") or "").strip()
    if not dev or dev.lower().startswith("cpu"):
        cfg["device"] = "gpu:0"
        changed = True
        print("[device] 本地识别不再支持 CPU，设备已改写为 gpu:0", file=sys.stderr)

    cap = local_capability()
    if not cap["ok"] and (cfg.get("ocr_backend") or "local") != "online":
        cfg["ocr_backend"] = "online"
        changed = True
        print("[engine] 本地识别不可用（%s）—— 识别引擎已自动改成「在线」并写回设置"
              % (cap["reason"] or cap["code"]), file=sys.stderr)
    if changed:
        try:
            save_settings(cfg)
        except Exception as exc:
            print("[device] 写回 settings.json 失败：%s" % exc, file=sys.stderr)
    return cfg


def _sys_proxy_url():
    """读 Windows「系统代理」（WinINET 里的设置，即 Clash / v2rayN 勾「系统代理」时写的那份）。
    返回 http://host:port；没开或读不到就返回空串。"""
    try:
        import winreg
        root = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                              r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        try:
            enable, _ = winreg.QueryValueEx(root, "ProxyEnable")
        except Exception:
            enable = 0
        try:
            server, _ = winreg.QueryValueEx(root, "ProxyServer")
        except Exception:
            server = ""
    except Exception:
        return ""
    server = str(server or "").strip()
    if not enable or not server:
        return ""
    if "=" in server:                       # http=127.0.0.1:7890;https=127.0.0.1:7890
        parts = {}
        for seg in server.split(";"):
            if "=" in seg:
                k, v = seg.split("=", 1)
                parts[k.strip().lower()] = v.strip()
        server = parts.get("https") or parts.get("http") or ""
    if not server:
        return ""
    if "://" not in server:
        server = "http://" + server
    return server.rstrip("/")


def _apply_proxy(s=None):
    """把代理写进环境变量：requests / urllib 默认 trust_env，会自动跟随。
    设置项 proxy 留空=跟随系统代理；off=直连；填地址=用这个地址。返回实际生效的地址。"""
    try:
        s = s if s is not None else load_settings()
        mode = str(s.get("proxy") or "").strip()
    except Exception:
        mode = ""
    if mode.lower() in ("off", "none", "no", "0", "false"):
        url = ""
    elif mode:
        url = mode if "://" in mode else "http://" + mode
        url = url.rstrip("/")
    else:
        url = _sys_proxy_url()
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        os.environ.pop(k, None)
    if url:
        os.environ["HTTP_PROXY"] = os.environ["http_proxy"] = url
        os.environ["HTTPS_PROXY"] = os.environ["https_proxy"] = url
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1,localhost,::1"
    return url


# 启动即按当前设置挂上代理（跟随系统代理时，改完 Clash 端口重启 WebUI 即可生效）
_apply_proxy()


def load_index():
    try:
        if INDEX_FILE.exists():
            return json.loads(INDEX_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return []


def save_index(items):
    INDEX_FILE.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")


def get_item(file_id):
    for it in load_index():
        if it["id"] == file_id:
            return it
    return None


def _safe_dirname(s):
    """文件夹名里不能出现的字符换掉，长名字截断，别把路径撑爆。"""
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", s or "")
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s[:60] or ""


def dir_fid(name):
    """结果目录名 -> 文件 id（新名字是「文档名-id」，老名字就是 id）。"""
    tail = (name or "").rsplit("-", 1)[-1]
    return tail if tail else (name or "")


_FID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def resdir(file_id):
    """结果目录 = <文档名>-<id>，一眼能看出这堆文件属于哪份材料。
    老版本留下的纯 <id> 目录照读不误（存在就用它，不再新建一份）。
    file_id 先严格白名单校验：非法或带 .. / 斜杠时返回 results 下不存在的安全空目录，
    绝不把上级目录（webui 根目录）当成结果目录返回。"""
    fid = str(file_id or "")
    if not _FID_RE.match(fid):
        return RESULTS / "__invalid_id__"
    legacy = RESULTS / fid
    if legacy.is_dir():
        return legacy
    try:
        if RESULTS.is_dir():
            for p in sorted(RESULTS.glob("*-" + fid)):
                if p.is_dir() and p.resolve().parent == RESULTS.resolve():
                    return p
    except Exception:
        pass
    stem = ""
    try:
        for it in load_index():
            if it.get("id") == fid:
                stem = _safe_dirname(os.path.splitext(it.get("name") or "")[0])
                break
    except Exception:
        stem = ""
    return RESULTS / ("%s-%s" % (stem, fid)) if stem else legacy


def migrate_result_dirs():
    """把老版本的纯 <id> 结果目录改名成 <文档名>-<id>，资源管理器里才认得出。"""
    if not RESULTS.is_dir():
        return
    names = {}
    try:
        for it in load_index():
            names[it["id"]] = it.get("name") or ""
    except Exception:
        return
    for d in list(RESULTS.iterdir()):
        try:
            if not d.is_dir() or d.name.startswith("_"):
                continue
            fid = d.name
            if "-" in fid and fid.rsplit("-", 1)[-1] in names:
                continue                      # 已经是「名字-id」
            name = names.get(fid) or ""
            stem = _safe_dirname(os.path.splitext(name)[0]) if name else ""
            if not stem:
                continue
            target = RESULTS / ("%s-%s" % (stem, fid))
            if target.exists():
                continue
            d.rename(target)
            print("[results] %s -> %s" % (fid, target.name), flush=True)
        except Exception as exc:
            print("[results] 目录改名失败 %s: %s" % (d.name, exc), flush=True)


def result_path(file_id):
    return resdir(file_id) / "result.json"


def set_job(file_id, **kw):
    with STATE["cond"]:
        job = STATE["jobs"].setdefault(file_id, {"status": "idle", "stage": ""})
        job.update(kw)
        return dict(job)


def get_job(file_id):
    with STATE["cond"]:
        return dict(STATE["jobs"].get(file_id) or {})


def dir_size(path):
    """Total bytes of a file or directory tree (best effort)."""
    p = Path(path)
    total = 0
    try:
        if p.is_file():
            return p.stat().st_size
        if not p.exists():
            return 0
        for f in p.rglob("*"):
            try:
                if f.is_file():
                    total += f.stat().st_size
            except Exception:
                pass
    except Exception:
        pass
    return total


def pdf_chunk(src, start, end, dst):
    """把 src 的第 start..end-1 页另存为一个临时 PDF，便于分批识别。"""
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(str(src))
    try:
        new = pdfium.PdfDocument.new()
        new.import_pages(doc, list(range(start, end)))
        new.save(str(dst))
        new.close()
    finally:
        doc.close()


def page_count(path):
    p = Path(path)
    if p.suffix.lower() != ".pdf":
        return 1
    try:
        import pypdfium2 as pdfium
        doc = pdfium.PdfDocument(str(p))
        n = len(doc)
        doc.close()
        return n
    except Exception as exc:
        print("[pagecount] failed:", exc, file=sys.stderr)
        return 0


_PDF_RENDER_LOCK = threading.Lock()   # pypdfium2 非线程安全：多线程同时开同一 PDF 会报 Data format error


def ensure_page_png(file_id, idx):
    """Render page `idx` of the original file to a cached PNG (on demand)."""
    item = get_item(file_id)
    if item is None:
        return None
    base = resdir(file_id) / "pages"
    base.mkdir(parents=True, exist_ok=True)
    dest = base / ("page_%d.png" % idx)
    if dest.exists():
        return dest
    if item["ext"] != ".pdf":
        return Path(item["path"]) if idx == 0 else None
    last = None
    for attempt in range(4):               # 并发渲染偶发失败，重试几次
        try:
            pil = None
            with _PDF_RENDER_LOCK:
                import pypdfium2 as pdfium
                doc = pdfium.PdfDocument(item["path"])
                try:
                    if idx >= len(doc):
                        return None
                    pil = doc[idx].render(scale=1.6).to_pil().convert("RGB")
                finally:
                    doc.close()
            pil.save(dest, optimize=True)
            return dest
        except Exception as exc:
            last = exc
            time.sleep(0.12 * (attempt + 1))
    print("[page] render failed %s#%s: %s" % (file_id, idx, last), file=sys.stderr)
    return None


def _render_page(file_id, idx, scale=1.6):
    """按需渲染某一页为 PIL 图（不落盘），供高清导出用；scale = dpi/72。"""
    item = get_item(file_id)
    if item is None:
        return None
    if item["ext"] != ".pdf":
        try:
            from PIL import Image
            im = Image.open(item["path"])
            im.load()
            return im.convert("RGB")
        except Exception:
            return None
    last = None
    for attempt in range(3):
        try:
            with _PDF_RENDER_LOCK:
                import pypdfium2 as pdfium
                doc = pdfium.PdfDocument(item["path"])
                try:
                    if idx >= len(doc):
                        return None
                    return doc[idx].render(scale=scale).to_pil().convert("RGB")
                finally:
                    doc.close()
        except Exception as exc:
            last = exc
            time.sleep(0.12 * (attempt + 1))
    print("[export] render failed %s#%s: %s" % (file_id, idx, last), file=sys.stderr)
    return None


def delete_file(file_id, keep_results=False):
    items = load_index()
    item = next((x for x in items if x["id"] == file_id), None)
    if item is None:
        return {"ok": False, "error": "文件不存在", "freed": 0}
    with STATE["cond"]:
        STATE["deleted"].add(file_id)
        STATE["queue"] = collections.deque(x for x in STATE["queue"] if x[0] != file_id)
        STATE["jobs"].pop(file_id, None)
    freed = 0
    src = Path(item.get("path") or "")
    try:
        if src.is_file():
            freed += src.stat().st_size
            src.unlink()
    except Exception as exc:
        print("[delete] upload unlink failed:", exc, file=sys.stderr)
    if not keep_results:
        out = resdir(file_id)
        if out.exists():
            freed += dir_size(out)
            shutil.rmtree(out, ignore_errors=True)
    save_index([x for x in items if x["id"] != file_id])
    return {"ok": True, "freed": freed, "name": item.get("name", "")}


def cleanup_if_deleted(file_id):
    if file_id in STATE["deleted"]:
        shutil.rmtree(resdir(file_id), ignore_errors=True)
        with STATE["cond"]:
            STATE["jobs"].pop(file_id, None)
        return True
    return False


def job_cancelled(file_id):
    if file_id in STATE["deleted"]:
        return True
    with STATE["cond"]:
        job = STATE["jobs"].get(file_id) or {}
        return bool(job.get("cancel"))


RUNTIME_KEYS = {"max_pixels", "collapse_repeats", "chunk_pages",
                "translate_engine", "translate_key", "translate_bkey", "translate_gkey",
                "translate_appid",
                "translate_base", "translate_model", "translate_bilingual",
                "tr_from", "tr_to",
                "hymt_model",
                "name_skip",
                "ocr_backend", "paddle_token", "online_model", "online_unwarp",
                "online_orient", "proxy", "ui_lang"}
# 白名单，别用「全量减去运行时键」的黑名单：DEFAULT_SETTINGS 以后再加键（ui_lang 就是这么漏进去的）
# 就会原样塞给 PaddleOCRVL，直接报 "Unknown argument: xxx" 把本地识别打挂。
PIPELINE_KEYS = {"pipeline_version", "use_layout_deform", "use_doc_unwarping",
                 "use_doc_orientation_classify", "use_chart_recognition",
                 "use_seal_recognition", "use_ocr_for_image_block",
                 "merge_layout_blocks", "format_block_content"}


def get_pipeline(settings):
    dev = str(settings.get("device") or "").strip() or "gpu:0"
    if dev.lower().startswith("cpu"):
        dev = "gpu:0"           # v2.1.12 起本地识别只剩 GPU，老配置的 cpu 直接忽略
    key = json.dumps({k: settings.get(k) for k in PIPELINE_KEYS}, sort_keys=True, ensure_ascii=False)
    key += "|" + dev                       # 换设备要重建，别复用旧流水线
    if STATE["pipeline"] is not None and STATE["pipeline_key"] == key:
        return STATE["pipeline"]
    from paddleocr import PaddleOCRVL
    # 必须显式传 device。paddlex 的流水线自己按 get_default_device()（有 CUDA 就 gpu:0）
    # 挑设备，光靠 paddle.set_device("cpu") 管不住它 —— 4 GB 的 3050 上就出现过
    # 「设备显示 cpu，却照样在 GPU 上建 0.9B 模型然后 OOM」。实测 paddleocr 3.8 +
    # paddle 3.2.1 显式传 cpu / gpu:0 都正常，不再有老的 Place(undefined:0) 问题。
    kw = {k: settings[k] for k in PIPELINE_KEYS if k in settings}
    kw["device"] = dev
    try:
        pl = PaddleOCRVL(**kw)
    except Exception as exc:
        hint = pipeline_error_hint(exc)
        if hint:
            print("[pipeline] %s" % hint, file=sys.stderr)
            raise RuntimeError(hint) from exc
        raise
    STATE["pipeline"] = pl
    STATE["pipeline_key"] = key
    return pl


def render_html(text, file_id):
    """Render a block's markdown/HTML content into display HTML."""
    import markdown as mdlib
    text = text or ""
    text = text.replace('src="imgs/', 'src="/api/asset/%s/imgs/' % file_id)
    text = text.replace("src='imgs/", "src='/api/asset/%s/imgs/" % file_id)
    try:
        return mdlib.markdown(text, extensions=["tables", "fenced_code", "sane_lists"])
    except Exception:
        return "<p>" + text.replace("\n", "<br>") + "</p>"


def md_hardbreak(text):
    """把正文里的换行转成 Markdown 硬换行（行尾两个空格），渲染/导出后才是真换行。

    Markdown 里单个换行只是软换行（渲染成空格），合并多个自身成段的块时
    不加硬换行就会显示成「…a.But we…」这种连在一起的句子。
    """
    return re.sub(r"[ \t]*\n", "  \n", text or "")


# 这些字符本身就会连续出现，折叠会伤到正文
REPEAT_SAFE = set("…—－·~～.。-＞>》】〕）)．")


def _max_pixels(settings):
    """设置里的像素上限，非法值回落到模型默认 28*28*3600。"""
    try:
        v = int(settings.get("max_pixels") or 0)
    except Exception:
        v = 0
    return v if v >= 28 * 28 * 130 else 28 * 28 * 3600


_CHUNK_AUTO_MEMO = {}


def _gpu_total_gb():
    """显卡显存（GB）。先问 nvidia-smi，问不到再问 Paddle；都没有返回 0（按 CPU 处理）。

    只查一次就记住：每批页数在每页识别时都要用，别反复开子进程。
    """
    if "gb" in _CHUNK_AUTO_MEMO:
        return _CHUNK_AUTO_MEMO["gb"]
    gb = 0.0
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        vals = []
        for line in (out.stdout or "").splitlines():
            line = line.strip()
            if line.replace(".", "", 1).isdigit():
                vals.append(float(line))
        if vals:
            gb = max(vals) / 1024.0
    except Exception:
        pass
    if gb <= 0:
        try:
            import paddle
            props = paddle.device.cuda.get_device_properties(0)
            gb = float(getattr(props, "total_memory", 0) or 0) / (1024.0 ** 3)
        except Exception:
            gb = 0.0
    _CHUNK_AUTO_MEMO["gb"] = round(gb, 1)
    return _CHUNK_AUTO_MEMO["gb"]


def _auto_chunk_pages(settings=None):
    """自动每批页数。

    在线识别：固定 5 页（不吃显存，一次多送几页能少排几次队）。
    本地识别按显存：<6G（含 4G 的 3050/1650）1 页；6~12G（含 8G 卡）2 页；
    12~16G 4 页；16G 及以上 5 页。

    老版本默认 4 页，8G 卡直接爆显存；4G 的卡连 2 页都撑不住，只能逐页送。
    （4G 的卡现在压根不给本地识别，这里的 1 页只是兜底。）
    """
    s = settings if isinstance(settings, dict) else {}
    if str(s.get("ocr_backend") or "local") == "online":
        return ONLINE_CHUNK_PAGES
    gb = _gpu_total_gb()
    if gb <= 0:
        return 1
    # 16G 的卡通常报 15.9，所以门槛留 0.5G 余量，别把 16G 判成 12G 档
    if gb >= 15.5:
        return 5
    if gb >= 11.5:
        return 4
    if gb >= 6:
        return 2
    return 1


def _chunk_pages(settings):
    """每批识别的页数：1 = 最省显存（逐页送），越大 GPU 一次算得越多、越吃显存。
    settings 里留空 / 0 = 按设备自动（见 _auto_chunk_pages）。"""
    try:
        v = int(settings.get("chunk_pages") or 0)
    except Exception:
        v = 0
    if v < 1:
        v = _auto_chunk_pages(settings)
    return max(1, min(CHUNK_PAGES_MAX, v))


def set_paddle_device(settings=None):
    """按设置切到 GPU。v2.1.12 起不再回落 CPU：没有可用显卡就直接报错。

    以前失败会静默落到 cpu，结果 4 GB 的卡上「设备显示 cpu、照样在 GPU 建模型」，
    真回落成功了则是一页几分钟的折磨。现在本地识别只有 GPU 一条路，切不过去
    就抛 RuntimeError，由 _local_device_guard 翻译成人话，让用户去用在线。
    """
    s = settings if isinstance(settings, dict) else load_settings()
    dev = str(s.get("device") or "").strip() or "gpu:0"
    if dev.lower().startswith("cpu"):
        dev = "gpu:0"           # 老配置里存过的 cpu 已经没意义了
    try:
        import paddle
    except Exception as exc:
        raise RuntimeError("没装 PaddlePaddle（%s），本地识别用不了，请改用「在线」识别。" % exc)
    try:
        paddle.set_device(dev)
        return dev
    except Exception as exc:
        cap = local_capability()
        raise RuntimeError(cap["reason"] or ("%s 不可用（%s），本地识别用不了，请改用「在线」识别。"
                                             % (dev, exc)))


def _nvidia_gpu_name():
    """Windows 自己认到的第一块 NVIDIA 卡（nvidia-smi 偶尔不出声时用）。"""
    if "_NVNAME" in globals():
        return globals()["_NVNAME"]
    name = ""
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "(Get-CimInstance Win32_VideoController).Name"],
            capture_output=True, timeout=20,
            encoding="utf-8", errors="ignore").stdout or ""
        for line in out.splitlines():
            if "nvidia" in line.lower():
                name = line.strip()
                break
    except Exception:
        pass
    globals()["_NVNAME"] = name
    return name


def _cuda_build():
    """装的 Paddle 是不是 CUDA 版（True/False；没装到也算 False）。"""
    try:
        import paddle
        return bool(paddle.is_compiled_with_cuda())
    except Exception:
        return False


def local_capability():
    """本地识别能不能用：必须 CUDA 版飞桨 + 显存 >= 8 GB。

    v2.1.12 起本地识别只剩 GPU 一条路，CPU 那条彻底拆了 —— 4 GB 的 3050 在 CPU
    上一页要三到五分钟，与其让用户干等，不如直接只给在线。返回
    {"ok": bool, "code": ..., "vram_gb": float, "reason": 给用户看的一句话}。
    """
    if not _cuda_build():
        nv = _nvidia_gpu_name()
        if nv:
            return {"ok": False, "code": "cpu_build", "vram_gb": _gpu_total_gb(),
                    "reason": ("这台机器有 NVIDIA 显卡（%s），但装的是 CPU 版 PaddlePaddle，"
                               "显卡没有被用上，所以本地识别不可用。回程序目录双击 install.bat "
                               "重装一次（看 _install_report.txt 里「cuda build: True」就算成功）；"
                               "重装之前只能用「在线」识别。" % nv)}
        return {"ok": False, "code": "no_cuda", "vram_gb": 0.0,
                "reason": ("没检测到可用的 NVIDIA 显卡（装的是 CPU 版 PaddlePaddle，或这台机器没有独显），"
                           "本地识别不可用，只能用「在线」识别。")}
    gb = _gpu_total_gb()
    if gb and gb < VRAM_MIN_GB:
        return {"ok": False, "code": "vram", "vram_gb": gb,
                "reason": ("显卡显存只有 %.1f GB，本地识别至少要 8 GB（0.9B 的模型加版面模型"
                           "实测占 5 GB 上下，4 GB 的卡连第一个 4 GB 都放不下，直接 OOM）。"
                           "这台机器只能用「在线」识别；换一块显存 >= 8 GB 的卡才会出现「本地」选项。"
                           % gb)}
    return {"ok": True, "code": "ok", "vram_gb": gb,
            "reason": "" if gb else "读不到显存，先按 GPU 试，OOM 时请改用在线识别"}


def _local_device_guard(settings=None):
    """本地识别动手前先确认这台机器真能跑 GPU，别让 0.9B 模型白下一场再 OOM。

    v2.1.12 起不再有「本地 CPU 识别」这条路：显存不够或没有 CUDA 版飞桨，
    直接在门口拦住，给一句人能看懂的话，并告诉用户去用「在线」。
    """
    s = settings if isinstance(settings, dict) else load_settings()
    cap = local_capability()
    if not cap["ok"]:
        raise RuntimeError(cap["reason"])
    return set_paddle_device(s)


def collapse_repeats(text):
    """折叠 VLM 退化造成的同一字符长串重复：你好好好好好好好 -> 你好。

    只处理「单个字符连续 >= 4 次」这种几乎不可能由正常排版产生的形态，
    省略号、破折号等正常连续字符不动。返回 (处理后的文本, 折叠处数)。
    """
    if not text:
        return text, 0
    hits = [0]

    def _sub(m):
        ch = m.group(1)
        # 只折叠汉字：数字（10000）、字母（AAAA）、省略号等正常重复一律不动
        if not ("\u4e00" <= ch <= "\u9fff") or ch in REPEAT_SAFE:
            return m.group(0)
        hits[0] += 1
        return ch

    return re.sub(r"(.)\1{3,}", _sub, text), hits[0]


def build_blocks(data, markdown_text, file_id):
    """Turn parsing_res_list into UI-friendly blocks."""
    blocks = []
    for b in data.get("parsing_res_list", []):
        label = b.get("block_label", "text")
        content = b.get("block_content", "") or ""
        bbox = b.get("block_bbox") or [0, 0, 0, 0]
        html = ""
        if content.strip():
            html = render_html(content, file_id)
        elif label in ("image", "chart", "seal", "figure", "header_image", "footer_image"):
            m = re.search(r"imgs/([A-Za-z0-9_.\-]*%d_%d_%d_%d[A-Za-z0-9_.\-]*)" % tuple(bbox), markdown_text)
            if not m:
                m = re.search(r'src="imgs/([^"]+)"', markdown_text)
            if m:
                html = '<div class="block-image"><img src="/api/asset/%s/imgs/%s" alt="%s"></div>' % (
                    file_id, m.group(1), label)
        blocks.append({
            "id": b.get("block_id", len(blocks)),
            "label": label,
            "content": content,
            "bbox": bbox,
            "order": b.get("block_order"),
            "group": b.get("group_id"),
            "html": html,
        })
    return blocks


def blocks_from_markdown(md, file_id):
    """Rebuild editable blocks after a manual page-markdown edit."""
    chunks = [c for c in re.split(r"\n\s*\n", md or "") if c.strip()]
    blocks = []
    for i, chunk in enumerate(chunks):
        label = "table" if "<table" in chunk.lower() else (
            "formula" if ("$$" in chunk or "\\begin{" in chunk) else "text")
        blocks.append({
            "id": "m%d" % i,
            "label": label,
            "content": chunk.strip("\n"),
            "bbox": [0, 0, 0, 0],
            "order": i + 1,
            "group": None,
            "html": render_html(chunk, file_id),
        })
    return blocks


# ------------------------------------------------------------------ 页面方向回正
# 在线识别默认开「方向纠正」：整页横放/放反（插图页最常见）时它先把页面转正再检测，
# 于是 page_N.json 里的 width/height 和 bbox 都落在"转正之后"那个空间里，而
# /api/page 给的是原页。结果就是那些页的红框、蓝框整片离位（图片汇集里最明显）。
# 这里按 doc_preprocessor_res.angle 把 bbox 转回原页坐标，只做一次（orient_fixed 标记）。
_ANGLE_CACHE = {}


def _page_angles(file_id, max_age=45.0):
    """每页识别时的旋转角度（0/90/180/270）。带短缓存，避免每次载入都扫一遍目录。"""
    now = time.time()
    hit = _ANGLE_CACHE.get(file_id)
    if hit and (now - hit[0]) < max_age:
        return hit[1]
    out = {}
    try:
        for p in (resdir(file_id)).glob("page_*.json"):
            name = p.stem
            try:
                idx = int(name[len("page_"):])
            except Exception:
                continue
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                continue
            res = raw.get("res") if isinstance(raw.get("res"), dict) else raw
            ang = ((res or {}).get("doc_preprocessor_res") or {}).get("angle")
            try:
                ang = int(ang or 0) % 360
            except Exception:
                ang = 0
            if ang in (90, 180, 270):
                out[idx] = ang
    except Exception:
        pass
    _ANGLE_CACHE[file_id] = (now, out)
    return out


def _unrot_bbox(bb, ang, ow, oh):
    """把"转正空间"里的 bbox 转回原页坐标。ow/oh = 识别时的页宽/页高。"""
    try:
        x1, y1, x2, y2 = [float(v) for v in (bb or [])[:4]]
    except Exception:
        return bb
    if ang == 180:
        return [ow - x2, oh - y2, ow - x1, oh - y1]
    if ang == 270:                       # 识别前顺时针转了 90°：ow=原页高，oh=原页宽
        return [y1, ow - x2, y2, ow - x1]
    if ang == 90:                        # 逆时针转了 90°：ow=原页高，oh=原页宽
        return [oh - y2, x1, oh - y1, x2]
    return bb


def fix_page_orientation(pg, ang):
    """把一页的 width/height、页面框、区块框、合并框统一转到原页坐标上。"""
    if ang not in (90, 180, 270) or not isinstance(pg, dict):
        return pg
    try:
        ow = float(pg.get("width") or 0)
        oh = float(pg.get("height") or 0)
    except Exception:
        return pg
    if not (ow > 0 and oh > 0):
        return pg
    for b in pg.get("blocks") or []:
        if not isinstance(b, dict):
            continue
        if b.get("bbox"):
            b["bbox"] = _unrot_bbox(b["bbox"], ang, ow, oh)
        for mb in b.get("merged_boxes") or []:
            if isinstance(mb, dict) and mb.get("coordinate"):
                mb["coordinate"] = _unrot_bbox(mb["coordinate"], ang, ow, oh)
    for bx in pg.get("boxes") or []:
        if isinstance(bx, dict) and bx.get("coordinate"):
            bx["coordinate"] = _unrot_bbox(bx["coordinate"], ang, ow, oh)
    if ang in (90, 270):
        pg["width"], pg["height"] = oh, ow
    return pg


def normalize_orientation(data, file_id):
    if not isinstance(data, dict):
        return data
    pages = data.get("pages") or []
    if not pages:
        return data
    angles = _page_angles(file_id)
    if not angles:
        return data
    for pi, pg in enumerate(pages):
        if not isinstance(pg, dict) or pg.get("orient_fixed"):
            continue
        ang = angles.get(pi)
        if not ang:
            continue
        fix_page_orientation(pg, ang)
        pg["orient_fixed"] = 1        # 转过了，再载入就别转第二次
    return data


def load_result(file_id):
    p = result_path(file_id)
    if not p.exists():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None
    try:
        return normalize_orientation(data, file_id)
    except Exception as exc:
        print("[orient] %s" % exc, file=sys.stderr)
        return data


def write_result(file_id, data):
    result_path(file_id).write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    (resdir(file_id) / "result.md").write_text(
        "\n\n".join(pg.get("markdown", "") for pg in data.get("pages", [])), encoding="utf-8")


# ------------------------------------------------------------------ 人工复核（低置信区块标可信）
def verified_path(file_id):
    return resdir(file_id) / "verified.json"


def load_verified(file_id):
    p = verified_path(file_id)
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8")) or {}
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def save_verified(file_id, data):
    verified_path(file_id).parent.mkdir(parents=True, exist_ok=True)
    verified_path(file_id).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


# ------------------------------------------------------------------ 译文核实（未核实翻译 / 已核实翻译）
# 跟上面的「检查」是两份记录：检查管「原文识别对不对」，这里管「这段译文我人工核过了」。
# 存法一样（页 → bbox 整数串列表），文件分开，互不覆盖。
def trv_path(file_id):
    return resdir(file_id) / "trverified.json"


def load_trv(file_id):
    p = trv_path(file_id)
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8")) or {}
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def save_trv(file_id, data):
    trv_path(file_id).parent.mkdir(parents=True, exist_ok=True)
    trv_path(file_id).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def bbox_key(c):
    """与前端一致的 bbox 键（四舍五入后的整数串）。"""
    try:
        return ",".join(str(int(round(float(v)))) for v in (c or []))
    except Exception:
        return ""


def replace_block_text_in_md(md, blocks, bid, new_text):
    """在页 markdown 里定位某块并替换，定位不到就返回 None。

    只看「唯一命中」或「前后邻块作锚点能确认」的候选：
    页码这类块（“二”“四”）在 markdown 里根本不存在，硬替换会改坏正文（曾把
    “七二一”改成“七二（x）一”），所以宁可不改，交给前端提示用户核对。
    """
    md = md or ""
    blocks = blocks or []
    idx = None
    for i, b in enumerate(blocks):
        if str(b.get("id")) == str(bid):
            idx = i
            break
    if idx is None:
        return None
    t = (blocks[idx].get("content") or "").strip()
    if not t:
        return None
    nxt = next(((b.get("content") or "").strip() for b in blocks[idx + 1:]
                if (b.get("content") or "").strip()), "")
    prv = next(((b.get("content") or "").strip() for b in reversed(blocks[:idx])
                if (b.get("content") or "").strip()), "")
    cands, pos = [], 0
    while True:
        k = md.find(t, pos)
        if k < 0:
            break
        cands.append(k)
        pos = k + 1
    if not cands:
        return None
    if len(cands) == 1:
        k = cands[0]
        return md[:k] + new_text + md[k + len(t):]
    best = None
    for k in cands:
        score = 0
        if nxt and nxt[:10] in md[k + len(t): k + len(t) + len(nxt) + 40]:
            score += 3
        if prv and prv[-10:] and prv[-10:] in md[max(0, k - len(prv) - 40):k]:
            score += 2
        if score and (best is None or score > best[0]):
            best = (score, k)
    if not best:
        return None
    k = best[1]
    return md[:k] + new_text + md[k + len(t):]


LOW_CONF = 0.8           # 存疑（低置信）阈值默认值，同时也是上限；前端可在 0.5–0.8 之间调，随请求的 conf 参数传进来
CONF_MIN, CONF_MAX = 0.5, 0.8
REVIEW_CACHE = {}


def clamp_conf(v):
    """把前端传来的存疑阈值收进 0.5–0.8，非法值回落到默认 0.8。"""
    try:
        c = float(v)
    except (TypeError, ValueError):
        return LOW_CONF
    if c != c:                      # NaN
        return LOW_CONF
    return min(CONF_MAX, max(CONF_MIN, c))


def _box_in_block(coord, bk):
    """框中心是否落在块 bbox 里（合并块之后块 bbox 是并集，和 layout 框对不上）。"""
    try:
        x1, y1, x2, y2 = [float(v) for v in (coord or [])]
        bx1, by1, bx2, by2 = [float(v) for v in str(bk).split(",")]
    except Exception:
        return False
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    return (bx1 - 1) <= cx <= (bx2 + 1) and (by1 - 1) <= cy <= (by2 + 1)


def review_items(file_id, conf=None):
    """全书「待人工确认」清单：低置信且未标可信的区块。按 result.json 的 mtime + 阈值缓存。"""
    rp = result_path(file_id)
    if not rp.exists():
        return []
    mt = rp.stat().st_mtime
    conf = LOW_CONF if conf is None else clamp_conf(conf)
    hit = REVIEW_CACHE.get(file_id)
    if hit and abs(hit[0] - mt) < 1e-6 and abs(hit[1] - conf) < 1e-9:
        return hit[2]
    data = json.loads(rp.read_text(encoding="utf-8"))
    ver = load_verified(file_id)
    items = []
    for pi, pg in enumerate(data.get("pages", [])):
        vset = set(ver.get(str(pi)) or [])
        smap = {}
        for b in pg.get("boxes") or []:
            smap[bbox_key(b.get("coordinate"))] = b.get("score") or 0
        for b in pg.get("blocks") or []:
            txt = (b.get("content") or "").strip()
            if not txt:
                continue
            k = bbox_key(b.get("bbox"))
            score = smap.get(k)
            contained = [x for x in (pg.get("boxes") or [])
                         if _box_in_block(x.get("coordinate"), k)]
            if score is None and contained:                 # 合并块：块 bbox 是并集，取里面最差那格的分
                score = min((x.get("score") or 0) for x in contained)
            if score is None or score >= conf:
                continue
            ckeys = [bbox_key(x.get("coordinate")) for x in contained]
            verified = (k in vset) or (bool(ckeys) and all(ck in vset for ck in ckeys))
            items.append({
                "page": pi, "bid": b.get("id"), "bbox": b.get("bbox"),
                "label": b.get("label") or "text", "score": round(float(score), 3),
                "text": txt, "key": k, "verified": verified,
                "merged": len(b.get("merged_orig") or []),
            })
    REVIEW_CACHE[file_id] = (mt, conf, items)
    return items


# --------------------------------------------------------------------------- queue
def ensure_worker():
    with STATE["cond"]:
        w = STATE["worker"]
        if w is not None and w.is_alive():
            return
        t = threading.Thread(target=queue_worker, name="parse-worker", daemon=True)
        STATE["worker"] = t
        t.start()
        print("[q] spawn worker at %s" % time.strftime("%H:%M:%S"), file=sys.stderr, flush=True)


def queue_worker():
    print("[q] worker start at %s" % time.strftime("%H:%M:%S"), file=sys.stderr, flush=True)
    while True:
        with STATE["cond"]:
            while not STATE["queue"]:
                if STATE.get("worker_stop"):        # 「停止飞桨」要求退出：没有活就收工
                    STATE["worker"] = None
                    STATE["worker_stop"] = False
                    print("[q] worker exit at %s" % time.strftime("%H:%M:%S"), file=sys.stderr, flush=True)
                    return
                STATE["cond"].wait(0.8)
            if STATE.get("worker_stop"):
                STATE["queue"].clear()
                STATE["worker"] = None
                STATE["worker_stop"] = False
                print("[q] worker exit at %s" % time.strftime("%H:%M:%S"), file=sys.stderr, flush=True)
                return
            file_id, force = STATE["queue"].popleft()
            print("[q] pick %s at %s" % (file_id, time.strftime("%H:%M:%S")), file=sys.stderr, flush=True)
        try:
            run_parse(file_id, force)
        except Exception:
            traceback.print_exc()
        finally:
            with STATE["cond"]:
                STATE["cond"].notify_all()


def enqueue(file_id, force=False):
    with STATE["cond"]:
        STATE["queue"] = collections.deque(x for x in STATE["queue"] if x[0] != file_id)
        STATE["queue"].append((file_id, bool(force)))
        job = STATE["jobs"].setdefault(file_id, {"status": "idle", "stage": ""})
        job.update(status="queued", stage="排队中", percent=0, page=0, total=0,
                   error="", cancel=False, queued_at=time.time(), started=0, elapsed=0)
        STATE["cond"].notify_all()
        pos = list(x[0] for x in STATE["queue"]).index(file_id) + 1
    print("[q] enqueue %s at %s pos=%d" % (file_id, time.strftime("%H:%M:%S"), pos), file=sys.stderr, flush=True)
    ensure_worker()
    with STATE["cond"]:
        STATE["cond"].notify_all()
    return pos


def cancel_job(file_id):
    with STATE["cond"]:
        q = [x for x in STATE["queue"] if x[0] != file_id]
        was_queued = len(q) != len(STATE["queue"])
        STATE["queue"] = collections.deque(q)
        job = STATE["jobs"].get(file_id)
        if job:
            job["cancel"] = True
    if was_queued:
        set_job(file_id, status="cancelled", stage="已取消", percent=0, cancel=False)
        return {"ok": True, "status": "cancelled"}
    if job and job.get("status") == "running":
        set_job(file_id, stage="正在停止…")
        return {"ok": True, "status": "stopping"}
    return {"ok": True, "status": (job or {}).get("status", "idle")}


def start_parse(file_id, force=False):
    item = get_item(file_id)
    if item is None:
        return {"error": "文件不存在"}, 404
    job = get_job(file_id)
    if job.get("status") in ("running", "queued"):
        return {"ok": True, "status": job["status"], "position": 0}, 200
    if not force and result_path(file_id).exists() and item.get("parsed"):
        set_job(file_id, status="done", stage="已缓存", percent=100)
        return {"ok": True, "status": "done"}, 200
    pos = enqueue(file_id, force)
    return {"ok": True, "status": "queued", "position": pos}, 200


def run_parse(file_id, force):
    item = get_item(file_id)
    if item is None:
        return
    settings = load_settings()
    out = resdir(file_id)
    out.mkdir(parents=True, exist_ok=True)
    started = time.time()
    chunk_paths = []
    if (settings.get("ocr_backend") or "local") == "online":
        return run_parse_online(file_id, force, item, settings, out, started)
    try:
        _local_device_guard(settings)
        total = page_count(item["path"])
        set_job(file_id, status="running", stage="加载模型（首次约 20-40 秒）",
                started=started, percent=1, page=0, total=total, error="", cancel=False)
        if job_cancelled(file_id):
            raise Cancelled()
        pl = get_pipeline(settings)
        if job_cancelled(file_id):
            raise Cancelled()
        set_job(file_id, stage="版面分析与 VLM 识别中", percent=2)
        pages, texts = [], []
        processed = 0
        repeats_total = 0
        src = item["path"]
        chunk = _chunk_pages(settings)
        # 断点续跑：服务重启 / 手动中断后，复用已落盘的 page_N.json + page_N.md，
        # 从第一处缺口继续，不重跑已完成的页（force=True 时忽略，从头重来）。
        if not force and src.lower().endswith(".pdf") and total > chunk:
            while processed < total:
                pj = out / ("page_%d.json" % processed)
                pm = out / ("page_%d.md" % processed)
                if not (pj.exists() and pm.exists()):
                    break
                try:
                    rdata = json.loads(pj.read_text(encoding="utf-8"))
                except Exception:
                    break
                if isinstance(rdata, dict) and isinstance(rdata.get("res"), dict):
                    rdata = rdata["res"]
                if not isinstance(rdata, dict):
                    break
                try:
                    rmd = pm.read_text(encoding="utf-8")
                except Exception:
                    break
                rboxes = []
                rld = rdata.get("layout_det_res") or {}
                if isinstance(rld, dict):
                    for b in rld.get("boxes", []):
                        rboxes.append({
                            "label": b.get("label", ""),
                            "coordinate": b.get("coordinate", [0, 0, 0, 0]),
                            "score": round(float(b.get("score", 0)), 4),
                            "order": b.get("order"),
                        })
                pages.append({
                    "index": processed,
                    "width": rdata.get("width") or 0,
                    "height": rdata.get("height") or 0,
                    "blocks": build_blocks(rdata, rmd, file_id),
                    "boxes": rboxes,
                    "markdown": rmd,
                    "repeat_fixed": 0,
                })
                texts.append(rmd)
                processed += 1
        resume_at = processed
        if resume_at and resume_at < total:
            print("[resume] %s reuse %d/%d pages" % (file_id, resume_at, total),
                  file=sys.stderr, flush=True)
            set_job(file_id, page=resume_at,
                    percent=max(3, int(min(99, resume_at * 100.0 / (total or 1)))),
                    stage="继续解析：已复用前 %d 页，从第 %d 页接着跑" % (resume_at, resume_at + 1))
        if src.lower().endswith(".pdf") and total > chunk:
            plan = []
            for s in range(resume_at, total, chunk):
                e = min(s + chunk, total)
                cp = out / ("_chunk_%d_%d.pdf" % (s, e))
                try:
                    pdf_chunk(src, s, e, cp)
                    plan.append((str(cp), s, e))
                    chunk_paths.append(cp)
                except Exception as exc:
                    print("[chunk] %s" % exc, file=sys.stderr)
            if not plan and resume_at < total:
                plan = [(src, 0, total)]
        else:
            plan = [(src, 0, total or 1)]

        for inp, cstart, cend in plan:
            if job_cancelled(file_id):
                raise Cancelled()
            span = "%d-%d" % (cstart + 1, cend) if len(plan) > 1 else ""
            set_job(file_id, stage="版面分析与 VLM 识别中" + ((" · 第 %s 页" % span) if span else ""))
            for res in pl.predict_iter(inp, use_queues=False,
                                       max_pixels=_max_pixels(settings)):
                if job_cancelled(file_id):
                    raise Cancelled()
                data = {}
                try:
                    data = res.json.get("res", res.json)
                except Exception:
                    data = {}
                if isinstance(data, dict) and data.get("error"):
                    raise RuntimeError(str(data.get("error"))[:500])
                i = processed
                try:
                    res.save_to_markdown(save_path=str(out / ("page_%d.md" % i)))
                    page_md = (out / ("page_%d.md" % i)).read_text(encoding="utf-8")
                except Exception as exc:
                    print("[md] save failed:", exc, file=sys.stderr)
                    page_md = (getattr(res, "markdown", None) or {}).get("markdown_texts", "")
                    (out / ("page_%d.md" % i)).write_text(page_md, encoding="utf-8")
                repeat_fixed = 0
                if settings.get("collapse_repeats", True):
                    raw_md = page_md
                    page_md, repeat_fixed = collapse_repeats(page_md)
                    if repeat_fixed:
                        # 留一份未折叠的原文，方便人工比对
                        (out / ("page_%d.raw.md" % i)).write_text(raw_md, encoding="utf-8")
                        (out / ("page_%d.md" % i)).write_text(page_md, encoding="utf-8")
                if repeat_fixed:
                    repeats_total += repeat_fixed
                texts.append(page_md)
                try:
                    res.save_to_json(save_path=str(out / ("page_%d.json" % i)))
                except Exception:
                    pass
                boxes = []
                ld = data.get("layout_det_res") or {}
                if isinstance(ld, dict):
                    for b in ld.get("boxes", []):
                        boxes.append({
                            "label": b.get("label", ""),
                            "coordinate": b.get("coordinate", [0, 0, 0, 0]),
                            "score": round(float(b.get("score", 0)), 4),
                            "order": b.get("order"),
                        })
                pages.append({
                    "index": i,
                    "width": data.get("width") or 0,
                    "height": data.get("height") or 0,
                    "blocks": build_blocks(data, page_md, file_id),
                    "boxes": boxes,
                    "markdown": page_md,
                    "repeat_fixed": repeat_fixed,
                })
                processed += 1
                if total:
                    pct = int(min(99, max(3, processed * 100.0 / total)))
                else:
                    pct = 0
                set_job(file_id, page=processed, total=total or processed, percent=pct,
                        stage="正在识别第 %d 页%s" % (processed, (" / %d" % total) if total else ""))
        if cleanup_if_deleted(file_id):
            return
        if job_cancelled(file_id):
            raise Cancelled()
        full_md = "\n\n".join(texts)
        payload = {
            "id": file_id,
            "name": item["name"],
            "created": time.strftime("%Y-%m-%d %H:%M:%S"),
            "settings": settings,
            "markdown": full_md,
            "pages": pages,
            "repeat_fixed": repeats_total,
        }
        write_result(file_id, payload)
        items = load_index()
        for x in items:
            if x["id"] == file_id:
                x["parsed"] = True
                x["pages"] = len(pages)
                x["parsed_at"] = time.strftime("%Y-%m-%d %H:%M")
        save_index(items)
        set_job(file_id, status="done", stage="完成", percent=100,
                page=len(pages), total=len(pages) or total, elapsed=round(time.time() - started, 1))
    except Cancelled:
        shutil.rmtree(out, ignore_errors=True)
        items = load_index()
        changed = False
        for x in items:
            if x["id"] == file_id:
                x["parsed"] = False
                changed = True
        if changed:
            save_index(items)
        set_job(file_id, status="cancelled", stage="已停止", percent=0, cancel=False,
                elapsed=round(time.time() - started, 1))
    except Exception as exc:
        traceback.print_exc()
        set_job(file_id, status="error", stage="失败", error=str(exc)[:1500],
                elapsed=round(time.time() - started, 1))
    finally:
        for cp in chunk_paths:
            try:
                Path(cp).unlink()
            except Exception:
                pass
        cleanup_if_deleted(file_id)


# ------------------------------------------------- 在线识别（PaddleOCR 官方 API）
# 官方规则：每用户、每模型、每日 20000 页；超额返回 429；单文件建议不超过 1000 页。
# 官方没有余额查询接口，所以这里按“本机成功提交的页数”记账，再用上限相减显示剩余。
ONLINE_LIMIT = 20000
ONLINE_USAGE = WEB / "online_usage.json"
ONLINE_MODELS = ("PaddleOCR-VL-1.8",)


def online_model_of(s):
    """在线只提供 1.8 一个模型；配置里存着别的（1.6 已下线 / 1.5 / 初版 / PP-StructureV3）
    一律按 1.8 走，别让人选到一个一提交就 500 的模型。"""
    m = str((s or {}).get("online_model") or "").strip()
    return m if m in ONLINE_MODELS else ONLINE_MODELS[0]
ONLINE_LOCK = threading.Lock()


def online_token(settings=None):
    s = settings or load_settings()
    return str(s.get("paddle_token") or os.environ.get("PADDLEOCR_ACCESS_TOKEN") or "").strip()


def online_usage():
    try:
        d = json.loads(ONLINE_USAGE.read_text(encoding="utf-8"))
    except Exception:
        d = {}
    if not isinstance(d, dict):
        d = {}
    if d.get("day") != time.strftime("%Y-%m-%d"):
        d = {"day": time.strftime("%Y-%m-%d"), "pages": {}, "exhausted": False}
    return d


def _online_write(d):
    try:
        ONLINE_USAGE.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def online_bump(pages, model):
    with ONLINE_LOCK:
        d = online_usage()
        d.setdefault("pages", {})
        d["pages"][model] = int(d["pages"].get(model, 0)) + max(0, int(pages))
        d["updated"] = time.strftime("%Y-%m-%d %H:%M:%S")
        _online_write(d)
        return d


def online_mark_exhausted(model):
    with ONLINE_LOCK:
        d = online_usage()
        d["exhausted"] = True
        d["exhausted_model"] = model
        _online_write(d)
        return d


def online_status(settings=None):
    s = settings or load_settings()
    model = online_model_of(s)
    d = online_usage()
    used = int((d.get("pages") or {}).get(model, 0))
    return {
        "ready": bool(online_token(s)),
        "token_set": bool(online_token(s)),
        "model": model,
        "models": list(ONLINE_MODELS),
        "used_today": used,
        "limit": ONLINE_LIMIT,
        "remaining": max(0, ONLINE_LIMIT - used),
        "exhausted": bool(d.get("exhausted")),
        "day": d.get("day"),
        "updated": d.get("updated") or "",
        "backend": s.get("ocr_backend") or "local",
        "note": "官方无余额接口，剩余按本机提交页数估算",
    }


def _online_patch_models():
    """官方 SDK 的 Model 枚举还停在 1.6，但服务端已经支持 1.8（2026-12 实测）。
    这里把 1.8 注册进枚举，后面 parse_document 就照常把字符串发出去，其余代码不用改。"""
    try:
        from paddleocr._api_client import models as _m
    except Exception:
        return False
    extra = [m for m in ONLINE_MODELS if m.startswith("PaddleOCR-VL-")]
    if not extra:
        return False
    added = []
    for name in extra:
        if name in _m.Model._value2member_map_:
            continue
        try:
            mem = str.__new__(_m.Model, name)
            mem._name_ = "ONLINE_" + name.replace("PaddleOCR-VL", "VL").replace("-", "_").replace(".", "_")
            mem._value_ = name
            # 先登记值映射，再登记成员名（EnumMeta 不允许重设已有成员，顺序反了会报错）
            _m.Model._value2member_map_[name] = mem
            try:
                _m.Model._member_map_[mem._name_] = mem
                setattr(_m.Model, mem._name_, mem)
            except Exception:
                pass
            added.append(mem)
        except Exception as exc:
            print("[online] 注册在线模型 %s 失败：%s" % (name, exc), file=sys.stderr)
    if added:
        for attr in ("_DOCUMENT_PARSING_MODELS", "_VL_MODELS"):
            cur = getattr(_m, attr, None)
            if isinstance(cur, frozenset):
                setattr(_m, attr, frozenset(set(cur) | set(added)))
    return bool(added)


def _pdx_idempotent():
    """把 paddlex 那条「只准初始化一次」的守卫改成幂等。

    paddlex 在 import 时会无条件执行 repo_manager.initialize()，而这个函数一旦
    发现 PDX 已经初始化过，就直接 raise RuntimeError("PDX has already been
    initialized. Reinitialization is not supported.")。于是只要同一进程里 paddlex
    的 __init__ 被执行第二次（这台机器上装了两份 paddlex，或者某处把 paddlex
    从 sys.modules 里摘掉后又 import——包括 paddleocr 自己那条 import 链），
    在线识别就会崩在 `import paddleocr` 这一行，跟 token、跟网络毫无关系。

    守卫的本意只是「别重复干活」。已经初始化过就直接返回，语义完全一样，
    但不会再把人挡在门外。patch 只动 initialize 这一个人口，别的一概不碰。
    """
    try:
        from paddlex import repo_manager
        from paddlex.repo_manager import core as _core
    except Exception:
        return False                     # paddlex 没装/没装全：交给下面的 import 报错
    if getattr(_core, "_pdx_idempotent", False):
        return True
    try:
        orig = _core.initialize

        def safe_initialize(*args, **kwargs):
            try:
                if _core._GlobalContext.is_initialized():
                    return None          # 已经初始化过：什么都不做，别抛
            except Exception:
                pass
            return orig(*args, **kwargs)

        safe_initialize.__wrapped__ = orig
        _core.initialize = safe_initialize
        repo_manager.initialize = safe_initialize
        _core._pdx_idempotent = True
        return True
    except Exception as exc:
        print("[online] 放行 PDX 重复初始化失败：%s" % exc, file=sys.stderr)
        return False


def _online_client(settings):
    """在线识别的客户端。

    import paddleocr 会连带执行 paddlex 的 __init__（里面做一次 PDX 初始化），
    所以进来先把「重复初始化会抛异常」这个坑填掉，再 import。
    """
    _pdx_idempotent()
    try:
        from paddleocr import PaddleOCRClient
    except RuntimeError as exc:
        msg = str(exc)
        if "PDX has already been initialized" in msg:
            raise RuntimeError(
                "在线识别起不来：这台机器上不止一份 paddlex（PDX 已被初始化过一次）。"
                "先把多出来的那份删掉再重启 WebUI：在 .venv 里执行 "
                "`python -m pip show paddlex` 看装在哪，再检查 %APPDATA%\\Python 下是否还有一份；"
                "实在找不到就重跑 install.bat 让它自己修。原始报错：" + msg
            )
        raise
    except ImportError as exc:
        raise RuntimeError(
            "在线识别组件没装全（paddlex[ocr]）。用好的网络重跑 install.bat，"
            "或执行 `.venv\\Scripts\\python.exe -m pip install \"paddlex[ocr]==3.8.0\"`。原始报错：" + str(exc)
        )
    _online_patch_models()
    tok = online_token(settings)
    if not tok:
        raise RuntimeError("在线识别还没填 Access Token：设置 → 识别 → 在线识别")
    return PaddleOCRClient(token=tok, request_timeout=600.0, poll_timeout=3600.0)


def _online_options(model, settings):
    """在线识别的两项预处理，拆开控制，各有各的道理：

    · 方向纠正（use_doc_orientation_classify）——默认开。
      页面本来就摆正时它判出 angle=0，什么都不动，bbox 仍是原页坐标；
      只有整页放反/横放（90/180/270）才转正，救的是"读成乱码"这种硬伤。
    · 页面拉平（use_doc_unwarping）——默认关。
      它会先把页面重采样成"拉平后的图"再检测，返回的 bbox 就落在那个空间的图上；
      而我们左栏显示的是原页渲染，于是框整段往下/往侧边漂。关掉后框和原图对得上。
    """
    s = settings or {}
    on_unwarp = bool(s.get("online_unwarp"))
    on_orient = bool(s.get("online_orient", True))
    try:
        from paddleocr._api_client import models as M
    except Exception as exc:                      # SDK 变了就退回官方默认，别让识别挂掉
        print("[online options] %s" % exc, file=sys.stderr)
        return None
    cls = M.PPStructureV3Options if str(model).startswith("PP-StructureV3") else M.PaddleOCRVLOptions
    ann = getattr(cls, "__annotations__", {})
    kw = {}
    if "use_doc_unwarping" in ann:
        kw["use_doc_unwarping"] = on_unwarp
    if "use_doc_orientation_classify" in ann:
        kw["use_doc_orientation_classify"] = on_orient
    if not kw:
        return None
    try:
        return cls(**kw)
    except Exception as exc:
        print("[online options] %s" % exc, file=sys.stderr)
        return None


def _online_err(exc):
    """把 SDK 异常翻成人能看懂的中文提示。"""
    name = type(exc).__name__
    msg = str(exc) or name
    low = msg.lower()
    if "Auth" in name or "403" in msg or "unauthorized" in low or "token" in low:
        return "Access Token 无效或已过期（403）：到 aistudio.baidu.com/account/accessToken 重新复制"
    if "RateLimit" in name or "429" in msg:
        return "今天的在线额度用完了（429，每日上限 %d 页）：换模型，或明天再跑" % ONLINE_LIMIT
    if "413" in msg:
        return "文件太大被拒（413）：调小「并行页数」让它分更多批上传"
    if "RequestTimeout" in name or "PollTimeout" in name:
        return "在线识别超时：可以重试，或调小每批页数（%s）" % msg[:120]
    if "ServiceUnavailable" in name or "503" in msg or "504" in msg:
        return "官方服务繁忙或网关超时，稍后再试（%s）" % msg[:120]
    if "500" in msg or "JobFailed" in name:
        return ("官方在线服务返回 500（那边内部出错，不是本机的锅）：等几分钟再点「解析」，"
                "会自动从断点接着做，不用从头跑")
    if "Network" in name:
        return "网络不通，检查代理或网络后重试（%s）" % msg[:120]
    return "%s：%s" % (name, msg[:300])


def _online_retryable(exc):
    """这个异常值不值得原地重试：服务端偶发 5xx / 超时 / 断连可以，配额和令牌不行。"""
    name = type(exc).__name__
    msg = str(exc) or ""
    if "RateLimit" in name or "Auth" in name:
        return False
    if any(k in msg for k in ("429", "403", "413", "401")):
        return False
    if any(k in name for k in ("Timeout", "Connection", "ServiceUnavailable", "ServerError")):
        return True
    return any(k in msg for k in ("500", "502", "503", "504", "Timeout", "timed out",
                                  "Connection", "reset by peer", "RemoteDisconnected"))


def _online_parse_chunk(client, inp, model, settings, file_id, cstart, cend, attempts=3):
    """提交一批页并等结果；服务端偶发 500 / 超时就退避重试，不让整本白跑。"""
    delay = 6
    for i in range(attempts):
        if job_cancelled(file_id):
            raise Cancelled()
        try:
            return client.parse_document(file_path=inp, model=model,
                                         options=_online_options(model, settings))
        except Exception as exc:
            if i >= attempts - 1 or not _online_retryable(exc):
                raise
            wait = delay * (2 ** i)                     # 6s -> 12s
            set_job(file_id, stage="在线服务临时出错（第 %d-%d 页），%d 秒后重试 %d/%d"
                                   % (cstart + 1, cend, wait, i + 1, attempts - 1))
            t0 = time.time()
            while time.time() - t0 < wait:              # 等的时候也要能停
                if job_cancelled(file_id):
                    raise Cancelled()
                time.sleep(0.5)



def _online_boxes(data):
    boxes = []
    ld = (data or {}).get("layout_det_res") or {}
    if isinstance(ld, dict):
        for b in ld.get("boxes", []):
            try:
                boxes.append({
                    "label": b.get("label", ""),
                    "coordinate": b.get("coordinate", [0, 0, 0, 0]),
                    "score": round(float(b.get("score", 0) or 0), 4),
                    "order": b.get("order"),
                })
            except Exception:
                pass
    return boxes


def _online_fetch_images(file_id, idx, mapping):
    """把在线结果里的图片 URL 抓到本地 imgs/，返回 {原引用: 本地文件名}。"""
    import requests
    dest = resdir(file_id) / "imgs"
    dest.mkdir(parents=True, exist_ok=True)
    saved = {}
    for key, url in list(mapping.items())[:200]:
        base = Path(str(key).replace("\\", "/")).name or "img.jpg"
        name = "p%d_%s" % (idx, base)
        try:
            r = requests.get(url, timeout=90)
            r.raise_for_status()
            (dest / name).write_bytes(r.content)
            saved[key] = name
        except Exception as exc:
            print("[online img] %s -> %s" % (str(url)[:90], exc), file=sys.stderr)
    return saved


def _online_page_dict(pg, idx, file_id, settings):
    """把在线返回的一页转成和本地 page_N.json 同构的 (data, markdown)。"""
    data = {}
    pr = getattr(pg, "pruned_result", None)
    if isinstance(pr, dict):
        data = dict(pr)
    if not data:
        raw = getattr(pg, "raw", None)
        if isinstance(raw, dict):
            for k in ("prunedResult", "pruned_result", "res", "result"):
                v = raw.get(k)
                if isinstance(v, dict):
                    data = dict(v)
                    break
    md = str(getattr(pg, "markdown_text", "") or "")
    mapping = {}
    for d in (getattr(pg, "markdown_images", None), getattr(pg, "output_images", None)):
        if isinstance(d, dict):
            for k, v in d.items():
                if isinstance(v, str) and v.startswith("http"):
                    mapping[k] = v
    if mapping:
        saved = _online_fetch_images(file_id, idx, mapping)
        for key, name in saved.items():
            md = md.replace(str(key), "/api/asset/%s/imgs/%s" % (file_id, name))
    if not isinstance(data.get("parsing_res_list"), list) or not data.get("parsing_res_list"):
        data["parsing_res_list"] = [{
            "block_id": str(b["id"]), "block_label": b["label"],
            "block_content": b["content"], "block_bbox": b["bbox"],
            "block_order": b["order"], "group_id": b["group"],
        } for b in blocks_from_markdown(md, file_id)]
    if not data.get("width") or not data.get("height"):
        try:
            pil = _render_page(file_id, idx)
            if pil is not None:
                data["width"], data["height"] = pil.size
        except Exception:
            pass
    return data, md


def run_parse_online(file_id, force, item, settings, out, started):
    """在线识别：调 PaddleOCR 官方 API，结果落成和本地完全一致的 page_N.json / page_N.md。"""
    chunk_paths = []
    client = None
    try:
        total = page_count(item["path"])
        set_job(file_id, status="running", stage="准备在线识别…", started=started,
                percent=1, page=0, total=total, error="", cancel=False)
        st = online_status(settings)
        if not st["token_set"]:
            raise RuntimeError("在线识别还没填 Access Token：设置 → 识别 → 在线识别")
        if st["exhausted"]:
            raise RuntimeError("今天的在线额度已经用完（每日上限 %d 页）：换模型或明天再跑" % ONLINE_LIMIT)
        model = st["model"]
        src = item["path"]
        chunk = _chunk_pages(settings)
        out.mkdir(parents=True, exist_ok=True)
        client = _online_client(settings)
        set_job(file_id, stage="已连上在线识别（%s）" % model, percent=2)
        pages, texts = [], []
        processed = 0
        # 断点续跑：复用已落盘的页，从第一处缺口接着做
        if not force:
            while processed < total:
                pj = out / ("page_%d.json" % processed)
                pm = out / ("page_%d.md" % processed)
                if not (pj.exists() and pm.exists()):
                    break
                try:
                    rdata = json.loads(pj.read_text(encoding="utf-8"))
                    rmd = pm.read_text(encoding="utf-8")
                except Exception:
                    break
                if isinstance(rdata, dict) and isinstance(rdata.get("res"), dict):
                    rdata = rdata["res"]
                rdata = rdata if isinstance(rdata, dict) else {}
                pages.append({"index": processed,
                              "width": rdata.get("width") or 0,
                              "height": rdata.get("height") or 0,
                              "blocks": build_blocks(rdata, rmd, file_id),
                              "boxes": _online_boxes(rdata),
                              "markdown": rmd, "repeat_fixed": 0})
                texts.append(rmd)
                processed += 1
        if processed and processed < total:
            set_job(file_id, page=processed,
                    percent=max(3, int(min(99, processed * 100.0 / (total or 1)))),
                    stage="继续在线识别：已复用前 %d 页" % processed)
        plan = []
        if src.lower().endswith(".pdf") and total > chunk:
            for s0 in range(processed, total, chunk):
                e0 = min(s0 + chunk, total)
                cp = out / ("_online_chunk_%d_%d.pdf" % (s0, e0))
                try:
                    pdf_chunk(src, s0, e0, cp)
                    plan.append((str(cp), s0, e0))
                    chunk_paths.append(cp)
                except Exception as exc:
                    print("[online chunk] %s" % exc, file=sys.stderr)
            if not plan and processed < total:
                plan = [(src, 0, total)]
        else:
            plan = [(src, 0, total or 1)]

        for inp, cstart, cend in plan:
            if job_cancelled(file_id):
                raise Cancelled()
            set_job(file_id, stage="在线识别中 · 第 %d-%d 页" % (cstart + 1, cend))
            res = _online_parse_chunk(client, inp, model, settings, file_id, cstart, cend)
            got = list(getattr(res, "pages", []) or [])
            if not got:
                raise RuntimeError("在线接口没有返回页面结果（模型 %s）" % model)
            online_bump(len(got), model)
            for k, pg in enumerate(got):
                idx = cstart + k
                data, md = _online_page_dict(pg, idx, file_id, settings)
                repeat_fixed = 0
                if settings.get("collapse_repeats", True):
                    raw_md = md
                    md, repeat_fixed = collapse_repeats(md)
                    if repeat_fixed:
                        (out / ("page_%d.raw.md" % idx)).write_text(raw_md, encoding="utf-8")
                (out / ("page_%d.json" % idx)).write_text(
                    json.dumps({"res": data}, ensure_ascii=False), encoding="utf-8")
                (out / ("page_%d.md" % idx)).write_text(md, encoding="utf-8")
                pages.append({"index": idx,
                              "width": data.get("width") or 0,
                              "height": data.get("height") or 0,
                              "blocks": build_blocks(data, md, file_id),
                              "boxes": _online_boxes(data),
                              "markdown": md, "repeat_fixed": repeat_fixed})
                texts.append(md)
                processed = idx + 1
                pct = int(min(99, max(3, processed * 100.0 / (total or 1))))
                set_job(file_id, page=processed, total=total or processed, percent=pct,
                        stage="在线识别 · 已完成 %d 页" % processed)
        if cleanup_if_deleted(file_id):
            return
        if job_cancelled(file_id):
            raise Cancelled()
        payload = {
            "id": file_id,
            "name": item["name"],
            "created": time.strftime("%Y-%m-%d %H:%M:%S"),
            "settings": settings,
            "markdown": "\n\n".join(texts),
            "pages": pages,
            "repeat_fixed": 0,
            "online_model": model,
        }
        write_result(file_id, payload)
        items = load_index()
        for x in items:
            if x["id"] == file_id:
                x["parsed"] = True
                x["pages"] = len(pages)
                x["parsed_at"] = time.strftime("%Y-%m-%d %H:%M")
        save_index(items)
        set_job(file_id, status="done", stage="完成（在线 %s）" % model, percent=100,
                page=len(pages), total=len(pages) or total,
                elapsed=round(time.time() - started, 1))
    except Cancelled:
        items = load_index()
        changed = False
        for x in items:
            if x["id"] == file_id:
                x["parsed"] = False
                changed = True
        if changed:
            save_index(items)
        set_job(file_id, status="cancelled", stage="已停止", percent=0, cancel=False,
                elapsed=round(time.time() - started, 1))
    except Exception as exc:
        msg = _online_err(exc)
        try:
            if "RateLimit" in type(exc).__name__ or "429" in str(exc):
                online_mark_exhausted(settings.get("online_model") or ONLINE_MODELS[0])
        except Exception:
            pass
        traceback.print_exc()
        # 已经落盘的页别丢：写成一份「部分结果」，界面照样能看能校，
        # 再点「解析」会走上面的断点续跑，从缺的第一页接着做。
        pages_done = list(locals().get("pages") or [])
        texts_done = list(locals().get("texts") or [])
        tot = locals().get("total") or 0
        if pages_done:
            try:
                write_result(file_id, {
                    "id": file_id,
                    "name": item["name"],
                    "created": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "settings": settings,
                    "markdown": "\n\n".join(t for t in texts_done if isinstance(t, str)),
                    "pages": pages_done,
                    "repeat_fixed": 0,
                    "online_model": locals().get("model") or (settings.get("online_model") or ""),
                    "partial": True,
                    "pages_total": tot or len(pages_done),
                })
                items = load_index()
                for x in items:
                    if x["id"] == file_id:
                        x["parsed"] = True
                        x["pages"] = len(pages_done)
                        x["partial"] = True
                save_index(items)
                msg += "（已保留前 %d / %s 页，再点「解析」会从第 %d 页接着做）" % (
                    len(pages_done), tot or "?", len(pages_done) + 1)
            except Exception as exc2:
                print("[online partial save] %s" % exc2, file=sys.stderr)
        set_job(file_id, status="error",
                stage=("失败（已保留 %d 页）" % len(pages_done)) if pages_done else "失败",
                error=msg, page=len(pages_done), elapsed=round(time.time() - started, 1))
    finally:
        for cp in chunk_paths:
            try:
                Path(cp).unlink()
            except Exception:
                pass
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
        cleanup_if_deleted(file_id)


# --------------------------------------------------------------------------- routes
@app.get("/")
def index_page():
    return send_from_directory(str(WEB / "static"), "index.html")


@app.get("/static/<path:fn>")
def static_files(fn):
    resp = send_from_directory(str(WEB / "static"), fn)
    resp.headers["Cache-Control"] = "no-cache, max-age=0"
    return resp


@app.get("/api/health")
def health():
    try:
        import paddle
        gpu = paddle.is_compiled_with_cuda()
        ver = paddle.__version__
    except Exception:
        gpu, ver = None, "loading"
    try:
        cap = local_capability()
    except Exception as exc:
        cap = {"ok": False, "code": "error", "vram_gb": 0.0, "reason": str(exc)}
    return jsonify({"ok": True, "paddle": ver, "cuda": gpu,
                    "model": "PaddleOCR-VL-1.8 (0.9B)",
                    "version": app_version(),
                    "root": str(ROOT),
                    "cache_home": str(CACHE_HOME),
                    "path_note": (_path_guard.describe(ROOT) if _path_guard else ""),
                    "vram_gb": _gpu_total_gb(),
                    "device": str(load_settings().get("device") or ""),
                    # v2.1.12：本地识别能不能用，前端据此决定要不要给「本地」选项
                    "local_ok": cap["ok"],
                    "local_code": cap.get("code", ""),
                    "local_reason": cap.get("reason", ""),
                    "loaded": STATE["pipeline"] is not None})


# ---------------------------------------------------------------- 一键自检
# 只读，不写任何文件；浏览器打开 /api/selftest 看表格，?json=1 拿 JSON。
_SELFTEST_HTML = """<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>自检 · PaddleOCR-VL 工作台</title>
<style>
:root{--bg:#f7f8fa;--line:#e6e8ee;--muted:#6b7280;--ok:#14804a;--bad:#c0322b;--warn:#b45309}
*{box-sizing:border-box}
body{margin:0;padding:28px 30px 60px;background:var(--bg);
  font:14px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2430}
h1{margin:0 0 6px;font-size:20px}
.sub{color:var(--muted);margin:0 0 18px;font-size:13px}
.sum{display:inline-flex;gap:18px;align-items:center;background:#fff;border:1px solid var(--line);
  border-radius:10px;padding:12px 18px;margin-bottom:18px;font-size:15px}
.sum b{font-size:17px}
.pill{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600;white-space:nowrap}
.pill.ok{background:#e7f6ee;color:var(--ok)}
.pill.bad{background:#fdecea;color:var(--bad)}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{background:#fafbfc;font-weight:600;color:#424a5c;font-size:13px}
tr:last-child td{border-bottom:0}
td.g{color:var(--muted);white-space:nowrap;width:110px}
td.s{width:70px;white-space:nowrap}
td.d{color:#4b5563;font-size:13px}
tr.bad td{background:#fffafa}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.note{margin-top:16px;color:var(--muted);font-size:13px}
.note code{background:#eef1f5;border-radius:4px;padding:1px 5px}
</style></head><body>
<h1>自检报告</h1>
<p class="sub">只读检查，不改任何数据。刷新页面即重跑。</p>
__BODY__
<p class="note">接口类失败先看 <code>run.log</code>；按钮「没有任何引用」说明它是死的（或改过 id 忘了改 JS）。
数据类是文件被外部动过，可到「我的数据 → 清理残留结果」看看。</p>
</body></html>"""


@app.get("/api/selftest")
def api_selftest():
    import re as _re
    checks = []

    def add(group, name, ok, detail="", level="fail"):
        checks.append({"group": group, "name": name, "ok": bool(ok),
                       "detail": str(detail or ""), "level": level})

    c = app.test_client()

    def get_json(path):
        try:
            r = c.get(path)
            try:
                d = json.loads(r.data.decode("utf-8", "replace"))
            except Exception:
                d = None
            return r.status_code, d
        except Exception as e:
            return 0, {"error": str(e)}

    # 1) 服务与设置
    st, d = get_json("/api/health")
    add("服务", "/api/health", st == 200 and isinstance(d, dict) and d.get("ok"),
        "GPU=%s · Paddle=%s" % (d.get("cuda"), d.get("paddle")) if isinstance(d, dict) else st)
    st, d = get_json("/api/settings")
    se = d if isinstance(d, dict) else {}
    add("服务", "PaddleOCR Access Token", bool(se.get("paddle_token")),
        "已填 %d 位" % len(se.get("paddle_token") or "") if se.get("paddle_token") else "为空 → 在线识别不可用")
    add("服务", "识别后端 / 翻译引擎", bool(se.get("ocr_backend")) and bool(se.get("translate_engine")),
        "%s · %s" % (se.get("ocr_backend"), se.get("translate_engine")))

    # 1b) 本地模型权重是否完整（空壳目录会让每次解析都直接失败）
    if not _scan_models:
        add("环境", "本地模型权重完整", False, "model_check.py 缺失，无法校验", level="warn")
    else:
        try:
            _mres = _scan_models(ROOT / "models" / "official_models")
        except Exception as _e:
            _mres = []
            add("环境", "本地模型权重完整", False, "扫描失败：%s" % _e, level="warn")
        else:
            _mbad = _broken_models(_mres)
            if not _mres:
                add("环境", "本地模型权重完整", False,
                    "还没有权重目录（首次解析时会自动下载，约 2 GB）", level="warn")
            elif _mbad:
                add("环境", "本地模型权重完整", False,
                    "残局：" + "；".join("%s（%s）" % (r["name"], r["reason"]) for r in _mbad)
                    + " → 关掉程序，跑 install_check.py --fix-models 再 --fetch-models")
            else:
                add("环境", "本地模型权重完整", True,
                    "%d 个模型齐全：%s" % (len(_mres),
                     "、".join("%s %.0f MB" % (r["name"], r["mb"]) for r in _mres)))

    # 1c) 安装路径能不能被 paddle 的 C++ 引擎读（中文目录是最容易踩的坑）
    if _path_guard is None:
        add("环境", "安装路径 / 模型缓存路径", False,
            "path_guard.py 缺失，无法校验；安装目录含中文时会报 Cannot open file",
            level="warn")
    else:
        try:
            _pd = _path_guard.describe(ROOT)
            _ok = bool(_path_guard.is_ascii_path(ROOT)) or bool(_path_guard.ascii_cache_home(ROOT))
        except Exception as _e:
            _pd, _ok = "检查失败：%s" % _e, False
        add("环境", "安装路径 / 模型缓存路径", _ok, _pd)

    # 1d) 本地识别可用性（CUDA 版飞桨 + 显存 >= 8 GB，两条缺一就只能走在线）
    try:
        _cap = local_capability()
        if _cap["ok"]:
            add("环境", "本地识别（显卡）", True,
                "显卡 %.1f GB，够用（设备 %s）" % (_cap["vram_gb"], str(se.get("device") or "gpu:0")))
        else:
            add("环境", "本地识别（显卡）", True if (se.get("ocr_backend") == "online") else False,
                "本机不提供本地识别，只用在线：%s" % (_cap["reason"] or _cap["code"]),
                level="info" if se.get("ocr_backend") == "online" else "warn")
    except Exception as _e:
        add("环境", "本地识别（显卡）", False, "检查失败：%s" % _e, level="warn")

    # 2) 接口（只打轻量的只读接口）
    for path, label in [
        ("/api/stats", "统计"), ("/api/files", "文件列表"), ("/api/folders", "文件夹"),
        ("/api/jobs", "任务队列"), ("/api/glossary", "术语库"), ("/api/terms", "人名库"),
        ("/api/terms/words", "术语词表"), ("/api/translate/status", "翻译状态"),
        ("/api/online/status", "在线识别状态"),
    ]:
        st, d = get_json(path)
        add("接口", path, st == 200 and isinstance(d, (dict, list)), "HTTP %s" % st)

    # 2b) 本轮新增：文件夹级检索 / 后台任务（只做参数校验与 404 判定，不碰真实数据）
    st, d = get_json("/api/kw/folder_search?folder=__selftest_none__&kw=x")
    add("接口", "/api/kw/folder_search（参数校验）", st == 400,
        "空文件夹应返回 400，实际 HTTP %s" % st)
    st, d = get_json("/api/job/__selftest_none__")
    add("接口", "/api/job/<id>（不存在）", st == 404, "应返回 404，实际 HTTP %s" % st)

    # 3) 数据：文件 / 结果 / 星标 / 噪声 / 撤回
    st, files = get_json("/api/files")
    flist = files if isinstance(files, list) else ((files or {}).get("files") or [])
    add("数据", "文件清单可读", st == 200 and isinstance(flist, list), "%d 个文件" % len(flist))
    for f in flist[:6]:                       # 最多查 6 本，够用且不拖慢
        fid, name = f.get("id"), (f.get("name") or "")[:26]
        try:
            data = load_result(fid)
            pages = len((data or {}).get("pages") or [])
            add("数据", "结果可读 · %s" % name, bool(pages), "%d 页" % pages)
        except Exception as e:
            add("数据", "结果可读 · %s" % name, False, e)
        st2, stx = get_json("/api/undo/" + fid)
        add("数据", "撤回栈 · %s" % name, st2 == 200, "可撤 %s 步" % ((stx or {}).get("undo")))
        st3, sr = get_json("/api/stars/" + fid + "/list")
        add("数据", "星标 · %s" % name, st3 == 200, "%d 条" % len(((sr or {}).get("items") or [])))
        st4, nz = get_json("/api/noise/" + fid)
        add("数据", "噪声 · %s" % name, st4 == 200, "%s 块" % ((nz or {}).get("marked")))
        st5, _ = get_json("/api/download/" + fid + "?fmt=md")
        add("导出", "Markdown 导出 · %s" % name, st5 == 200, "HTTP %s" % st5)
        st6, _ = get_json("/api/download/" + fid + "?fmt=json")
        add("导出", "JSON 导出 · %s" % name, st6 == 200, "HTTP %s" % st6)
        if len(checks) > 70:
            break

    # 4) 前端：按钮有没有接上处理函数
    try:
        html = (WEB / "static" / "index.html").read_text(encoding="utf-8")
        js = (WEB / "static" / "app.js").read_text(encoding="utf-8")
        ids = sorted(set(_re.findall(r'<button[^>]*\bid="([A-Za-z0-9_\-]+)"', html)))
        dead = []
        for i in ids:
            if ("'#" + i + "'") in js or ('"#' + i + '"') in js \
                    or ("getElementById('" + i + "')") in js or ("('" + i + "')") in js:
                continue
            dead.append(i)
        add("前端", "按钮 id 数量", True, "%d 个" % len(ids), "info")
        add("前端", "按钮都接上了处理函数", not dead,
            "没有引用：%s" % "、".join(dead) if dead else "全部有绑定")
        need = ["btnMenu", "btnUndo", "btnRedo", "btnMerge", "btnKwSearch", "btnReview",
                "btnTools", "btnGallery", "btnStarList", "btnDownload2", "btnEditLock",
                "btnSaveMd", "kwGo", "cfOk", "pmOk",
                "kwScope", "kwExport", "kwExportPlain", "kwForce", "progMask", "pgPct",
                "kwPager", "kwPgNo", "kwPgTotal", "kwPgFirst", "kwPgLast",
                "kwSelBar", "kwSelAll", "kwSelNone", "starSelBar",
                "kwSelTr", "starSelTr",
                "pgCancel"]
        lack = [x for x in need if ('id="%s"' % x) not in html]
        add("前端", "关键控件存在", not lack, "缺：%s" % "、".join(lack) if lack else "齐全")
        # 导出统一进度条：下载入口必须都走 dlProgress，历史遗留的裸 a.click 下载视为回退
        dl = js.count("dlProgress(")
        bare = _re.findall(r"document\.createElement\('a'\)[\s\S]{0,120}?\.click\(\)", js)
        add("前端", "导出都走进度条", dl >= 5, "dlProgress 调用 %d 处" % dl)
        add("前端", "没有绕过进度条的下载", len(bare) <= 1,
            "直接 <a> 下载 %d 处" % len(bare) if len(bare) > 1 else "仅 dlProgress 内部 1 处")
        ver = _re.search(r'app\.js\?v=(\w+)', html)
        add("前端", "静态资源版本", bool(ver), ver.group(1) if ver else "没找到 ?v=")
        add("前端", "导出可取消", ('/cancel' in js) and ('id="pgCancel"' in html)
            and ('/api/job/<jid>/cancel' in open(__file__, encoding="utf-8").read()),
            "进度条「取消导出」＋后端 /api/job/<jid>/cancel")
        _src = open(__file__, encoding="utf-8").read()
        # 译文不分「手动翻的 / 自动翻的」：同一块只有一份缓存，谁翻的都直接用；
        # 想重译只走 force。断言里不能写目标串本身，否则源码里一出现就自动为真。
        add("后端", "译文不分手动/自动",
            ('ValueError("auto' + '-only")' not in _src)
            and (("human" + "_only") not in _src)
            and ("def _tr_cache_read(" in _src),
            "有译文就直接读，不再按 auto 标记重翻；「重新翻译」走 force")
        add("前端", "清单勾选导出（只导勾中的）",
            ('id="kwSelBar"' in html) and ('id="starSelBar"' in html)
            and ("function kwPick(" in js) and ("function starwPick(" in js)
            and ("keys=" in js),
            "检索窗/星标窗每条可勾，勾了只导出勾中的，不勾仍是全部")
        add("后端", "翻译与检查彻底分家", ("def is_block_verified(" in _src)
            and (("auto_mark" + "_verified(") not in _src)
            and ('row["checked"] = bool(row["verified"])' in _src),
            "翻译过不再自动算「检查过」：翻译接口只读检查状态，点「检查」才写 verified")
        add("前端", "勾选后批量核实勾中的译文",
            ('id="starSelTv"' in html) and ("function starTvSel(" in js)
            and ('id="kwSelTv"' in html) and ("function kwTvSel(" in js),
            "星标窗/检索窗勾选后出现「核实勾选的译文（N）」：所勾的一键记成「已核实翻译」")
        add("前端", "两窗不放「检查」只放译文核实",
            ('data-act="chk"' not in js) and ('data-kw="seen"' not in js)
            and ('id="swfUnchk"' not in html) and ('id="kwfUnchk"' not in html)
            and ("function starwMarkTv(" in js) and ("function kwMarkTv(" in js),
            "星标窗/检索窗不出现「检查」按钮与「未检查」页签，只保留「未核实翻译 / ✓ 已核实翻译」")
        add("后端", "译文核实独立存储", ("def trv_path(" in _src) and ("def load_trv(" in _src)
            and ("def save_trv(" in _src) and (("api_trv_set") in _src)
            and ("trverified" in _src),
            "trverified.json 单独记「已核实翻译」，与 verified.json 互不影响")
        add("前端", "勾选后可批量翻译勾中的条目",
            ('id="kwSelTr"' in html) and ('id="starSelTr"' in html)
            and ("function kwTranslateSel(" in js) and ("function starTranslateSel(" in js)
            and ("kwSelTr').onclick" in js) and ("starSelTr').onclick" in js),
            "勾选后出现「翻译勾选的条目（N）」按钮：只翻勾中的、不重绘列表")
        add("后端", "术语改了重译命中段落（弹窗两步确认）",
            ("def api_glossary_sync(" in _src) and ("def _trsync_hits(" in _src)
            and ("def _trstale_hits(" in _src) and ("def _tr_tkey(" in _src)
            and ("function trSyncTerms(" in js) and ("function trSyncFlow(" in js)
            and ("function trSyncStale(" in js) and ("function runTermSync(" in js)
            and ('id="rvTermSync"' in html),
            "新增/修改/删除术语 → 先问是否重译，再选「仅当前文档 / 全部已解析文档」；人工点译、全文翻译、自动翻译都算；校对中心有「命中更新的」按钮")
        _dup = 0
        _dirs = list(RESULTS.glob("*/translate")) if RESULTS.is_dir() else []
        for _d in _dirs:
            _g = {}
            for _f in _d.iterdir():
                if _f.name.startswith("p") and _f.name.endswith("_v4.json"):
                    _k = _f.name[:-len("_v4.json")].rsplit("_", 1)[0]
                    _g[_k] = _g.get(_k, 0) + 1
            _dup += sum(1 for _v in _g.values() if _v > 1)
        add("后端", "同一块只留一份译文缓存",
            ("def _tr_prune(" in _src) and (_src.count("_tr_prune(") >= 3) and not _dup,
            "还有 %d 组重复译文缓存" % _dup if _dup
            else "写完新译顺手清掉旧指纹的缓存，%d 本书无重复" % len(_dirs))
        _hymt_ok = [k for k in HYMT_MODELS if hymt_ready(k)]
        add("后端", "本地 Hy-MT3 可切换",
            ("def _tr_hymt(" in _src) and ("def _hymt_ensure(" in _src)
            and ('id="setHymtModel"' in html) and ("/api/hymt/status" in js or "/api/hymt/status" in _src)
            and ("_terms_hint" in _src),
            "已装模型：%s；llama-server：%s"
            % ("、".join(HYMT_MODELS[k]["label"] for k in _hymt_ok) or "无",
               "在位" if HYMT_BIN.exists() else "缺"))
        add("前端", "可停止 / 重新启动飞桨",
            ("def _power_stop(" in _src) and ("def _power_start(" in _src)
            and ('id="btnPower"' in html) and ('id="powerMask"' in html)
            and ("/api/power/stop" in js) and ("/api/power/start" in js)
            and ("_power_guard" in _src),
            "顶栏「⏹ 停止飞桨」→ 退出队列/识别模型/本地翻译/局域网共享，整窗灰掉；停住期间其它接口返回 503")
    except Exception as e:
        add("前端", "静态文件可读", False, e)

    bad = [x for x in checks if not x["ok"]]
    summary = {"total": len(checks), "pass": len(checks) - len(bad),
               "fail": len(bad), "ok": not bad}

    _acc = (request.headers.get("Accept") or "").lower()
    if request.args.get("json") or ("application/json" in _acc and "text/html" not in _acc):
        return jsonify({"ok": not bad, "summary": summary, "checks": checks})

    rows = []
    for x in checks:
        pill = '<span class="pill ok">通过</span>' if x["ok"] else '<span class="pill bad">失败</span>'
        rows.append('<tr class="%s"><td class="g">%s</td><td class="s">%s</td><td>%s</td>'
                    '<td class="d mono">%s</td></tr>'
                    % ("" if x["ok"] else "bad", x["group"], pill, x["name"],
                       (x["detail"] or "").replace("&", "&amp;").replace("<", "&lt;")))
    body = ('<div class="sum"><span class="pill %s">%s</span>'
            '<span>共 <b>%d</b> 项</span><span>通过 <b>%d</b></span><span>失败 <b>%d</b></span></div>'
            '<table><thead><tr><th>分组</th><th>结果</th><th>检查项</th><th>说明</th></tr></thead>'
            '<tbody>%s</tbody></table>'
            % ("ok" if not bad else "bad", "全部通过" if not bad else "有问题",
               summary["total"], summary["pass"], summary["fail"], "".join(rows)))
    return Response(_SELFTEST_HTML.replace("__BODY__", body), mimetype="text/html")


@app.get("/api/net/check")
def api_net_check():
    """按当前代理设置探一下外网翻译接口通不通（不带 Key，只用连通性判断，不耗额度）。"""
    import time as _t
    import requests
    proxy_url = _apply_proxy()
    targets = (
        ("google", "Google 云翻译", "https://translation.googleapis.com/language/translate/v2"),
        ("deepl", "DeepL", "https://api-free.deepl.com/v2/translate"),
        ("baidu", "百度翻译", "https://fanyi-api.baidu.com/api/trans/vip/translate"),
    )
    out = []
    for key, name, u in targets:
        t0 = _t.time()
        try:
            r = requests.get(u, timeout=(3, 5))
            # 403/401 = 网络是通的，只是密钥或 API 未启用；其余状态码都算网络通
            st = "auth" if r.status_code in (401, 403) else "ok"
            out.append({"key": key, "name": name, "ok": True, "state": st,
                        "detail": "HTTP " + str(r.status_code),
                        "ms": int((_t.time() - t0) * 1000)})
        except Exception as exc:
            out.append({"key": key, "name": name, "ok": False, "state": "down",
                        "detail": str(exc)[:160], "ms": int((_t.time() - t0) * 1000)})
    return jsonify({"proxy": proxy_url, "system": _sys_proxy_url(), "targets": out})


@app.get("/api/settings")
def api_get_settings():
    s = load_settings()
    s["online_model"] = online_model_of(s)
    if s.get("pipeline_version") not in ("v1.8",):
        s["pipeline_version"] = "v1.8"
    # 前端只读：按当前设备算出来的实际每批页数（chunk_pages 为 0 时就是自动值）
    try:
        s["chunk_pages_eff"] = _chunk_pages(s)
        s["gpu_total_gb"] = _gpu_total_gb()
    except Exception:
        pass
    # 本地识别能不能用（只读）：不能用时前端把「本地」选项整个藏掉，只留在线
    try:
        cap = local_capability()
        s["local_ok"] = cap["ok"]
        s["local_code"] = cap.get("code", "")
        s["local_reason"] = cap.get("reason", "")
    except Exception:
        pass
    return jsonify(s)


@app.post("/api/settings")
def api_set_settings():
    # 以"已保存配置"打底再合并，避免只提交部分键时把其它键重置为默认值
    s = dict(DEFAULT_SETTINGS)
    s.update(load_settings() or {})
    s.update(request.get_json(force=True) or {})
    # 这几个是 GET 时算出来给前端看的只读字段，别让它们被写回 settings.json
    for k in ("chunk_pages_eff", "gpu_total_gb", "local_ok", "local_code", "local_reason"):
        s.pop(k, None)
    # 本地识别要显存 >= 8 GB 且飞桨是 CUDA 版；不满足就直接拒绝，别让前端把用户
    # 选进一个注定 OOM 的状态（设置页里本来也不给这个选项，这里是兜底）
    if (s.get("ocr_backend") or "local") != "online":
        cap = local_capability()
        if not cap["ok"]:
            return jsonify({"ok": False, "error": cap["reason"],
                            "local_ok": False, "local_reason": cap["reason"]}), 400
    for k in ("pipeline_version", "device"):
        s[k] = str(s[k])
    # 本地识别只剩 GPU：老配置里的 cpu 一律改回去
    if str(s.get("device") or "").strip().lower().startswith("cpu") or not str(s.get("device") or "").strip():
        s["device"] = "gpu:0"
    s["online_model"] = online_model_of(s)
    if s.get("pipeline_version") not in ("v1.8",):
        s["pipeline_version"] = "v1.8"
    # 界面语言只接受三个值，别的写法一律回到默认英语
    s["ui_lang"] = s.get("ui_lang") if s.get("ui_lang") in ("en", "zh", "zh-TW") else "en"
    if s.get("translate_engine") not in ("off", "hymt", "baidu", "deepl", "google", "openai"):
        return jsonify({"error": "未知的翻译引擎：%s" % str(s.get("translate_engine"))}), 400
    for k in ("use_layout_deform", "use_doc_unwarping", "use_doc_orientation_classify",
              "use_chart_recognition", "use_seal_recognition", "use_ocr_for_image_block",
              "merge_layout_blocks", "format_block_content", "allow_lan", "collapse_repeats",
              "online_unwarp", "online_orient"):
        s[k] = bool(s[k])
    try:
        s["lan_port"] = int(s.get("lan_port") or 7861)
    except Exception:
        return jsonify({"error": "局域网端口必须是数字（1024–65535）"}), 400
    try:
        _mp = int(request.host.rsplit(":", 1)[-1])
    except Exception:
        _mp = 7860
    if not (1024 <= s["lan_port"] <= 65535) or s["lan_port"] == _mp:
        return jsonify({"error": "局域网端口需在 1024–65535 之间，且不能与主界面端口（%d）相同" % _mp}), 400
    try:
        mp = int(s.get("max_pixels") or 0)
    except Exception:
        mp = 0
    s["max_pixels"] = mp if mp >= 28 * 28 * 130 else 28 * 28 * 3600
    try:
        cp = int(s.get("chunk_pages") or 0)
    except Exception:
        cp = 0
    # 0 = 按设备自动；老版本的「4 页」是旧默认，一次性迁到自动，用户手选过的其它数值保持不动
    if not s.get("chunk_auto_v2"):
        s["chunk_auto_v2"] = True
        if cp == 4:
            cp = 0
    s["chunk_pages"] = cp if 0 <= cp <= CHUNK_PAGES_MAX else 0
    save_settings(s)
    # 换了别的引擎就把本地模型从显存放掉，别白占 2 GB（要跑本地识别时尤其要紧）
    try:
        if str(s.get("translate_engine") or "").lower() != "hymt":
            _hymt_kill()
    except Exception:
        pass
    proxy_now = _apply_proxy(s)
    lan = {"enabled": False, "urls": []}
    if s["allow_lan"]:
        try:
            start_lan(s["lan_port"])
            lan = {"enabled": True, "urls": lan_urls(s["lan_port"])}
        except Exception as exc:
            lan = {"enabled": False, "error": str(exc)}
    else:
        stop_lan()
    try:
        _tr_verify_all(force=True)      # 改了密钥就重新验一遍，浮窗下拉据此增删
    except Exception:
        pass
    return jsonify({"ok": True, "settings": s, "lan": lan, "proxy": proxy_now})


@app.get("/api/files")
def api_files():
    """Newest first, with lightweight per-file result stats for the UI."""
    out = []
    for it in reversed(load_index()):
        rec = dict(it)
        rp = result_path(it["id"])
        rec["parsed"] = rp.exists()
        rec["result_size"] = dir_size(resdir(it["id"])) if rp.exists() else 0
        pages = it.get("pages") or 0
        if not pages and rp.exists():
            try:
                pages = len(list((resdir(it["id"])).glob("page_*.md")))
            except Exception:
                pages = 0
        rec["pages"] = pages
        job = get_job(it["id"])
        rec["job_status"] = job.get("status", "idle")
        rec["percent"] = job.get("percent", 0)
        rec["parsing"] = job.get("status") == "running"
        rec["queued"] = job.get("status") == "queued"
        out.append(rec)
    return jsonify(out)


# ---------------- 文件夹与归档（「最近上传」的归类） ----------------
FOLDERS_FILE = UPLOADS / "folders.json"


def load_folders():
    try:
        if FOLDERS_FILE.exists():
            data = json.loads(FOLDERS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, list):
                return data
    except Exception:
        pass
    return []


def save_folders(items):
    FOLDERS_FILE.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")


def folder_counts():
    out = {}
    for it in load_index():
        k = it.get("folder") or ""
        if k:
            out[k] = out.get(k, 0) + 1
    return out


@app.get("/api/folders")
def api_folders():
    """文件夹列表，带各自文件数（供左侧「最近上传」分组）。"""
    cnt = folder_counts()
    out = []
    for f in load_folders():
        rec = dict(f)
        rec["count"] = cnt.get(f.get("id"), 0)
        out.append(rec)
    return jsonify(out)


@app.post("/api/folders")
def api_folder_create():
    body = request.get_json(force=True, silent=True) or {}
    name = (body.get("name") or "").strip()
    if not name:
        return jsonify({"error": "文件夹名不能为空"}), 400
    items = load_folders()
    if any((x.get("name") or "").strip().lower() == name.lower() for x in items):
        return jsonify({"error": "已有同名文件夹"}), 400
    rec = {"id": uuid.uuid4().hex[:10], "name": name,
           "created": time.strftime("%Y-%m-%d %H:%M"), "archived": False}
    items.append(rec)
    save_folders(items)
    return jsonify(rec)


@app.post("/api/folders/<folder_id>")
def api_folder_update(folder_id):
    """改名 / 归档 / 取消归档。"""
    body = request.get_json(force=True, silent=True) or {}
    items = load_folders()
    rec = next((x for x in items if x.get("id") == folder_id), None)
    if rec is None:
        return jsonify({"error": "文件夹不存在"}), 404
    if "name" in body:
        name = (body.get("name") or "").strip()
        if not name:
            return jsonify({"error": "文件夹名不能为空"}), 400
        if any(x.get("id") != folder_id and (x.get("name") or "").strip().lower() == name.lower()
               for x in items):
            return jsonify({"error": "已有同名文件夹"}), 400
        rec["name"] = name
    if "archived" in body:
        rec["archived"] = bool(body.get("archived"))
    save_folders(items)
    return jsonify(rec)


@app.delete("/api/folders/<folder_id>")
def api_folder_delete(folder_id):
    """只删文件夹本身，里面的文件回到「未分类」，原件与解析结果都不动。"""
    items = [x for x in load_folders() if x.get("id") != folder_id]
    save_folders(items)
    idx = load_index()
    n = 0
    for it in idx:
        if it.get("folder") == folder_id:
            it["folder"] = ""
            n += 1
    if n:
        save_index(idx)
    return jsonify({"ok": True, "files": n})


@app.post("/api/files/<file_id>/meta")
def api_file_meta(file_id):
    """把文件归到文件夹 / 归档，只是元数据，不碰原件与解析结果。"""
    body = request.get_json(force=True, silent=True) or {}
    idx = load_index()
    rec = next((x for x in idx if x.get("id") == file_id), None)
    if rec is None:
        return jsonify({"error": "文件不存在"}), 404
    if "folder" in body:
        fid = str(body.get("folder") or "")
        if fid and not any(x.get("id") == fid for x in load_folders()):
            return jsonify({"error": "文件夹不存在"}), 400
        rec["folder"] = fid
    if "archived" in body:
        rec["archived"] = bool(body.get("archived"))
    save_index(idx)
    return jsonify({"ok": True, "folder": rec.get("folder", ""),
                    "archived": bool(rec.get("archived"))})


@app.post("/api/files/meta_batch")
def api_file_meta_batch():
    """批量归档 / 批量移入文件夹。"""
    body = request.get_json(force=True, silent=True) or {}
    ids = [str(x) for x in (body.get("ids") or [])]
    if not ids:
        return jsonify({"error": "缺少 ids"}), 400
    folder = body.get("folder", None)
    archived = body.get("archived", None)
    idx = load_index()
    n = 0
    for it in idx:
        if it.get("id") in ids:
            if folder is not None:
                it["folder"] = str(folder or "")
            if archived is not None:
                it["archived"] = bool(archived)
            n += 1
    save_index(idx)
    return jsonify({"ok": True, "count": n})


@app.get("/api/jobs")
def api_jobs():
    index = {x["id"]: x for x in load_index()}
    with STATE["cond"]:
        qpos = {fid: i + 1 for i, (fid, _) in enumerate(STATE["queue"])}
        items = []
        for fid, job in STATE["jobs"].items():
            it = index.get(fid)
            elapsed = job.get("elapsed", 0)
            if job.get("status") in ("running", "queued") and job.get("started"):
                elapsed = round(time.time() - job["started"], 1)
            items.append({
                "id": fid,
                "name": it["name"] if it else "（文件已删除）",
                "status": job.get("status", "idle"),
                "stage": job.get("stage", ""),
                "percent": job.get("percent", 0),
                "page": job.get("page", 0),
                "total": job.get("total", 0),
                "error": job.get("error", ""),
                "elapsed": elapsed,
                "started": job.get("started", 0),
                "position": qpos.get(fid, 0),
            })
    order = {"running": 0, "queued": 1, "error": 2, "cancelled": 3, "done": 4}
    items.sort(key=lambda x: (order.get(x["status"], 9), x["position"] or 99, -(x["started"] or 0)))
    return jsonify({"items": items})


@app.post("/api/jobs/<file_id>/cancel")
def api_job_cancel(file_id):
    return jsonify(cancel_job(file_id))


@app.post("/api/jobs/<file_id>/retry")
def api_job_retry(file_id):
    res, code = start_parse(file_id, True)
    return jsonify(res), code


@app.delete("/api/jobs/<file_id>")
def api_job_forget(file_id):
    with STATE["cond"]:
        STATE["jobs"].pop(file_id, None)
    return jsonify({"ok": True})


@app.post("/api/upload")
def api_upload():
    files = request.files.getlist("files")
    if not files:
        return jsonify({"error": "没有收到文件"}), 400
    items = load_index()
    added = []
    for f in files:
        name = f.filename or "unnamed"
        name = Path(name.replace("\\", "/")).name or "unnamed"   # 只留文件名本身：挡掉 ../..\ 这类目录穿越
        ext = Path(name).suffix.lower()
        if ext not in ALLOWED_EXTS:
            continue
        fid = uuid.uuid4().hex[:12]
        safe = "%s_%s" % (fid, name)
        dest = UPLOADS / safe
        f.save(str(dest))
        rec = {"id": fid, "name": name, "path": str(dest), "size": dest.stat().st_size,
               "time": time.strftime("%Y-%m-%d %H:%M"), "ext": ext, "parsed": False}
        items.append(rec)
        added.append(rec)
    save_index(items)
    for rec in added:
        start_parse(rec["id"], False)
    return jsonify({"added": added})


@app.post("/api/parse")
def api_parse():
    body = request.get_json(force=True, silent=True) or {}
    res, code = start_parse(body.get("id", ""), bool(body.get("force")))
    return jsonify(res), code


@app.post("/api/parse_batch")
def api_parse_batch():
    body = request.get_json(force=True, silent=True) or {}
    ids = body.get("ids") or []
    force = bool(body.get("force"))
    started, skipped = 0, 0
    for fid in ids:
        res, _ = start_parse(str(fid), force)
        if res.get("status") in ("queued", "running"):
            started += 1
        else:
            skipped += 1
    return jsonify({"ok": True, "started": started, "skipped": skipped})


@app.get("/api/status/<file_id>")
def api_status(file_id):
    return jsonify(get_job(file_id) or {"status": "idle", "stage": "", "percent": 0})


@app.get("/api/result/<file_id>")
def api_result(file_id):
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    data["verified"] = load_verified(file_id)
    data["trverified"] = load_trv(file_id)
    return jsonify(data)


_MD_BOOK_CACHE = {}
_MD_CLEAN_V = 2      # 清洗规则改了就 +1，缓存跟着失效

# Markdown 页要「看着像一份干净文档」：页眉、页脚、页码、书帖签名（I4 / C 2 这种）、
# 纯标点行、极小装饰图，统统拿掉。靠区块 label（number / header / footer / aside_text）
# 和 noise.json 里人工标的噪声来认，不用正则瞎猜正文。
_MD_NOISE_LABELS = {"number", "header", "footer", "aside_text", "reference"}
_MD_PUNCT_ONLY = re.compile(r"^[\s\-—–―·•.。…*_~=+|/\\\[\]()（）<>《》\"'“”‘’:：;；,，!！?？]+$")
_MD_ROMAN = re.compile(r"^[ivxlcdmIVXLCDM]{1,6}\.?$")
_MD_IMG_W = re.compile(r'width="(\d{1,3})%"')


def _md_norm(s):
    """比行用的归一：去 markdown 记号、压空白、转小写。"""
    s = re.sub(r"[*_`#>|]+", " ", str(s or ""))
    s = re.sub(r"\s+", " ", s).strip().lower()
    return s


def _md_clean(pg, noise=None, page_no=0, stat=None):
    """把一页 Markdown 里属于「页面家具」的行剔掉，其余原样保留（表格、图片都在）。"""
    md = pg.get("markdown") or ""
    if not md.strip():
        return ""
    furn = set()
    for b in pg.get("blocks") or []:
        txt = _md_norm(b.get("content"))
        if not txt:
            continue
        if str(b.get("label") or "") in _MD_NOISE_LABELS:
            furn.add(txt)
        if noise and noise.get("%d:%s" % (page_no, b.get("id"))):
            furn.add(txt)        # 人工在结果区标的噪声
    out = []
    lastn = ""
    for ln in md.split("\n"):
        s = ln.strip()
        if not s:
            out.append("")
            continue
        n = _md_norm(s)
        drop = False
        if not n or n in furn or n == lastn:
            drop = True          # n == lastn：同一行连着出两遍（识别重影），留一行就够
        elif _MD_PUNCT_ONLY.match(s):
            drop = True
        elif re.fullmatch(r"\d{1,4}", s) or _MD_ROMAN.match(s):
            drop = True
        else:
            m = _MD_IMG_W.search(s)
            if m and "<img" in s and int(m.group(1)) < 8:
                drop = True     # 出版方小标记 / 装饰图，正文插图画幅都比这个大得多
        if drop:
            if stat is not None:
                stat["removed"] = stat.get("removed", 0) + 1
            continue
        lastn = n
        out.append(s)
    txt = re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()
    return txt


@app.get("/api/markdown/<file_id>")
def api_markdown_book(file_id):
    """整本书的 Markdown，按页切开、每页已渲染成 HTML —— 结果区「Markdown」页用它：
    一本连着排下来可以直接滚，滚到哪一页左边原图就跟到哪一页。

    默认给「干净文档」：页眉页脚页码这类噪声先剔掉再渲染；?raw=1 拿原样（含噪声）。"""
    p = result_path(file_id)
    if not p.exists():
        return jsonify({"error": "尚无解析结果"}), 404
    raw = str(request.args.get("raw") or "").lower() in ("1", "true", "yes", "on")
    try:
        st = p.stat()
        key = "%s:%d:%d:%s%d" % (file_id, int(st.st_mtime), st.st_size, "r" if raw else "c", _MD_CLEAN_V)
    except Exception:
        key = ""
    if key and key in _MD_BOOK_CACHE:
        return jsonify(_MD_BOOK_CACHE[key])
    data = load_result(file_id) or {}
    noise = {} if raw else load_noise(file_id)
    stat = {"removed": 0}
    pages = []
    for i, pg in enumerate(data.get("pages") or [], 1):
        md = pg.get("markdown") or ""
        if not raw:
            md = _md_clean(pg, noise, i, stat)
        html = render_html(md, file_id) if md.strip() else ""
        pages.append({"page": i, "html": html})
    out = {"id": file_id, "pages": pages, "count": len(pages), "raw": raw,
           "removed": stat["removed"]}
    if key:
        if len(_MD_BOOK_CACHE) > 6:
            _MD_BOOK_CACHE.clear()
        _MD_BOOK_CACHE[key] = out
    return jsonify(out)


@app.get("/api/review/<file_id>")
def api_review(file_id):
    """校对中心：全书待确认 / 已确认 清单，支持搜索与分页。"""
    if not result_path(file_id).exists():
        return jsonify({"error": "尚无解析结果"}), 404
    flt = (request.args.get("filter") or "pending").strip()
    q = (request.args.get("q") or "").strip().lower()
    page = request.args.get("page", "")
    try:
        offset = max(0, int(request.args.get("offset") or 0))
        limit = min(200, max(1, int(request.args.get("limit") or 40)))
    except Exception:
        offset, limit = 0, 40
    all_items = review_items(file_id, request.args.get("conf"))
    noise = load_noise(file_id)
    nkey = lambda x: "%d:%s" % (x["page"], x["bid"])
    is_noise = {nkey(x): bool(noise.get(nkey(x))) for x in all_items}
    pend = [x for x in all_items if not x["verified"] and not is_noise[nkey(x)]]
    done = [x for x in all_items if x["verified"]]
    pool = pend if flt == "pending" else (done if flt == "verified" else all_items)
    if page != "":
        try:
            pn = int(page)
            pool = [x for x in pool if x["page"] == pn]
        except Exception:
            pass
    fp = request.args.get("from_page", "")
    if fp != "":
        # 从第 N 页往后看（供校对中心「本页处理完了自动接上后面」用）
        try:
            fpv = int(fp)
            pool = [x for x in pool if x["page"] >= fpv]
        except Exception:
            pass
    if q:
        pool = [x for x in pool if q in (x["text"] or "").lower()]
    total_pages = len(load_result(file_id).get("pages", []))
    stars = load_stars(file_id)
    rows = [{**x, "noise": is_noise[nkey(x)],
             "starred": bool((stars.get(nkey(x)) or {})) and not (stars.get(nkey(x)) or {}).get("deleted")}
            for x in pool[offset:offset + limit]]
    return jsonify({
        "items": rows, "total": len(pool), "offset": offset,
        "stats": {"low": len(all_items), "pending": len(pend), "verified": len(done),
                  "noise": sum(1 for x in all_items if is_noise[nkey(x)]),
                  "pages": total_pages},
    })


@app.post("/api/blocks/merge")
def api_blocks_merge():
    """把同一页的多个区块合并成一个（人名被拆成多块时用）。

    body: {id, page, bids:[...], text?: 自定义合并文本}
    默认按 bbox 从上到下、从左到右拼接（古籍竖排人名适用）。
    """
    body = request.get_json(force=True, silent=True) or {}
    fid = body.get("id", "")
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    ids = {str(x) for x in (body.get("bids") or [])}
    if len(ids) < 2:
        return jsonify({"error": "至少选择两个区块"}), 400
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if page < 0 or page >= len(data.get("pages", [])):
        return jsonify({"error": "页码超出范围"}), 400
    pg = data["pages"][page]
    snap_before = res_snap(data, [page])
    sel = [b for b in pg.get("blocks") or [] if str(b.get("id")) in ids]
    if len(sel) < 2:
        return jsonify({"error": "没找到这些区块（可能已被重新解析）"}), 400
    _badimg = [b for b in sel if (b.get("label") or "text") in IMG_BLOCK_LABELS]
    if _badimg:
        return jsonify({"error": "图片块不能和文字合并（合完图会丢）：只勾文字块再合并"}), 400
    keep = merge_blocks_in_page(fid, data, page, sel, body.get("text"))
    write_result(fid, data)
    REVIEW_CACHE.pop(fid, None)
    undo_push(fid, "merge", "合并 %d 块 · 第 %d 页" % (len(sel), page + 1),
              before={"res": snap_before}, after={"res": res_snap(data, [page])})
    return jsonify({"ok": True, "merged": len(sel), "text": keep["content"],
                    "bbox": keep["bbox"], "block_id": keep.get("id")})


MERGE_LABELS = {"text", "content", "text_block", "vertical_text", "vertical_text_with_wrap",
                "abstract", "aside_text", "footnote", "reference"}


def _blk_geom(b):
    """块的几何摘要：方向、字号估计、行列范围。

    字号没法直接读，用「一格字符占的面积」估：sqrt(宽×高 / 有效字数)，
    这样单行和多行段落算出来的值接近，跨块比较才靠谱。
    """
    x1, y1, x2, y2 = [float(v) for v in (b.get("bbox") or [0, 0, 0, 0])]
    w, h = max(1.0, x2 - x1), max(1.0, y2 - y1)
    txt = (b.get("content") or "")
    nch = max(1, len([c for c in txt if not c.isspace()]))
    cell = (w * h / nch) ** 0.5
    vertical = h >= w * 1.15                      # 竖排：一行是一列，高远大于宽
    return {"v": vertical, "ch": max(1.0, cell), "x1": x1, "y1": y1, "x2": x2, "y2": y2,
            "w": w, "h": h}


def plan_merges(pg, gap_ratio=1.2, size_tol=0.25, keep_par=False):
    """算「哪些块其实属于同一块」：同栏、紧邻、字号一致；标题、图片、表格、公式、页眉页脚、页码一律断开。

    keep_par=True 时把「缩进行/缩进列」也当作新段落断开（默认不按段落切，整栏文字并成一块）。
    返回 (分组列表, 统计)。
    """
    def _ord(b):
        o = b.get("order")
        return (0, float(o), 0.0) if isinstance(o, (int, float)) else (
            1, float((b.get("bbox") or [0, 0, 0, 0])[1]), float((b.get("bbox") or [0, 0, 0, 0])[0]))
    blocks = [b for b in (pg.get("blocks") or []) if (b.get("content") or "").strip()]
    blocks.sort(key=_ord)
    groups, cur, last = [], [], None
    for b in blocks:
        if (b.get("label") or "text") not in MERGE_LABELS:
            if cur:
                groups.append(cur)
            cur, last = [], None                  # 标题/图片/表格把前后断开
            continue
        g = _blk_geom(b)
        g["lb"] = (b.get("label") or "text")
        if last is None or not _can_merge(last, g, gap_ratio, size_tol, keep_par):
            if cur:
                groups.append(cur)
            cur, last = [b], g
        else:
            cur.append(b)
            last = g
    if cur:
        groups.append(cur)
    groups = [gr for gr in groups if len(gr) > 1]
    stats = {"before": len(blocks), "groups": len(groups),
             "merged": sum(len(gr) - 1 for gr in groups)}
    stats["after"] = stats["before"] - stats["merged"]
    return groups, stats


TEXTY = {"text", "content", "text_block", "vertical_text", "vertical_text_with_wrap"}


def _can_merge(a, b, gap_ratio, size_tol, keep_par=False):
    """a、b 是否属于同一块（a 在上/在前）。"""
    if a["v"] != b["v"]:
        return False
    if a.get("lb") != b.get("lb") and not (a.get("lb") in TEXTY and b.get("lb") in TEXTY):
        return False                           # 正文/脚注/摘要这类不同性质的不混
    if abs(a["ch"] - b["ch"]) > size_tol * max(a["ch"], b["ch"]):
        return False                           # 字号不一致 → 多半是另一种版式，分开
    ch = max(a["ch"], b["ch"])
    if a["v"]:
        overlap = min(a["y2"], b["y2"]) - max(a["y1"], b["y1"])
        if overlap < 0.5 * min(a["h"], b["h"]):
            return False                       # 不在同一栏
        gap = a["x1"] - b["x2"]                # 竖排：下一列在左边
        if gap < -0.2 * ch:
            return False
        if gap > gap_ratio * ch:
            return False
        if keep_par and a["y1"] - b["y1"] > 0.7 * ch:
            return False                       # 下一列起点往下缩 → 新起一段
        return True
    overlap = min(a["x2"], b["x2"]) - max(a["x1"], b["x1"])
    if overlap < 0.5 * min(a["w"], b["w"]):
        return False                           # 不在同一栏（换栏了）
    gap = b["y1"] - a["y2"]
    if gap < -0.2 * ch or gap > gap_ratio * ch:
        return False
    if keep_par and b["x1"] - a["x1"] > 0.7 * ch:
        return False                           # 下一行缩进 → 新起一段
    return True


def merge_blocks_in_page(fid, data, page, sel, text=None):
    """把同一页的若干块合并成一个，返回主块（sel 至少 2 个；不写盘）。"""
    pg = data["pages"][page]

    def _ord(b):
        o = b.get("order")
        return (0, float(o), 0.0) if isinstance(o, (int, float)) else (
            1, float((b.get("bbox") or [0, 0, 0, 0])[1]), float((b.get("bbox") or [0, 0, 0, 0])[0]))
    sel.sort(key=_ord)
    texts = [(b.get("content") or "").strip() for b in sel]
    merged_text = (text or "").strip() or "\n".join(t for t in texts if t)
    keep = sel[0]
    snap = copy.deepcopy(pg.get("blocks") or [])   # 改 content 之前的快照，用于定位 markdown
    keep["merged_from"] = [b.get("id") for b in sel]
    keep["merged_orig"] = [{                        # 供「拆回」完整还原（须在改 content 前快照）
        # 整块快照：html 也要留着——图片块的图就在 html 里，只存 content 拆回后图会丢
        k: copy.deepcopy(v) for k, v in b.items()
        if k not in ("merged_from", "merged_orig", "merged_boxes", "merged_verified")
    } for b in sel]
    # 原始 layout 框也存一份：合并后原图上那几个框必须收成一个，
    # 否则框坐标和合并块的 bbox 对不上，原图↔结果的互高亮就断了
    _sel_keys = {bbox_key(b.get("bbox")) for b in sel}
    _box_by_key = {bbox_key(bx.get("coordinate")): bx for bx in (pg.get("boxes") or [])}
    keep["merged_boxes"] = [copy.deepcopy(_box_by_key.get(bbox_key(b.get("bbox"))))
                            for b in sel if _box_by_key.get(bbox_key(b.get("bbox")))]
    xs = [float(v) for b in sel for v in (b.get("bbox") or [0, 0, 0, 0])]
    keep["bbox"] = [min(xs[0::4]), min(xs[1::4]), max(xs[2::4]), max(xs[3::4])]
    keep["content"] = merged_text
    keep["html"] = render_html(md_hardbreak(merged_text), fid)
    # 记下每块在页里的原位置：拆回时按原位插回去，免得顺序错乱
    _pos = {str(b.get("id")): i for i, b in enumerate(pg["blocks"])}
    for o in keep["merged_orig"]:
        o["_pos"] = _pos.get(str(o.get("id")))
    drop = {str(b.get("id")) for b in sel[1:]}
    pg["blocks"] = [b for b in pg["blocks"] if str(b.get("id")) not in drop]
    # 框同步：被并的框收成一个并集框（置信取最高），保持「一块一框」
    _mboxes = [bx for bx in (pg.get("boxes") or [])
               if bbox_key(bx.get("coordinate")) in _sel_keys]
    if _mboxes:
        pg["boxes"] = [bx for bx in (pg.get("boxes") or [])
                       if bbox_key(bx.get("coordinate")) not in _sel_keys]
        pg["boxes"].append({
            "label": keep.get("label") or _mboxes[0].get("label") or "text",
            "coordinate": [float(v) for v in keep["bbox"]],
            "score": round(max(float(bx.get("score") or 0) for bx in _mboxes), 4),
            "order": keep.get("order"),
        })
    # 已确认记录跟着块走：旧 key 收成合并块的新 key
    _ver = load_verified(fid)
    _vkeys = set(_ver.get(str(page)) or [])
    if _vkeys & _sel_keys:
        keep["merged_verified"] = sorted(_vkeys & _sel_keys)
        _vkeys = (_vkeys - _sel_keys) | {bbox_key(keep["bbox"])}
        _ver[str(page)] = sorted(_vkeys)
        save_verified(fid, _ver)
    # 同步页 markdown：先按顺序删掉被并块，再把主块替换为合并文本
    md = pg.get("markdown") or ""
    for b in sel[1:]:
        md2 = replace_block_text_in_md(md, snap, b.get("id"), "")
        if md2 is not None:
            md = md2
    md2 = replace_block_text_in_md(md, snap, keep.get("id"), md_hardbreak(merged_text))
    if md2 is not None:
        md = md2
    pg["markdown"] = md
    pg["edited"] = True
    data["markdown"] = "\n\n".join(x.get("markdown", "") for x in data["pages"])
    return keep


@app.post("/api/page/automerge")
def api_page_automerge():
    """合段：把明显属于同一段的相邻块并成一块，标题/图片/表格处自动断开。

    body: {id, page, all?, preview?, gap?: 1.2, tol?: 0.25, keep_par?}
    all=true 时整本所有页一起合（每页各算各的分组，互不影响）。
    preview=true 只算不写，返回将合并的分组与前后块数。
    """
    body = request.get_json(force=True, silent=True) or {}
    fid = body.get("id", "")
    do_all = bool(body.get("all"))
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    pages = data.get("pages", [])
    if do_all:
        todo = list(range(len(pages)))
    else:
        try:
            page = int(body.get("page"))
        except Exception:
            return jsonify({"error": "缺少 page"}), 400
        if page < 0 or page >= len(pages):
            return jsonify({"error": "页码超出范围"}), 400
        todo = [page]
    try:
        gap = min(1.5, max(0.0, float(body.get("gap", 1.2))))
        tol = min(0.8, max(0.05, float(body.get("tol", 0.25))))
    except (TypeError, ValueError):
        gap, tol = 1.2, 0.25
    keep_par = bool(body.get("keep_par"))
    plans, totals = [], {"before": 0, "after": 0, "merged": 0, "groups": 0, "pages": 0}
    for pi in todo:
        pg = pages[pi]
        groups, stats = plan_merges(pg, gap, tol, keep_par)
        plans.append((pi, groups, stats))
        for k in ("before", "after", "merged", "groups"):
            totals[k] += stats[k]
        if groups:
            totals["pages"] += 1
    previews = [{
        "ids": [b.get("id") for b in gr],
        "text": "\n".join((b.get("content") or "").strip() for b in gr)[:120],
    } for _pi, groups, _st in plans for gr in groups]
    extra = {"pages": totals["pages"]} if do_all else {}
    if body.get("preview"):
        return jsonify({"ok": True, "preview": True, "all": do_all,
                        "before": totals["before"], "after": totals["after"],
                        "merged": totals["merged"], "groups": previews[:80], **extra})
    if not totals["merged"]:
        return jsonify({"ok": True, "changed": 0, "before": totals["before"],
                        "after": totals["after"], "merged": 0, "groups": [], **extra})
    snap_before = res_snap(data, todo)
    for pi, groups, _stats in plans:
        if not groups:
            continue
        pg = pages[pi]
        for gr in groups:
            ids = {str(b.get("id")) for b in gr}
            cur = [b for b in (pg.get("blocks") or []) if str(b.get("id")) in ids]
            if len(cur) < 2:
                continue
            merge_blocks_in_page(fid, data, pi, cur)
    write_result(fid, data)
    REVIEW_CACHE.pop(fid, None)
    if do_all:
        desc = "全书合段（%d 页有变化，%d 块 → %d 块）" % (
            totals["pages"], totals["before"], totals["after"])
    else:
        desc = "合段 · 第 %d 页（%d 块 → %d 块）" % (todo[0] + 1, totals["before"], totals["after"])
    undo_push(fid, "automerge", desc,
              before={"res": snap_before}, after={"res": res_snap(data, todo)})
    return jsonify({"ok": True, "changed": totals["merged"], "all": do_all,
                    "before": totals["before"], "after": totals["after"],
                    "merged": totals["merged"], "groups": previews[:80], **extra})


@app.post("/api/blocks/unmerge")
def api_blocks_unmerge():
    """撤销一次合并，还原成原始的那几块。body:{id,page,bid}"""
    body = request.get_json(force=True, silent=True) or {}
    fid = body.get("id", "")
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    bid = "" if body.get("bid") is None else str(body.get("bid"))
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if not bid:
        return jsonify({"error": "缺少 bid"}), 400
    if page < 0 or page >= len(data.get("pages") or []):
        return jsonify({"error": "页码超出范围"}), 400
    pg = data["pages"][page]
    snap_before = res_snap(data, [page])
    src = next((b for b in pg.get("blocks") or [] if str(b.get("id")) == bid), None)
    if src is None:
        return jsonify({"error": "没找到该区块"}), 400
    orig = src.get("merged_orig") or []
    if len(orig) < 2:
        return jsonify({"error": "该区块不是合并出来的"}), 400
    snap = copy.deepcopy(pg["blocks"])
    restored = []
    _poses = []
    for o in orig:
        nb = copy.deepcopy(o)
        _pos = nb.pop("_pos", None)
        for k in ("merged_from", "merged_orig", "merged_boxes", "merged_verified"):
            nb.pop(k, None)
        nb["content_orig"] = o.get("content")
        if not (nb.get("html") or ""):
            # 老快照里没存 html（图片块就是这种情况）：能补就补，补不到才退回按文本渲染
            nb["html"] = _img_block_html(fid, page, nb) or render_html(
                md_hardbreak(o.get("content") or ""), fid)
        restored.append(nb)
        _poses.append(_pos)
    idx = pg["blocks"].index(src)
    pg["blocks"].pop(idx)
    if all(isinstance(p, int) for p in _poses):
        # 按原来的位置插回去（升序插入，前面的插入不影响后面原来的序号）
        for nb, p in sorted(zip(restored, _poses), key=lambda x: x[1]):
            pg["blocks"].insert(min(max(p, 0), len(pg["blocks"])), nb)
    else:
        pg["blocks"][idx:idx] = restored
    # 框还原：合并框拆回原始的那几个框
    _mboxes = [bx for bx in (src.get("merged_boxes") or []) if bx]
    if _mboxes:
        _mk = bbox_key(src.get("bbox"))
        _boxes = [bx for bx in (pg.get("boxes") or []) if bbox_key(bx.get("coordinate")) != _mk]
        _boxes.extend(copy.deepcopy(_mboxes))
        pg["boxes"] = _boxes
    # 已确认记录还原到原来那几块上
    _mv = src.get("merged_verified") or []
    if _mv:
        _ver = load_verified(fid)
        _cur = set(_ver.get(str(page)) or [])
        _cur.discard(bbox_key(src.get("bbox")))
        _cur |= {str(x) for x in _mv}
        if _cur:
            _ver[str(page)] = sorted(_cur)
        else:
            _ver.pop(str(page), None)
        save_verified(fid, _ver)
    joined = "\n\n".join((o.get("content") or "").strip() for o in orig)
    md2 = replace_block_text_in_md(pg.get("markdown") or "", snap, bid, joined)
    if md2 is not None:
        pg["markdown"] = md2
    pg["edited"] = True
    data["markdown"] = "\n\n".join(x.get("markdown", "") for x in data["pages"])
    write_result(fid, data)
    REVIEW_CACHE.pop(fid, None)
    undo_push(fid, "unmerge", "拆回 %d 块 · 第 %d 页" % (len(restored), page + 1),
              before={"res": snap_before}, after={"res": res_snap(data, [page])})
    return jsonify({"ok": True, "restored": len(restored)})


# ------------------------------------------------- 跨页续接（一段被页面切开）
XL_END_CLOSED = "。．.!?！？…:：;；\"'”’)）】」』》"
XL_CONT_HEAD = ("and|but|or|the|of|to|in|that|which|who|whom|with|for|as|so|then|"
                "his|her|their|this|these|those|it|its|was|were|is|are|had|has|have|"
                "we|they|he|she|you|not|no|by|on|at|from|when|while|if|after|before")


XL_SKIP_LABELS = {"number", "page_number", "header", "footer", "page_header", "page_footer",
                  "aside_text", "reference"}


def _xl_body(pg):
    """页里能当正文看的块（去掉页眉页脚页码这类，否则「下一页开头」老是抓到页码）。"""
    return [b for b in (pg.get("blocks") or [])
            if _xl_plain(b) and (b.get("label") or "text") not in XL_SKIP_LABELS]


def _xl_plain(b):
    t = re.sub(r"<[^>]+>", " ", b.get("content") or "")
    return re.sub(r"\s+", " ", t).strip()


def _xl_ends_open(t):
    """这段是不是没写完（末尾没有句末标点）。"""
    t = (t or "").rstrip()
    if not t:
        return False
    return t[-1] not in XL_END_CLOSED


def _xl_starts_cont(t):
    """这段是不是小写/连接词起头（说明接着上一句）。"""
    t = (t or "").lstrip()
    if not t:
        return False
    if t[:1].islower():
        return True
    return re.match(r"^(%s)\b" % XL_CONT_HEAD, t, re.I) is not None


def _xl_links_path(fid):
    return resdir(fid) / "crosslinks.json"


def load_cross_links(fid):
    p = _xl_links_path(fid)
    if not p.exists():
        return {}
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return d if isinstance(d, dict) else {}


def save_cross_links(fid, d):
    p = _xl_links_path(fid)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")


def _xl_key(page, bid):
    return "%d:%s" % (int(page), str(bid))


def cross_candidates(fid, data, page):
    """page 页顶端/底端各有没有「一段被切开」的嫌疑。只看、不改任何块。"""
    pages = data.get("pages") or []
    links = load_cross_links(fid)
    out = {"top": None, "bottom": None, "linked": len(links)}
    if page < 0 or page >= len(pages):
        return out
    pg = pages[page]
    H = float(pg.get("height") or 0) or 1000.0
    blk = _xl_body(pg)
    if not blk:
        return out
    first, last = blk[0], blk[-1]

    if page > 0:
        pv = pages[page - 1]
        pv_blk = _xl_body(pv)
        if pv_blk:
            pl = pv_blk[-1]
            H0 = float(pv.get("height") or 0) or 1000.0
            y2 = float((pl.get("bbox") or [0, 0, 0, 0])[3])
            y1 = float((first.get("bbox") or [0, 0, 0, 0])[1])
            lt, ft = _xl_plain(pl), _xl_plain(first)
            score, why = 0, []
            if y2 / H0 >= 0.86:
                score += 2
                why.append("上页那段贴着页底")
            if y1 / H <= 0.14:
                score += 2
                why.append("这段贴着页顶")
            if _xl_ends_open(lt):
                score += 2
                why.append("上页那段没有句号收尾")
            if _xl_starts_cont(ft):
                score += 2
                why.append("这段用小写／连接词起头")
            key = "from:" + _xl_key(page - 1, pl.get("id"))
            if score >= 4:
                rec = links.get(key)
                if not (rec and rec.get("rejected")):
                    out["top"] = {"from_page": page - 1, "from_bid": pl.get("id"),
                                  "to_page": page, "to_bid": first.get("id"),
                                  "score": score, "why": why,
                                  "tail": lt[-70:], "head": ft[:70],
                                  "linked": bool(rec)}

    if page < len(pages) - 1:
        nx = pages[page + 1]
        nx_blk = _xl_body(nx)
        if nx_blk:
            nf = nx_blk[0]
            H1 = float(nx.get("height") or 0) or 1000.0
            y2 = float((last.get("bbox") or [0, 0, 0, 0])[3])
            y1 = float((nf.get("bbox") or [0, 0, 0, 0])[1])
            lt, ft = _xl_plain(last), _xl_plain(nf)
            score, why = 0, []
            if y2 / H >= 0.86:
                score += 2
                why.append("这段贴着页底")
            if y1 / H1 <= 0.14:
                score += 2
                why.append("下一页开头贴着页顶")
            if _xl_ends_open(lt):
                score += 2
                why.append("这段没有句号收尾")
            if _xl_starts_cont(ft):
                score += 2
                why.append("下一页开头是小写／连接词")
            key = "from:" + _xl_key(page, last.get("id"))
            if score >= 4:
                rec = links.get(key)
                if not (rec and rec.get("rejected")):
                    out["bottom"] = {"from_page": page, "from_bid": last.get("id"),
                                     "to_page": page + 1, "to_bid": nf.get("id"),
                                     "score": score, "why": why,
                                     "tail": lt[-70:], "head": ft[:70],
                                     "linked": bool(rec)}
    return out


@app.get("/api/crosslinks/<file_id>/pending")
def api_crosslinks_pending(file_id):
    """全书还「没定接不接」的跨页续接点：只列出来，不改任何东西。
    conf = 证据可信度阈值（0–1，等于 score/8）：达到阈值的算「够强」，不必人看，可一键自动接上。
    每处给 page（该跳到哪一页）＋两端原文，前端按顺序跳过去逐处确认。"""
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    try:
        conf = float(request.args.get("conf") or 0.75)
    except Exception:
        conf = 0.75
    conf = min(1.0, max(0.0, conf))
    pages = data.get("pages") or []
    links = load_cross_links(file_id)
    items, autos = [], []
    for pi in range(1, len(pages)):
        c = cross_candidates(file_id, data, pi).get("top")
        if not c or c.get("linked"):
            continue                      # 已接上的不再催；已否决的 cross_candidates 本身就滤掉了
        row = {"page": pi,
               "from_page": c.get("from_page"), "from_bid": str(c.get("from_bid")),
               "to_page": c.get("to_page"), "to_bid": str(c.get("to_bid")),
               "score": c.get("score"), "why": c.get("why") or [],
               "conf": round((c.get("score") or 0) / 8.0, 3),
               "tail": c.get("tail") or "", "head": c.get("head") or ""}
        if row["conf"] >= conf:
            autos.append(row)
        else:
            items.append(row)
    # 证据弱的排前面：这些才真需要人看一眼
    items.sort(key=lambda x: (x.get("score") or 0, x.get("page") or 0))
    return jsonify({"items": items, "count": len(items), "pages": len(pages),
                    "conf": conf, "auto": len(autos), "total": len(items) + len(autos),
                    "weak": sum(1 for x in items if (x.get("score") or 0) <= 6),
                    "linked": sum(1 for v in links.values()
                                  if isinstance(v, dict) and not v.get("rejected"))})


@app.post("/api/crosslinks/<file_id>/auto")
def api_crosslinks_auto(file_id):
    """按可信度阈值把「证据够强」的跨页点一次性接上（整批可撤回）。
    body:{conf}；只处理还没接、也没被否决的。接上后翻译/导出会把两页当同一段处理。"""
    body = request.get_json(force=True, silent=True) or {}
    try:
        conf = float(body.get("conf") or 0.75)
    except Exception:
        conf = 0.75
    conf = min(1.0, max(0.0, conf))
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    pages = data.get("pages") or []
    links = load_cross_links(file_id)
    before = dict(links)
    added = 0
    for pi in range(1, len(pages)):
        c = cross_candidates(file_id, data, pi).get("top")
        if not c or c.get("linked"):
            continue
        if (c.get("score") or 0) / 8.0 < conf:
            continue
        key = "from:" + _xl_key(c.get("from_page"), c.get("from_bid"))
        links[key] = {"from_page": c.get("from_page"), "from_bid": str(c.get("from_bid")),
                      "to_page": c.get("to_page"), "to_bid": str(c.get("to_bid")),
                      "auto": True, "conf": round((c.get("score") or 0) / 8.0, 3),
                      "ts": time.strftime("%Y-%m-%d %H:%M:%S")}
        added += 1
    if added:
        save_cross_links(file_id, links)
        undo_push(file_id, "crosslink", "按阈值 %.2f 自动接上 %d 处跨页" % (conf, added),
                  before={"crosslinks": before}, after={"crosslinks": dict(links)})
    return jsonify({"ok": True, "added": added, "conf": conf, "total": len(links)})


@app.get("/api/crosslinks/<file_id>")
def api_crosslinks_get(file_id):
    try:
        page = int(request.args.get("page") or 0)
    except Exception:
        page = 0
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    return jsonify(cross_candidates(file_id, data, page))


@app.post("/api/crosslinks/<file_id>")
def api_crosslinks_post(file_id):
    """记下/取消一对「同一段」的跨页关系。body:{on, from_page, from_bid, to_page, to_bid}"""
    body = request.get_json(force=True, silent=True) or {}
    try:
        fp = int(body.get("from_page"))
        tp = int(body.get("to_page"))
    except Exception:
        return jsonify({"error": "缺少页号"}), 400
    if body.get("from_bid") is None or body.get("to_bid") is None:
        return jsonify({"error": "缺少 from_bid / to_bid"}), 400
    fb, tb = str(body.get("from_bid")), str(body.get("to_bid"))
    on = bool(body.get("on", True))
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    pages = data.get("pages") or []
    if fp < 0 or tp < 0 or fp >= len(pages) or tp >= len(pages):
        return jsonify({"error": "页号超出范围"}), 400
    links = load_cross_links(file_id)
    before = dict(links)
    key = "from:" + _xl_key(fp, fb)
    if body.get("reject"):
        # 「不是一段」：记一笔，以后别再提示这一对
        links[key] = {"from_page": fp, "from_bid": fb, "to_page": tp, "to_bid": tb,
                      "rejected": True, "ts": time.strftime("%Y-%m-%d %H:%M:%S")}
    elif on:
        links[key] = {"from_page": fp, "from_bid": fb, "to_page": tp, "to_bid": tb,
                      "ts": time.strftime("%Y-%m-%d %H:%M:%S")}
    else:
        links.pop(key, None)
    save_cross_links(file_id, links)
    if links != before:      # 点错了还能撤回（用户手上就点错过）
        desc = ("跨页同段 · P%d → P%d" % (fp + 1, tp + 1)) if (on and not body.get("reject")) else \
               (("取消跨页同段 · P%d → P%d" % (fp + 1, tp + 1)) if body.get("reject") else
                ("断开跨页同段 · P%d → P%d" % (fp + 1, tp + 1)))
        undo_push(file_id, "crosslink", desc,
                  before={"crosslinks": before}, after={"crosslinks": dict(links)})
    return jsonify({"ok": True, "on": on, "total": len(links), "key": key})


def _xl_role(fid, idx, bid):
    """这块在「跨页同段」里是什么角色。
    tail = 上一页那段没写完的尾块；head = 下一页接着写下去的首块。"""
    links = load_cross_links(fid)
    l = links.get("from:" + _xl_key(idx, bid))
    if isinstance(l, dict) and not l.get("rejected"):
        return "tail", l
    for v in links.values():
        if not isinstance(v, dict) or v.get("rejected"):
            continue
        try:
            if int(v.get("to_page")) == int(idx) and str(v.get("to_bid")) == str(bid):
                return "head", v
        except Exception:
            continue
    return None, None


def _xl_text_of(data, page, bid):
    pages = (data or {}).get("pages") or []
    try:
        page = int(page)
    except Exception:
        return ""
    if page < 0 or page >= len(pages):
        return ""
    for b in pages[page].get("blocks") or []:
        if str(b.get("id")) == str(bid):
            return str(b.get("content") or "").strip()
    return ""


def _xl_join(tail, head):
    """把跨页的两截拼回一句。英文常在行尾用连字符断开（under- / stood），
    接起来要还原成一个词，不能留「under- stood」。"""
    t = str(tail or "").strip()
    h = str(head or "").strip()
    if not h:
        return t
    if not t:
        return h
    if t.endswith("-") and re.match(r"[a-z]", h[:1] or ""):
        return t[:-1] + h
    return t + " " + h


def _xl_seg_index(masked, tail):
    """粘接句的序号：上一页尾块单独切句有 n 句，最后一句跨页粘在一起 ⇒ 第 n-1 句是粘接句。"""
    try:
        mt = _tr_mask(tail)[0]
        n = len(split_sent(mt)) or 1
    except Exception:
        return None
    return max(0, n - 1)


@app.post("/api/blocks/split")
def api_blocks_split():
    """把一块按给定文本拆成多块（合并的反向操作）。body:{id,page,bid,parts:[...]}"""
    body = request.get_json(force=True, silent=True) or {}
    fid = body.get("id", "")
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    bid = "" if body.get("bid") is None else str(body.get("bid"))
    parts = [str(p).strip() for p in (body.get("parts") or []) if str(p).strip()]
    if len(parts) < 2:
        return jsonify({"error": "至少两段文本"}), 400
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if not bid:
        return jsonify({"error": "缺少 bid"}), 400
    if page < 0 or page >= len(data.get("pages") or []):
        return jsonify({"error": "页码超出范围"}), 400
    pg = data["pages"][page]
    snap_before = res_snap(data, [page])
    src = next((b for b in pg.get("blocks") or [] if str(b.get("id")) == bid), None)
    if src is None:
        return jsonify({"error": "没找到该区块"}), 400
    old = (src.get("content") or "").strip()
    snap = copy.deepcopy(pg["blocks"])        # 定位 markdown 用改动前快照
    src["content"] = parts[0]
    src["html"] = render_html(parts[0], fid)
    x1, y1, x2, y2 = [float(v) for v in (src.get("bbox") or [0, 0, 0, 0])]
    _old_key = bbox_key(src.get("bbox"))
    idx = pg["blocks"].index(src) + 1
    step = (y2 - y1) / max(1, len(parts))
    src["bbox"] = [x1, y1, x2, y1 + step]        # 第一段只占本段高度，别和后面几段叠在一起
    new_blocks = []
    _used_ids = {str(b.get("id")) for b in (pg.get("blocks") or [])}
    for n, p in enumerate(parts[1:], start=1):
        _nid = "%s-s%d" % (bid, n)
        _suffix = 2
        while _nid in _used_ids:
            _nid = "%s-s%d-%d" % (bid, n, _suffix)
            _suffix += 1
        _used_ids.add(_nid)
        new_blocks.append({
            "id": _nid, "label": src.get("label"),
            "content": p, "bbox": [x1, y1 + step * n, x2, y1 + step * (n + 1)],
            "order": src.get("order"), "group": src.get("group"),
            "html": render_html(p, fid),
        })
    pg["blocks"][idx:idx] = new_blocks
    # 框同步：原框原位替换成对应的多个框，框与块保持一一对应且不跑到页尾
    _obx_idx = next((i for i, bx in enumerate(pg.get("boxes") or [])
                     if bbox_key(bx.get("coordinate")) == _old_key), None)
    if _obx_idx is not None:
        _obx = pg["boxes"][_obx_idx]
        _repl = [{"label": _obx.get("label") or src.get("label"),
                  "coordinate": [float(v) for v in src["bbox"]],
                  "score": _obx.get("score"), "order": src.get("order")}]
        for nb in new_blocks:
            _repl.append({"label": _obx.get("label") or nb.get("label"),
                          "coordinate": [float(v) for v in nb["bbox"]],
                          "score": _obx.get("score"), "order": nb.get("order")})
        pg["boxes"][_obx_idx:_obx_idx + 1] = _repl
    if old:
        joined = "\n\n".join(parts)
        md2 = replace_block_text_in_md(pg.get("markdown") or "", snap, bid, joined)
        pg["markdown"] = md2 if md2 is not None else (pg.get("markdown") or "").replace(old, joined, 1)
    pg["edited"] = True
    data["markdown"] = "\n\n".join(x.get("markdown", "") for x in data["pages"])
    write_result(fid, data)
    REVIEW_CACHE.pop(fid, None)
    undo_push(fid, "split", "拆成 %d 块 · 第 %d 页" % (len(parts), page + 1),
              before={"res": snap_before}, after={"res": res_snap(data, [page])})
    return jsonify({"ok": True, "parts": len(parts)})


@app.post("/api/verified/<file_id>")
def api_verified_set(file_id):
    """把某个页面上若干区块标记为「人工确认可信」/取消确认。

    key 用区块 bbox 的整数串（编辑 md 后区块 id 会变，bbox 更稳）。
    """
    if not result_path(file_id).exists():
        return jsonify({"error": "尚无解析结果"}), 404
    body = request.get_json(force=True, silent=True) or {}
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    keys = body.get("keys")
    if keys is None:
        keys = [body.get("key")]
    keys = [str(k) for k in keys if k]
    if not keys:
        return jsonify({"error": "缺少 key"}), 400
    _res_v = load_result(file_id)
    _np_v = len((_res_v or {}).get("pages") or [])
    if page < 0 or page >= _np_v:
        return jsonify({"error": "页码超出范围"}), 400
    on = bool(body.get("verified", True))
    data = load_verified(file_id)
    before = copy.deepcopy(data)
    cur = set(data.get(str(page)) or [])
    if on:
        cur.update(keys)
    else:
        cur.difference_update(keys)
    if cur:
        data[str(page)] = sorted(cur)
    else:
        data.pop(str(page), None)
    save_verified(file_id, data)
    REVIEW_CACHE.pop(file_id, None)
    if data != before:
        undo_push(file_id, "verified",
                  ("记「已检查」%d 块 · 第 %d 页" if on else "撤回检查 %d 块 · 第 %d 页")
                  % (len(keys), page + 1),
                  before={"verified": before}, after={"verified": copy.deepcopy(data)})
    return jsonify({"ok": True, "page": page, "verified": sorted(cur), "count": len(cur)})


@app.post("/api/trverified/<file_id>")
def api_trv_set(file_id):
    """译文核实：把某页若干区块标成「已核实翻译」/退回「未核实翻译」。

    只说明「这段译文我人工看过了」，不碰「检查」（原文对不对），也不碰译文缓存。
    """
    if not result_path(file_id).exists():
        return jsonify({"error": "尚无解析结果"}), 404
    body = request.get_json(force=True, silent=True) or {}
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    keys = body.get("keys")
    if keys is None:
        keys = [body.get("key")]
    keys = [str(k) for k in keys if k]
    if not keys:
        return jsonify({"error": "缺少 key"}), 400
    _res_t = load_result(file_id)
    _np_t = len((_res_t or {}).get("pages") or [])
    if page < 0 or page >= _np_t:
        return jsonify({"error": "页码超出范围"}), 400
    on = bool(body.get("verified", True))
    data = load_trv(file_id)
    before = copy.deepcopy(data)
    cur = set(data.get(str(page)) or [])
    if on:
        cur.update(keys)
    else:
        cur.difference_update(keys)
    if cur:
        data[str(page)] = sorted(cur)
    else:
        data.pop(str(page), None)
    save_trv(file_id, data)
    if data != before:
        undo_push(file_id, "trverified",
                  ("核实译文 %d 块 · 第 %d 页" if on else "退回未核实 %d 块 · 第 %d 页")
                  % (len(keys), page + 1),
                  before={"trverified": before}, after={"trverified": copy.deepcopy(data)})
    return jsonify({"ok": True, "page": page, "verified": sorted(cur), "count": len(cur)})


@app.get("/api/original/<file_id>")
def api_original(file_id):
    item = get_item(file_id)
    if item is None:
        abort(404)
    return send_file(item["path"])


@app.get("/api/page/<file_id>/<int:idx>")
def api_page(file_id, idx):
    p = ensure_page_png(file_id, idx)
    if p is None or not p.exists():
        abort(404)
    return send_file(str(p))


@app.get("/api/thumb/<file_id>/<int:idx>")
def api_thumb(file_id, idx):
    cache = resdir(file_id) / "thumbs" / ("t_%d.jpg" % idx)
    if cache.exists():
        return send_file(str(cache))
    src = ensure_page_png(file_id, idx)
    if src is None or not src.exists():
        abort(404)
    try:
        from PIL import Image
        cache.parent.mkdir(parents=True, exist_ok=True)
        im = Image.open(src)
        im.thumbnail((190, 270))
        im.convert("RGB").save(cache, "JPEG", quality=72)
    except Exception as exc:
        print("[thumb] failed:", exc, file=sys.stderr)
        abort(500)
    return send_file(str(cache))


@app.get("/api/asset/<file_id>/<path:sub>")
def api_asset(file_id, sub):
    base = resdir(file_id)
    target = (base / sub).resolve()
    if base.resolve() not in target.parents and target != base.resolve():
        abort(404)
    if not target.exists():
        abort(404)
    # ?rot=90 这类请求回一张转过角度的副本（图片汇集里「转正」之后到处都用得上）；
    # 副本缓存在 results/<fid>/rot/<deg>/ 下，原图一个字节都不动
    try:
        rot = int(request.args.get("rot") or 0) % 360
    except Exception:
        rot = 0
    if rot and rot % 360 and target.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp", ".bmp"):
        try:
            from PIL import Image
            cache = base / "rot" / str(rot) / sub
            if (not cache.exists()) or cache.stat().st_mtime < target.stat().st_mtime:
                cache.parent.mkdir(parents=True, exist_ok=True)
                with Image.open(str(target)) as im:
                    im.load()
                    out = im.rotate(-rot, expand=True)
                    if out.mode in ("RGBA", "LA", "P"):
                        out = out.convert("RGBA") if out.mode == "P" else out
                        bg = Image.new("RGB", out.size, "white")
                        bg.paste(out, (0, 0), out if out.mode in ("RGBA", "LA") else None)
                        out = bg
                    elif out.mode != "RGB":
                        out = out.convert("RGB")
                    out.save(str(cache), quality=95)
            return send_file(str(cache))
        except Exception as exc:
            print("[asset] rotate failed %s: %s" % (sub, exc), file=sys.stderr)
    return send_file(str(target))


@app.get("/api/search/<file_id>")
def api_search(file_id):
    q = (request.args.get("q") or "").strip()
    data = load_result(file_id)
    if not q or not data:
        return jsonify({"hits": [], "total": 0, "q": q})
    ql = q.lower()
    hits = []
    for pi, pg in enumerate(data.get("pages", [])):
        md = pg.get("markdown") or ""
        low = md.lower()
        start, occ = 0, 0
        while True:
            k = low.find(ql, start)
            if k < 0:
                break
            snippet = md[max(0, k - 24):k + len(q) + 24].replace("\n", " ")
            hits.append({"page": pi, "occ": occ, "snippet": snippet.strip()})
            occ += 1
            start = k + max(1, len(q))
            if len(hits) >= 300:
                break
        if len(hits) >= 300:
            break
    return jsonify({"hits": hits, "total": len(hits), "q": q})


@app.post("/api/preview")
def api_preview():
    body = request.get_json(force=True, silent=True) or {}
    return jsonify({"html": render_html(body.get("text", ""), body.get("id", ""))})


@app.post("/api/page_markdown")
def api_page_markdown():
    """Replace one page's markdown with a hand-edited version."""
    body = request.get_json(force=True, silent=True) or {}
    fid = body.get("id", "")
    try:
        page = int(body.get("page", 0))
    except Exception:
        return jsonify({"error": "page 必须是整数"}), 400
    md = body.get("markdown")
    if md is None:
        return jsonify({"error": "缺少 markdown"}), 400
    md = str(md)
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if page < 0 or page >= len(data.get("pages", [])):
        return jsonify({"error": "页码超出范围"}), 400
    pg = data["pages"][page]
    snap_before = res_snap(data, [page])
    pg["markdown"] = md
    pg["blocks"] = blocks_from_markdown(md, fid)
    pg["edited"] = True
    data["markdown"] = "\n\n".join(x.get("markdown", "") for x in data["pages"])
    write_result(fid, data)
    REVIEW_CACHE.pop(fid, None)
    undo_push(fid, "pagemd", "手改本页 Markdown · 第 %d 页" % (page + 1),
              before={"res": snap_before}, after={"res": res_snap(data, [page])})
    try:
        (resdir(fid) / ("page_%d.md" % page)).write_text(md, encoding="utf-8")
    except Exception:
        pass
    return jsonify({"ok": True, "pages": len(data["pages"]), "html": render_html(md, fid)})


class _TableParser(HTMLParser):
    """Collect HTML table cells together with their row/col spans."""

    def __init__(self):
        super().__init__()
        self.rows = []          # list of list of {"text","colspan","rowspan"}
        self.row = None
        self.cell = None
        self.span = {}

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "tr":
            self.row = []
        elif tag in ("td", "th"):
            if self.row is None:
                self.row = []
            self.cell = []
            try:
                self.span = {"colspan": max(1, int(a.get("colspan") or 1)),
                             "rowspan": max(1, int(a.get("rowspan") or 1))}
            except Exception:
                self.span = {"colspan": 1, "rowspan": 1}

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            if self.row is None:
                self.row = []
            self.row.append({"text": "".join(self.cell).strip(),
                             "colspan": self.span.get("colspan", 1),
                             "rowspan": self.span.get("rowspan", 1)})
            self.cell = None
            self.span = {}
        elif tag == "tr" and self.row is not None:
            self.rows.append(self.row)
            self.row = None

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def _md_table_rows(md):
    rows = []
    for line in (md or "").splitlines():
        line = line.strip()
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if cells and all(re.fullmatch(r":?-{2,}:?", c or "") for c in cells):
            continue
        rows.append(cells)
    return rows


def table_grid(content):
    """Layout a table into a 2-D grid, honouring colspan/rowspan.

    Returns (grid, merges) where grid cells are strings or None and merges are
    0-based inclusive (r1, c1, r2, c2) rectangles.
    """
    content = content or ""
    if "<table" not in content.lower():
        rows = [r for r in _md_table_rows(content) if any(c for c in r)]
        return rows, []
    p = _TableParser()
    try:
        p.feed(content)
        p.close()
    except Exception:
        pass
    if p.row:
        p.rows.append(p.row)
    grid, merges, taken = [], [], {}
    for r, cells in enumerate(p.rows):
        row, c = [], 0
        for cell in cells:
            while taken.get((r, c)):
                row.append(None)
                c += 1
            cs = max(1, int(cell.get("colspan") or 1))
            rs = max(1, int(cell.get("rowspan") or 1))
            row.append(cell.get("text", ""))
            for rr in range(r, r + rs):
                for cc in range(c, c + cs):
                    taken[(rr, cc)] = True
            if cs > 1 or rs > 1:
                merges.append((r, c, r + rs - 1, c + cs - 1))
            for _ in range(1, cs):
                row.append(None)
            c += cs
        grid.append(row)
    width = max((len(x) for x in grid), default=0)
    for row in grid:
        while len(row) < width:
            row.append(None)
    return grid, merges


@app.get("/api/export_table/<file_id>/<int:page>/<block_id>")
def api_export_table(file_id, page, block_id):
    data = load_result(file_id)
    if not data:
        abort(404)
    try:
        pg = data["pages"][page]
    except Exception:
        abort(404)
    block = next((b for b in pg.get("blocks", []) if str(b.get("id")) == str(block_id)), None)
    if not block:
        abort(404)
    grid, merges = table_grid(block.get("content", ""))
    grid = [r for r in grid if any((c or "").strip() for c in r)]
    if not grid:
        return jsonify({"error": "这个区块没有可导出的表格结构"}), 400
    from openpyxl import Workbook
    from openpyxl.styles import Font, Alignment, Border, Side
    from openpyxl.utils import get_column_letter
    wb = Workbook()
    ws = wb.active
    ws.title = "table"
    for r in grid:
        ws.append(["" if c is None else c for c in r])
    for r1, c1, r2, c2 in merges:
        if r2 >= len(grid) or c2 >= len(grid[0]):
            continue
        try:
            ws.merge_cells(start_row=r1 + 1, start_column=c1 + 1,
                           end_row=r2 + 1, end_column=c2 + 1)
        except Exception:
            pass
    thin = Side(style="thin", color="D9E0EE")
    for row in ws.iter_rows(min_row=1, max_row=len(grid), max_col=len(grid[0])):
        for c in row:
            c.border = Border(left=thin, right=thin, top=thin, bottom=thin)
            c.alignment = Alignment(vertical="center", wrap_text=True)
    for c in ws[1]:
        c.font = Font(bold=True)
    for i in range(len(grid[0])):
        best = 8
        for r in grid:
            if i < len(r) and r[i]:
                best = max(best, min(48, len(str(r[i])) * 2 + 2))
        ws.column_dimensions[get_column_letter(i + 1)].width = best
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    item = get_item(file_id)
    stem = Path(item["name"] if item else file_id).stem
    return send_file(buf, mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                     as_attachment=True, download_name="%s_p%d_table.xlsx" % (stem, page + 1))


def build_docx(file_id):
    """Build a Word file from the (possibly corrected) parsing result."""
    from docx import Document
    from docx.shared import Inches
    data = json.loads(result_path(file_id).read_text(encoding="utf-8"))
    noise = load_noise(file_id)
    doc = Document()
    for pi, pg in enumerate(data["pages"]):
        if pi:
            doc.add_page_break()
        for b in pg["blocks"]:
            if noise.get("%d:%s" % (pi, b.get("id"))):
                continue                              # 导出时剔除噪声块
            c = (b.get("content") or "").strip()
            if c:
                if b.get("label") == "doc_title":
                    doc.add_heading(c, level=1)
                elif b.get("label") == "paragraph_title":
                    doc.add_heading(c, level=2)
                else:
                    doc.add_paragraph(c)
            elif "<img" in (b.get("html") or ""):
                m = re.search(r"/api/asset/[^/]+/(imgs/[^\"']+)", b["html"])
                if m:
                    p = resdir(file_id) / m.group(1)
                    if p.exists():
                        try:
                            doc.add_picture(str(p), width=Inches(5.5))
                        except Exception:
                            pass
    dest = resdir(file_id) / "result.docx"
    doc.save(str(dest))
    return dest


@app.get("/api/download/<file_id>")
def api_download(file_id):
    fmt = request.args.get("fmt", "md")
    out = resdir(file_id)
    item = get_item(file_id)
    name = Path(item["name"] if item else file_id).stem
    if fmt == "md":
        try:
            cleaned = filtered_markdown(file_id)
            p = out / "result.clean.md"
            p.write_text(cleaned, encoding="utf-8")
        except Exception:
            p = out / "result.md"
    elif fmt == "json":
        p = out / "page_0.json"
        if not p.exists():
            p = out / "result.json"
    elif fmt == "star":
        try:
            _keys = [s for s in (request.args.get("keys") or "").split(",") if s]
            _plain = str(request.args.get("plain") or "") in ("1", "true", "yes", "on")
            p = build_star_pdf(file_id, _keys or None, plain=_plain)
        except Exception as exc:
            return jsonify({"error": "星标 PDF 生成失败：" + str(exc)}), 400
        return send_file(str(p), mimetype="application/pdf", as_attachment=True,
                         download_name="%s_星标%s%s.pdf" % (name,
                                                            "_无译文" if _plain else "",
                                                            "" if not _keys else "_选中%d条" % len(_keys)))
    elif fmt == "docx":
        try:
            p = build_docx(file_id)
        except Exception as exc:
            return jsonify({"error": "Word 生成失败：" + str(exc)}), 500
    elif fmt == "mdzip":
        # Markdown + images/ 打包，md 里的图片引用是本地的 images/xxx.jpg
        try:
            minpx = max(0, int(request.args.get("minpx") or 0))
        except Exception:
            minpx = 0
        try:
            md, imgs = markdown_bundle(file_id, minpx=minpx)
        except Exception as exc:
            return jsonify({"error": "Markdown 打包失败：" + str(exc)}), 500
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("%s.md" % name, md)
            for fname, fp in imgs:
                z.write(str(fp), "imgs/" + fname)
        buf.seek(0)
        return send_file(buf, mimetype="application/zip", as_attachment=True,
                         download_name="%s_Markdown.zip" % name)
    elif fmt == "zip":
        if not out.exists():
            abort(404)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(out.rglob("*")):
                if f.is_file() and f.name != "meta.json":
                    z.write(str(f), f.relative_to(out).as_posix())
        buf.seek(0)
        return send_file(buf, mimetype="application/zip", as_attachment=True,
                         download_name="%s.zip" % name)
    else:
        abort(400)
    if not p.exists():
        abort(404)
    return send_file(str(p), as_attachment=True, download_name="%s.%s" % (name, fmt))


@app.post("/api/correct")
def api_correct():
    body = request.get_json(force=True) or {}
    fid = body.get("id", "")
    try:
        page = int(body.get("page", 0))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    bid = body.get("block_id")
    new = body.get("content", "")
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if page < 0 or page >= len(data.get("pages") or []):
        return jsonify({"error": "页码超出范围"}), 400
    snap_before = res_snap(data, [page])
    old = ""
    md_synced = True
    try:
        pg = data["pages"][page]
        target = None
        for b in pg["blocks"]:
            if str(b["id"]) == str(bid):
                target = b
                old = b.get("content") or ""
                break
        if target is None:
            return jsonify({"error": "没找到该区块（可能已重新解析）"}), 400
        md = pg.get("markdown") or ""
        new_md = replace_block_text_in_md(md, pg["blocks"], bid, new)
        target["content"] = new
        target["html"] = render_html(md_hardbreak(new), fid)
        if new_md is not None:
            pg["markdown"] = new_md
        elif old and md.count(old) == 1:
            pg["markdown"] = md.replace(old, new, 1)
        elif old not in md:
            md_synced = False       # 该块不在正文里（如页码 / 页眉），只影响结构化结果
        else:
            md_synced = False       # 正文里出现多次，无法安全定位
        pg["edited"] = True
    except Exception as exc:
        return jsonify({"error": str(exc)}), 400
    data["markdown"] = "\n\n".join(x["markdown"] for x in data["pages"])
    write_result(fid, data)
    REVIEW_CACHE.pop(fid, None)
    if old != new:
        log_change(fid, "correct", page, bid, old, new, "人工改文字")
        undo_push(fid, "correct", "改文字 · 第 %d 页" % (page + 1),
                  before={"res": snap_before}, after={"res": res_snap(data, [page])})
    return jsonify({"ok": True, "html": render_html(new, fid), "markdown": data["markdown"],
                    "md_synced": md_synced})


@app.delete("/api/files/<file_id>")
def api_delete(file_id):
    res = delete_file(file_id)
    if not res.get("ok"):
        return jsonify(res), 404
    return jsonify(res)


@app.post("/api/files/batch_delete")
def api_batch_delete():
    body = request.get_json(force=True, silent=True) or {}
    ids = body.get("ids") or []
    freed, names, missing = 0, [], []
    for fid in ids:
        r = delete_file(str(fid))
        if r.get("ok"):
            freed += r.get("freed", 0)
            names.append(r.get("name", ""))
        else:
            missing.append(fid)
    return jsonify({"ok": True, "deleted": len(names), "freed": freed,
                    "names": names, "missing": missing})


@app.post("/api/files/<file_id>/rename")
def api_rename(file_id):
    body = request.get_json(force=True, silent=True) or {}
    new = (body.get("name") or "").strip()
    if not new:
        return jsonify({"error": "名称不能为空"}), 400
    items = load_index()
    item = next((x for x in items if x["id"] == file_id), None)
    if item is None:
        return jsonify({"error": "文件不存在"}), 404
    ext = Path(item["name"]).suffix
    if not new.lower().endswith(ext.lower()):
        new += ext
    if any(c in new for c in '\\/:*?"<>|'):
        return jsonify({"error": "名称不能包含 \\ / : * ? \" < > |"}), 400
    item["name"] = new
    src = Path(item.get("path") or "")
    job = get_job(file_id)
    if src.is_file() and job.get("status") not in ("running", "queued"):
        dest = UPLOADS / ("%s_%s" % (file_id, new))
        try:
            src.rename(dest)
            item["path"] = str(dest)
        except Exception as exc:
            print("[rename] file rename failed:", exc, file=sys.stderr)
    save_index(items)
    try:
        old_dir = resdir(file_id)
        stem = _safe_dirname(os.path.splitext(new)[0])
        if stem and old_dir.is_dir() and old_dir.name != ("%s-%s" % (stem, file_id)):
            old_dir.rename(RESULTS / ("%s-%s" % (stem, file_id)))
    except Exception as exc:
        print("[rename] result dir rename skipped:", exc)
    return jsonify({"ok": True, "item": item})


@app.post("/api/data/clear")
def api_clear():
    """scope=all removes every upload + result; scope=results keeps uploads but
    drops parse output so files can be re-parsed from scratch."""
    body = request.get_json(force=True, silent=True) or {}
    scope = body.get("scope", "all")
    if scope == "results":
        freed, skipped = 0, 0
        for d in list(RESULTS.iterdir()):
            if not d.is_dir():
                continue
            if d.name.startswith("_"):
                continue
            job = get_job(dir_fid(d.name))
            if job.get("status") in ("running", "queued"):
                skipped += 1
                continue
            freed += dir_size(d)
            shutil.rmtree(d, ignore_errors=True)
        items = load_index()
        for x in items:
            if get_job(x["id"]).get("status") not in ("running", "queued"):
                x["parsed"] = False
                x.pop("pages", None)
        save_index(items)
        return jsonify({"ok": True, "freed": freed, "skipped": skipped})
    n = 0
    freed = 0
    for it in list(load_index()):
        r = delete_file(it["id"])
        if r.get("ok"):
            n += 1
            freed += r.get("freed", 0)
    return jsonify({"ok": True, "deleted": n, "freed": freed})


@app.post("/api/data/clean_orphans")
def api_clean_orphans():
    """删除 results 下已无索引引用的目录，以及索引存在但结果不完整的残留目录。"""
    items = load_index()
    known = {it["id"] for it in items}
    freed, n, kept = 0, 0, 0
    for d in list(RESULTS.iterdir()) if RESULTS.exists() else []:
        if not d.is_dir() or d.name.startswith("_"):
            continue
        if get_job(dir_fid(d.name)).get("status") in ("running", "queued"):
            kept += 1
            continue
        complete = (d / "result.md").exists()
        orphan = (dir_fid(d.name) not in known) or not complete
        if not orphan:
            continue
        freed += dir_size(d)
        shutil.rmtree(d, ignore_errors=True)
        n += 1
    if n:
        for x in items:
            if not result_path(x["id"]).exists():
                x["parsed"] = False
                x.pop("pages", None)
        save_index(items)
    return jsonify({"ok": True, "cleaned": n, "freed": freed, "kept": kept})


@app.get("/api/stats")
def api_stats():
    items = load_index()
    up = 0
    for it in items:
        try:
            p = Path(it.get("path") or "")
            up += p.stat().st_size if p.is_file() else 0
        except Exception:
            pass
    try:
        du = shutil.disk_usage(str(ROOT))
        disk = {"free": du.free, "total": du.total}
    except Exception:
        disk = {"free": 0, "total": 0}
    res = 0
    for it in items:
        try:
            if result_path(it["id"]).exists():
                res += dir_size(resdir(it["id"]))
        except Exception:
            pass
    return jsonify({
        "count": len(items),
        "parsed": sum(1 for x in items if result_path(x["id"]).exists()),
        "upload_size": up,
        "result_size": res,
        "uploads_dir": str(UPLOADS),
        "results_dir": str(RESULTS),
        "disk": disk,
    })


@app.post("/api/open")
def api_open():
    body = request.get_json(force=True, silent=True) or {}
    which = body.get("which", "uploads")
    fid = body.get("id")
    target = None
    if which == "file" and fid:
        item = get_item(fid)
        if item and Path(item["path"]).exists():
            target = Path(item["path"])
    elif which == "results" and fid:
        d = resdir(fid)
        if d.exists():
            target = d
    elif which == "uploads":
        item = get_item(fid) if fid else None
        src = Path(item["path"]) if (item and item.get("path")) else None
        target = (src if (src and src.exists()) else UPLOADS)   # 有原件就在输入文件夹里选中它
    else:
        target = UPLOADS if which == "uploads" else RESULTS
    if target is None:
        return jsonify({"error": "路径不存在"}), 404
    try:
        if sys.platform.startswith("win"):
            import subprocess
            if target.is_file():
                subprocess.Popen(["explorer", "/select,", str(target)])
            else:
                os.startfile(str(target))
        else:
            import subprocess
            subprocess.Popen(["xdg-open", str(target)])
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    return jsonify({"ok": True})


# --------------------------------------------------------------------------- LAN
def lan_urls(port):
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except Exception:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    return ["http://%s:%d" % (ip, port) for ip in sorted(ips)]


def start_lan(port):
    """Start (or restart, if the port changed) the LAN-facing server."""
    port = int(port)
    with STATE["cond"]:
        srv = STATE["lan"].get("server")
    if srv is not None:
        if int(getattr(srv, "server_port", 0) or 0) == port:
            return
        stop_lan()
    with STATE["cond"]:
        prev = STATE["lan"].get("closing")
    if prev is not None:
        prev.join(4)
    from werkzeug.serving import make_server
    srv = make_server("0.0.0.0", port, app, threaded=True)
    t = threading.Thread(target=srv.serve_forever, name="lan-server", daemon=True)
    t.start()
    with STATE["cond"]:
        STATE["lan"]["server"] = srv
        STATE["lan"]["thread"] = t


def stop_lan():
    with STATE["cond"]:
        srv = STATE["lan"].get("server")
        STATE["lan"]["server"] = None
    if srv is None:
        return

    def _close():
        try:
            srv.shutdown()
        except Exception:
            pass
        try:
            srv.server_close()
        except Exception:
            pass

    th = threading.Thread(target=_close, name="lan-closing", daemon=True)
    with STATE["cond"]:
        STATE["lan"]["closing"] = th
    th.start()
    th.join(3)


# ------------------------------------------------------------- 停止 / 重新启动飞桨
# WebUI 这个 Flask 进程始终留着（否则浏览器就没人应答了，也就没法「重新启动」）；
# 「停止飞桨」停的是所有真正吃资源的东西：解析队列、识别模型（显存）、本地翻译进程、
# 局域网共享。停住期间除健康检查和 power 接口外一律 503，前端整窗灰掉。
POWER = {"paused": False, "since": 0.0, "last": []}
_POWER_OPEN = ("/api/health", "/api/power", "/static/", "/favicon")


@app.before_request
def _power_guard():
    if not POWER["paused"]:
        return None
    p = request.path or ""
    if p == "/" or p.startswith(_POWER_OPEN):
        return None
    return jsonify({"error": "飞桨已停止运行：点窗口里的「重新启动飞桨」再操作", "paused": True,
                    "since": POWER["since"]}), 503


def _power_stop_worker():
    """先让队列和正在解析的页收手，再等解析线程真的退出。"""
    cancelled = 0
    with STATE["cond"]:
        for _fid, job in list((STATE.get("jobs") or {}).items()):
            if str(job.get("status")) in ("running", "queued", "stopping"):
                job["cancel"] = True
                cancelled += 1
        STATE["queue"] = collections.deque()
        STATE["worker_stop"] = True
        STATE["cond"].notify_all()
    w = STATE.get("worker")
    if w is not None and w.is_alive() and w is not threading.current_thread():
        try:
            w.join(15)
        except Exception:
            pass
    alive = bool(w is not None and w.is_alive())
    if alive:                       # 线程还卡在某一页里：至少把它从记录里摘掉，别挡住下次启动
        STATE["worker"] = None
        STATE["worker_stop"] = False
    return cancelled, (not alive)


def _power_stop():
    steps = []
    t0 = time.time()
    cancelled, worker_gone = _power_stop_worker()
    steps.append({"name": "解析队列", "ok": worker_gone,
                  "detail": ("已清空，正在跑的 %d 个任务已取消" % cancelled) if cancelled
                  else "本来没有在跑的任务"})

    # 本地翻译组件（llama-server）：最占显存的那个先收
    hy_was = bool(_hymt_alive() or (HYMT_STATE.get("proc") is not None) or _hymt_port_busy())
    try:
        _hymt_kill(wait=6)
    except Exception:
        pass
    if _hymt_port_busy():
        # 进程是上一个 WebUI 实例留下的（本进程手里没有句柄）：按名字收掉自带的 llama-server
        try:
            import subprocess as _sp
            _sp.run(["taskkill", "/f", "/im", "llama-server.exe"], capture_output=True,
                    creationflags=getattr(_sp, "CREATE_NO_WINDOW", 0))
            for _ in range(12):
                if not _hymt_port_busy():
                    break
                time.sleep(0.25)
        except Exception:
            pass
    steps.append({"name": "本地翻译组件", "ok": True,
                  "detail": "已退出，显存已释放" if hy_was else "本来没挂载"})

    # 识别模型（本地 GPU pipeline）
    had_pipe = STATE.get("pipeline") is not None
    STATE["pipeline"] = None
    STATE["pipeline_key"] = None
    try:
        REVIEW_CACHE.clear()
    except Exception:
        pass
    if had_pipe:
        try:
            import paddle
            try:
                paddle.device.cuda.empty_cache()
            except Exception:
                pass
        except Exception:
            pass
    else:
        try:
            import paddle                       # 已 import 过的话这句很便宜
        except Exception:
            pass
    gc.collect()
    steps.append({"name": "识别模型", "ok": True,
                  "detail": "已从显存卸载" if had_pipe else "本来没加载（在线识别不占本机显卡）"})

    # 局域网共享
    lan_was = STATE["lan"].get("server") is not None
    try:
        stop_lan()
    except Exception:
        pass
    steps.append({"name": "局域网共享", "ok": True,
                  "detail": "已关闭" if lan_was else "本来没开"})

    POWER["paused"] = True
    POWER["since"] = time.time()
    POWER["last"] = steps
    return {"ok": True, "paused": True, "steps": steps,
            "elapsed": round(time.time() - t0, 1)}


def _power_start():
    steps = []
    t0 = time.time()
    STATE["worker_stop"] = False
    ensure_worker()
    steps.append({"name": "解析队列", "ok": True, "detail": "已重新拉起，等活儿"})
    s = load_settings()
    lan_ok = True
    try:
        if s.get("allow_lan"):
            start_lan(int(s.get("lan_port") or 7861))
    except Exception:
        lan_ok = False
    steps.append({"name": "局域网共享", "ok": lan_ok,
                  "detail": ("已重新开放 %s" % ", ".join(lan_urls(int(s.get("lan_port") or 7861))))
                  if (s.get("allow_lan") and lan_ok) else "未开启（设置里没勾局域网共享）"})
    POWER["paused"] = False
    POWER["since"] = 0.0
    POWER["last"] = steps
    eng = str(s.get("translate_engine") or "")
    steps.append({"name": "本地翻译模型", "ok": True,
                  "detail": "没预载：第一次点翻译且引擎是本地 Hy-MT3 时才挂到显存"})
    return {"ok": True, "paused": False, "steps": steps,
            "elapsed": round(time.time() - t0, 1), "engine": eng}


@app.get("/api/power/state")
def api_power_state():
    return jsonify({"paused": POWER["paused"], "since": POWER["since"],
                    "steps": POWER["last"], "engine": str(load_settings().get("translate_engine") or "")})


@app.post("/api/power/stop")
def api_power_stop():
    try:
        return jsonify(_power_stop())
    except Exception as exc:
        traceback.print_exc()
        return jsonify({"error": "停止时出错：%s" % exc}), 500


@app.post("/api/power/start")
def api_power_start():
    try:
        return jsonify(_power_start())
    except Exception as exc:
        traceback.print_exc()
        return jsonify({"error": "启动时出错：%s" % exc}), 500


@app.get("/api/lan")
def api_lan():
    s = load_settings()
    port = int(s.get("lan_port") or 7861)
    with STATE["cond"]:
        enabled = STATE["lan"].get("server") is not None
    return jsonify({"enabled": enabled, "port": port,
                    "urls": lan_urls(port) if enabled else []})


@app.post("/api/lan")
def api_lan_set():
    body = request.get_json(force=True, silent=True) or {}
    enabled = bool(body.get("enabled"))
    s = load_settings()
    try:
        port = int(body.get("port") or s.get("lan_port") or 7861)
    except Exception:
        return jsonify({"enabled": False, "error": "局域网端口必须是数字（1024–65535）"}), 400
    try:
        _mp = int(request.host.rsplit(":", 1)[-1])
    except Exception:
        _mp = 7860
    if not (1024 <= port <= 65535) or port == _mp:
        return jsonify({"enabled": False,
                        "error": "局域网端口需在 1024–65535 之间，且不能与主界面端口（%d）相同" % _mp}), 400
    if enabled:
        try:
            start_lan(port)
        except Exception as exc:
            # 启动失败不改磁盘 allow_lan，下次重启不会误以为自己开着局域网共享
            s["lan_port"] = int(s.get("lan_port") or 7861)
            return jsonify({"enabled": False, "error": "启动失败：%s（端口可能被占用）" % exc}), 400
        s["allow_lan"] = True
        s["lan_port"] = port
        save_settings(s)
        return jsonify({"enabled": True, "port": port, "urls": lan_urls(port)})
    stop_lan()
    s["allow_lan"] = False
    save_settings(s)
    return jsonify({"enabled": False, "port": port, "urls": []})


# ========================================================================= 校对增强
# 改动留痕 / 术语库 / 噪声治理 / 标点清理 / 表格编辑 / 单页重识别 / 图片汇集
HIST_MAX = 800


def _fjson(fid, name, default):
    p = resdir(fid) / name
    try:
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return default


def _wjson(fid, name, obj):
    p = resdir(fid) / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")


# ------------------------------------------------------------- 撤销 / 重做（统一操作栈）
# 每一次「会改动解析结果」的人工操作都压一条快照，默认最多保留 100 步：
#   · 小状态文件（noise / images / verified）整份存 before+after
#   · result.json 只存受影响页的快照（剥掉 html，还原时重算）
# 撤销就是把 before 写回，重做就是把 after 写回，互不依赖原来的定位逻辑。
UNDO_MAX = 100
UNDO_BUDGET = 96 * 1024 * 1024     # undo.json 体积上限，超了自动丢最旧的一条


def undo_path(fid):
    return resdir(fid) / "undo.json"


def load_undo(fid):
    st = _fjson(fid, "undo.json", None)
    if not isinstance(st, dict):
        st = {}
    try:
        st["seq"] = int(st.get("seq") or 0)
    except Exception:
        st["seq"] = 0
    for k in ("stack", "redo"):
        if not isinstance(st.get(k), list):
            st[k] = []
    return st


IMG_BLOCK_LABELS = {"image", "chart", "seal", "figure", "header_image", "footer_image"}


def _img_crop_name(fid, page, bbox):
    """按 bbox 找回这个图片块的裁图文件名（imgs/p{页}_img_in_image_box_x_y_x2_y2.jpg）。"""
    d = resdir(fid) / "imgs"
    if not d.exists():
        return ""
    try:
        x1, y1, x2, y2 = [int(round(float(v))) for v in (bbox or [0, 0, 0, 0])]
    except Exception:
        return ""
    page = int(page or 0)
    name = "p%d_img_in_image_box_%d_%d_%d_%d.jpg" % (page, x1, y1, x2, y2)
    if (d / name).exists():
        return name
    pref = "p%d_img_in_image_box_%d_%d_" % (page, x1, y1)
    for f in d.iterdir():
        if f.name.startswith(pref):
            return f.name
    # 再放宽：按「页 + 四个坐标接近」匹配（bbox 被合并/微调过几个像素也能找回）
    import re as _re
    px = "p%d_img_in_image_box_" % page
    for f in d.iterdir():
        if not f.name.startswith(px):
            continue
        m = _re.match(r".*_(\d+)_(\d+)_(\d+)_(\d+)\.", f.name)
        if not m:
            continue
        nums = [int(v) for v in m.groups()]
        if all(abs(a - b) <= 6 for a, b in zip(nums, [x1, y1, x2, y2])):
            return f.name
    return ""


def _img_block_html(fid, page, b):
    """图片块的 html：从 imgs 目录按 bbox 把图补回来，找不到就返回空串。"""
    name = _img_crop_name(fid, page, b.get("bbox"))
    if not name:
        return ""
    return '<div class="block-image"><img src="/api/asset/%s/imgs/%s" alt="%s"></div>' % (
        fid, name, b.get("label") or "image")


def page_snap(pg):
    """一页的可还原快照（不含 html，体积能小一半以上）。"""
    blocks = []
    for b in pg.get("blocks") or []:
        blocks.append({k: copy.deepcopy(v) for k, v in b.items() if k != "html"})
    return {"markdown": pg.get("markdown") or "",
            "width": pg.get("width") or 0, "height": pg.get("height") or 0,
            "boxes": copy.deepcopy(pg.get("boxes") or []),
            "blocks": blocks}


def page_restore(pg, snap, fid, pi=None):
    for k in ("markdown", "width", "height", "boxes", "blocks"):
        if k in snap:
            pg[k] = copy.deepcopy(snap[k])
    for b in pg.get("blocks") or []:
        lb = b.get("label") or "text"
        h = b.get("html") or ""
        if lb in IMG_BLOCK_LABELS:
            # 图片块的 content 本来就是空的，图全在 html 里；
            # 不能拿空 content 重渲染，否则图会被抹掉（撤回/重做后图消失就是这个原因）
            if "block-image" not in h:
                b["html"] = _img_block_html(fid, pi, b) or h
            continue
        b["html"] = render_html(b.get("content") or "", fid)
    pg["edited"] = True


def res_snap(data, pages):
    """把若干页做成 {页号: 快照}；页号从 0 起。"""
    out = {}
    for pi in pages:
        try:
            pi = int(pi)
        except Exception:
            continue
        try:
            out[str(pi)] = page_snap(data["pages"][pi])
        except Exception:
            pass
    return out


def undo_push(fid, kind, desc, before=None, after=None):
    """压一步进撤销栈。before / after 为 {"res"|"noise"|"images"|"verified": ...}。"""
    if not before and not after:
        return
    st = load_undo(fid)
    st["seq"] += 1
    st["stack"].append({"id": st["seq"], "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                        "kind": kind, "desc": desc,
                        "before": before or {}, "after": after or {}})
    st["redo"] = []                      # 新的操作让「重做」失效
    while len(st["stack"]) > UNDO_MAX:
        st["stack"].pop(0)
    try:
        while st["stack"] and len(
                json.dumps(st["stack"], ensure_ascii=False).encode("utf-8")) > UNDO_BUDGET:
            st["stack"].pop(0)
    except Exception:
        pass
    _wjson(fid, "undo.json", st)


def undo_apply(fid, patch):
    """把一份 patch 落到磁盘。"""
    patch = patch or {}
    if patch.get("res"):
        data = load_result(fid)
        if not data:
            raise RuntimeError("尚无解析结果")
        pages = data.get("pages") or []
        for k, snap in patch["res"].items():
            try:
                pi = int(k)
            except Exception:
                continue
            if 0 <= pi < len(pages):
                page_restore(pages[pi], snap, fid, pi)
        data["markdown"] = "\n\n".join(p.get("markdown") or "" for p in pages)
        write_result(fid, data)
        for k, snap in patch["res"].items():
            try:
                (resdir(fid) / ("page_%d.md" % int(k))).write_text(
                    snap.get("markdown") or "", encoding="utf-8")
            except Exception:
                pass
        REVIEW_CACHE.pop(fid, None)
    if "noise" in patch:
        _wjson(fid, "noise.json", patch.get("noise") or {})
    if "images" in patch:
        _wjson(fid, "images.json", patch.get("images") or {})
    if "verified" in patch:
        save_verified(fid, patch.get("verified") or {})
    if "trverified" in patch:
        save_trv(fid, patch.get("trverified") or {})
    if "crosslinks" in patch:
        save_cross_links(fid, patch.get("crosslinks") or {})
    REVIEW_CACHE.pop(fid, None)          # 撤销/重做后清掉复核缓存，否则「待确认/已确认」还是旧数字


@app.get("/api/undo/<file_id>")
def api_undo_state(file_id):
    st = load_undo(file_id)
    recent = [{"id": x.get("id"), "ts": x.get("ts"), "kind": x.get("kind"), "desc": x.get("desc")}
              for x in st["stack"][-8:][::-1]]
    nxt = [{"id": x.get("id"), "desc": x.get("desc")} for x in st["redo"][-8:][::-1]]
    return jsonify({"undo": len(st["stack"]), "redo": len(st["redo"]),
                    "max": UNDO_MAX, "recent": recent, "next": nxt})


@app.post("/api/undo/<file_id>")
def api_undo(file_id):
    body = request.get_json(force=True, silent=True) or {}
    try:
        steps = max(1, min(UNDO_MAX, int(body.get("steps") or 1)))
    except Exception:
        steps = 1
    st = load_undo(file_id)
    done = []
    for _ in range(steps):
        if not st["stack"]:
            break
        rec = st["stack"].pop()
        try:
            undo_apply(file_id, rec.get("before") or {})
        except Exception as exc:
            st["stack"].append(rec)          # 失败就放回去，不丢
            _wjson(file_id, "undo.json", st)
            return jsonify({"ok": False, "error": str(exc), "items": done}), 400
        st["redo"].append(rec)
        done.append({"id": rec.get("id"), "kind": rec.get("kind"), "desc": rec.get("desc")})
    while len(st["redo"]) > UNDO_MAX:
        st["redo"].pop(0)
    _wjson(file_id, "undo.json", st)
    return jsonify({"ok": True, "undone": len(done), "items": done,
                    "left": len(st["stack"]), "redo": len(st["redo"])})


@app.post("/api/redo/<file_id>")
def api_redo(file_id):
    body = request.get_json(force=True, silent=True) or {}
    try:
        steps = max(1, min(UNDO_MAX, int(body.get("steps") or 1)))
    except Exception:
        steps = 1
    st = load_undo(file_id)
    done = []
    for _ in range(steps):
        if not st["redo"]:
            break
        rec = st["redo"].pop()
        try:
            undo_apply(file_id, rec.get("after") or {})
        except Exception as exc:
            st["redo"].append(rec)
            _wjson(file_id, "undo.json", st)
            return jsonify({"ok": False, "error": str(exc), "items": done}), 400
        st["stack"].append(rec)
        done.append({"id": rec.get("id"), "kind": rec.get("kind"), "desc": rec.get("desc")})
    _wjson(file_id, "undo.json", st)
    return jsonify({"ok": True, "redone": len(done), "items": done,
                    "left": len(st["stack"]), "redo": len(st["redo"])})


def load_history(fid):
    h = _fjson(fid, "history.json", [])
    return h if isinstance(h, list) else []


def log_change(fid, kind, page, bid, before, after, note=""):
    """每条人工改动留痕：kind = correct / table / noise / cleanup / reparse。"""
    h = load_history(fid)
    h.append({"t": time.strftime("%Y-%m-%d %H:%M:%S"), "kind": kind, "page": page,
              "bid": str(bid), "before": before, "after": after, "note": note})
    _wjson(fid, "history.json", h[-HIST_MAX:])


@app.get("/api/history/<file_id>")
def api_history(file_id):
    h = load_history(file_id)
    out = []
    for i, x in enumerate(h):
        y = dict(x)
        y["idx"] = i
        out.append(y)
    return jsonify({"items": out[::-1], "total": len(h)})


@app.post("/api/history/<file_id>/undo")
def api_history_undo(file_id):
    body = request.get_json(force=True, silent=True) or {}
    idx = body.get("idx")
    h = load_history(file_id)
    if not isinstance(idx, int) or idx < 0 or idx >= len(h):
        return jsonify({"error": "记录不存在"}), 400
    rec = h[idx]
    kind = rec.get("kind")
    page = rec.get("page")
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if kind == "cleanup":
        # 用清理前的整页快照还原
        bak = _fjson(file_id, "cleanbak.json", {})
        if not bak:
            return jsonify({"error": "没有清理前的备份了"}), 400
        snap_before = res_snap(data, list(bak.keys()))
        for k, snap in bak.items():
            pi = int(k)
            if 0 <= pi < len(data["pages"]):
                data["pages"][pi]["blocks"] = snap["blocks"]
                data["pages"][pi]["markdown"] = snap["markdown"]
        data["markdown"] = "\n\n".join(p["markdown"] for p in data["pages"])
        write_result(file_id, data)
        REVIEW_CACHE.pop(file_id, None)
        (resdir(file_id) / "cleanbak.json").unlink(missing_ok=True)
        undo_push(file_id, "hist_undo", "留痕撤销 · 还原批量清理（%d 页）" % len(bak),
                  before={"res": snap_before},
                  after={"res": res_snap(data, list(bak.keys()))})
        return jsonify({"ok": True, "restored": len(bak), "kind": kind})
    if kind == "noise":
        noise = _fjson(file_id, "noise.json", {})
        before_noise = dict(noise)
        try:
            pi = int(page)
        except Exception:
            pi = -1
        if pi < 0:
            # 区域批量（page = -1）：留痕里没有单块可删，改从撤销栈取这份噪声全量快照，
            # 否则会生成 "第 0 页" 的空撤销，整本的标记其实没回来
            st = load_undo(file_id)
            hit = None
            for i in range(len(st["stack"]) - 1, -1, -1):
                it = st["stack"][i]
                if it.get("kind") != "noise":
                    continue
                nz = (it.get("before") or {}).get("noise")
                if not isinstance(nz, dict):
                    continue
                if "按区域" not in str(it.get("desc") or ""):
                    continue
                if str(it.get("ts") or "") < str(rec.get("t") or ""):
                    continue
                hit = (i, it, nz)
                break
            if not hit:
                return jsonify({"error": "这条区域操作的快照已被后续改动顶掉，请用顶部「撤销」按钮"}), 400
            i, it, nz = hit
            noise = dict(nz)
            st["stack"].pop(i)                 # 这份快照用掉了，别让「撤销」再吃一遍
            _wjson(file_id, "undo.json", st)
            _wjson(file_id, "noise.json", noise)
            undo_push(file_id, "hist_undo", "留痕撤销 · %s" % (it.get("desc") or "区域噪声"),
                      before={"noise": before_noise}, after={"noise": dict(noise)})
            return jsonify({"ok": True, "kind": kind,
                            "restored": len(before_noise) - len(noise)})
        noise.pop("%s:%s" % (pi, rec.get("bid")), None)
        _wjson(file_id, "noise.json", noise)
        undo_push(file_id, "hist_undo", "留痕撤销 · 取消噪声 · 第 %d 页" % (pi + 1),
                  before={"noise": before_noise}, after={"noise": dict(noise)})
        return jsonify({"ok": True, "kind": kind})
    if kind == "reparse":
        return jsonify({"error": "单页重识别无法从留痕撤销，请用顶部「撤销」按钮"}), 400
    # correct / table：恢复块文本 + 同步 markdown
    try:
        pg = data["pages"][int(page)]
    except Exception:
        return jsonify({"error": "页码无效"}), 400
    snap_before = res_snap(data, [int(page)])
    before, after = rec.get("before") or "", rec.get("after") or ""
    tgt = None
    for b in pg["blocks"]:
        if str(b.get("id")) == str(rec.get("bid")):
            tgt = b
            break
    if tgt is None:
        return jsonify({"error": "该块已不存在（可能重新识别过）"}), 400
    md = pg.get("markdown") or ""
    tgt["content"] = before
    tgt["html"] = render_html(before, file_id)
    if after and md.count(after) == 1:
        pg["markdown"] = md.replace(after, before, 1)
    pg["edited"] = True
    data["markdown"] = "\n\n".join(x["markdown"] for x in data["pages"])
    write_result(file_id, data)
    REVIEW_CACHE.pop(file_id, None)
    undo_push(file_id, "hist_undo", "留痕撤销 · 第 %d 页" % (int(page) + 1),
              before={"res": snap_before}, after={"res": res_snap(data, [int(page)])})
    return jsonify({"ok": True, "kind": kind, "content": before})


# ---------------------------------------------------------------- 术语 / 人名库
TERMS_PATH = WEB / "terms.json"

try:
    from opencc import OpenCC
    _cc_s2t, _cc_t2s = OpenCC("s2t"), OpenCC("t2s")
except Exception:  # 没装也不影响其它功能，只是不做简繁互通
    _cc_s2t = _cc_t2s = None

LAT_SPLIT = re.compile(r"[\s\-‐‑‒–—―_.·'’，,]+")
LAT_SEP = r"[\s\-‐‑‒–—―_.·'’，,]{0,2}"


def _zh(s, target):
    """简体 / 繁体互转。target 为 zh-hant / zh-tw 时转繁，其余转简。"""
    cc = _cc_s2t if str(target).lower() in ("zh-hant", "zh-tw", "hant", "tw") else _cc_t2s
    if cc is None:
        return s
    try:
        return cc.convert(s)
    except Exception:
        return s


def term_forms(term):
    """把一个术语展开成书上可能出现的写法。
    · 中文（含 CJK）：同时给出简体、繁体两种写法，输入哪一种都能命中另一种。
    · 拉丁文：拆词后用「任意空格 / 连字符 / 大小写 / 连写」的柔性正则去匹配，
      所以输入 xia pu 能命中 xiapu、xia-pu、xia -pu、Xia Pu、XIA-PU。
    返回 (精确写法列表, 柔性正则模式或 None)。
    """
    t = str(term).strip()
    if not t:
        return [], None
    if re.search("[" + CJK + "]", t):
        forms = []
        for f in (t, _zh(t, "zh-hant"), _zh(t, "zh-hans")):
            f = (f or "").strip()
            if f and f not in forms:
                forms.append(f)
        return forms, None
    if re.search(r"[A-Za-z]", t):
        parts = [x for x in LAT_SPLIT.split(t) if x]
        if parts:
            body = LAT_SEP.join(re.escape(x) for x in parts)
            return [], r"(?<![A-Za-z])" + body + r"(?![A-Za-z])"
    return [t], None


def term_pats(term):
    """把一个术语翻成「前端能直接用的正则片段」：中文给出简繁各一种写法（精确子串），
    拉丁文给出空格/连字符/大小写都吃的柔性模式。返回模式字符串列表。"""
    forms, lat = term_forms(term)
    out = []
    if lat:
        out.append(lat)
    for f in forms:
        f = str(f or "").strip()
        if len(f) >= 2:
            out.append(re.escape(f))
    return out


def load_terms():
    try:
        if TERMS_PATH.exists():
            t = json.loads(TERMS_PATH.read_text(encoding="utf-8")) or {}
            return {"names": t.get("names") or [], "rules": t.get("rules") or []}
    except Exception:
        pass
    return {"names": [], "rules": []}


def save_terms(t):
    TERMS_PATH.write_text(json.dumps(t, ensure_ascii=False, indent=2), encoding="utf-8")


@app.get("/api/terms")
def api_terms_get():
    return jsonify(load_terms())


@app.get("/api/terms/words")
def api_terms_words():
    """把「术语/人名库」和「术语库」（双语 + 只有英文的单语）里的词合起来，
    供解析结果里加粗命中用。words 给人看，pats 是前端直接编译成一条正则的片段：
    中文含简繁两种写法，英文吃不区分大小写、空格/连字符互换的写法。"""
    words, pats = [], []
    t = load_terms() or {}
    for n in t.get("names") or []:
        v = str(n.get("en") or "").strip() if isinstance(n, dict) else str(n).strip()
        if v:
            words.append(v)
            pats.extend(term_pats(v))
    gl = load_glossary()
    for e in gl.get("entries") or []:
        if e.get("zh"):
            words.append(str(e["zh"]).strip())
            pats.extend(term_pats(e["zh"]))
        for v in e.get("en") or []:
            v = str(v).strip()
            if v:
                words.append(v)
                pats.extend(term_pats(v))
    for v in gl.get("en_only") or []:            # 只有英文的单语术语：照样在正文里加粗
        v = str(v).strip()
        if v:
            words.append(v)
            pats.extend(term_pats(v))

    seen, out = set(), []
    for w in words:
        k = w.lower()
        if len(w) < 2 or k in seen:
            continue
        seen.add(k)
        out.append(w)
    out.sort(key=lambda x: -len(x))

    ps, outp = set(), []
    for p in pats:
        p = str(p or "").strip()
        if not p or p in ps:
            continue
        ps.add(p)
        outp.append(p)
    return jsonify({"words": out, "pats": outp, "en_only": len(gl.get("en_only") or []),
                    "count": len(out)})


@app.post("/api/terms")
def api_terms_set():
    body = request.get_json(force=True, silent=True) or {}
    names = [str(x).strip() for x in (body.get("names") or []) if str(x).strip()]
    rules = []
    for r in body.get("rules") or []:
        a = str(r.get("from") or "").strip()
        b = str(r.get("to") or "").strip()
        if a and b:
            rules.append({"from": a, "to": b})
    save_terms({"names": names, "rules": rules})
    return jsonify({"ok": True, "names": len(names), "rules": len(rules)})


@app.post("/api/terms/scan/<file_id>")
def api_terms_scan(file_id):
    """扫描全书：术语命中次数 + 实际命中的各种写法 + 疑似被截断/错写的变体。

    · 中文相同词的不同简繁写法会合并计数（输入简体也能找到繁体正文里的写法）；
    · 英文按「空格 / 连字符 / 大小写 / 连写」柔性匹配，并回显每种实际写法。
    """
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    body = request.get_json(force=True, silent=True) or {}
    terms = body.get("names")
    if not terms:
        terms = load_terms().get("names") or []
    md = "\n\n".join((p.get("markdown") or "") for p in data["pages"])
    out = []
    for t in terms:
        t = str(t).strip()
        if not t:
            continue
        forms, pat = term_forms(t)
        echo, cnt = [], 0
        if pat:
            rx = re.compile(pat, re.I)
            tally = {}
            for m in rx.finditer(md):
                s = m.group(0)
                tally[s] = tally.get(s, 0) + 1
                cnt += 1
            echo = [{"text": k, "count": v, "same": _norm_lat(k) == _norm_lat(t)}
                    for k, v in tally.items()]
        else:
            for f in forms:
                c = md.count(f)
                if c:
                    echo.append({"text": f, "count": c, "same": f == t})
                cnt += c
        echo.sort(key=lambda x: -x["count"])
        variants = []
        if re.search("[" + CJK + "]", t) and len(t) >= 3:
            seen = set()
            for i in range(1, len(t) - 1):
                for v in (t[:len(t) - i], t[i:]):
                    if len(v) < 2 or v in seen or v == t:
                        continue
                    seen.add(v)
                    c = md.count(v)
                    if c > cnt:
                        variants.append({"text": v, "count": c})
            variants.sort(key=lambda x: -x["count"])
        out.append({"term": t, "count": cnt, "echo": echo[:6],
                    "variants": variants[:4], "missing": cnt == 0})
    out.sort(key=lambda x: (-x["count"], x["term"]))
    return jsonify({"items": out, "chars": len(md)})


def _norm_lat(s):
    return re.sub(r"[^a-z0-9]", "", str(s).lower())


# ---------------------------------------------------------------- 双语术语表
# 结构：{"entries": [{"zh": "霞浦", "en": ["Xiapu", "Hsia-pu"], "note": ""}]}
# 中文打头、英文变体跟在后面；一人多名时把各种写法都放进 en 列表即可。
GLOSSARY_PATH = WEB / "glossary.json"


def _norm_zh(s):
    """中文归一：去空白标点、转简体，用来判重。"""
    t = _zh(re.sub(r"\s+", "", str(s or "")), "zh-hans")
    return re.sub(r"[，,。.、；;：:！!？?（）()《》〈〉【】\[\]“”‘’\"']", "", t)


def _gl_ens(e):
    """一条术语的英文写法列表：兼容列表 / 字符串（"A, B"） / 空。"""
    raw = e.get("en")
    if isinstance(raw, str):
        raw = re.split(r"[;,|，；、／/]+", raw)
    out = []
    for v in raw or []:
        v = str(v).strip()
        if v:
            out.append(v)
    return out


def merge_en_only(vals):
    """只有英文、没有中文名的单语术语：归一化去重。"""
    out, seen = [], set()
    for v in vals or []:
        v = str(v).strip()
        nv = _norm_lat(v)
        if not v or not nv or nv in seen:
            continue
        seen.add(nv)
        out.append(v)
    return out


def load_glossary():
    """术语库。
    · entries  ：双语（中文＋英文变体），参与译文里的术语对照；
    · en_only  ：只有英文的单语术语，只用于正文里加粗/提示，不改译文。
    """
    out, en_only = [], []
    try:
        if GLOSSARY_PATH.exists():
            d = json.loads(GLOSSARY_PATH.read_text(encoding="utf-8")) or {}
            for e in d.get("entries") or []:
                zh = str(e.get("zh") or "").strip()
                ens, seen = [], set()
                for v in _gl_ens(e):
                    nv = _norm_lat(v)
                    if v and nv and nv not in seen:
                        seen.add(nv)
                        ens.append(v)
                if not zh:
                    en_only = merge_en_only(en_only + ens)   # 老文件里如果有「只有英文」的条目，收进来
                    continue
                out.append({"zh": zh, "en": ens, "note": str(e.get("note") or "")})
            en_only = merge_en_only(en_only + list(d.get("en_only") or []))
    except Exception:
        pass
    return {"entries": out, "en_only": en_only}


def save_glossary(g):
    GLOSSARY_PATH.write_text(json.dumps(g, ensure_ascii=False, indent=2), encoding="utf-8")


def glossary_merge(entries):
    """合并去重。同一个中文只留一条，英文变体按归一化去重；
    同一英文变体被两个中文占用时记一条冲突，保留先出现的那个。"""
    out, by_zh, owner, conflicts = [], {}, {}, []
    for e in entries or []:
        zh = str(e.get("zh") or "").strip()
        k = _norm_zh(zh)
        if not zh or not k:
            continue
        if k not in by_zh:
            by_zh[k] = {"zh": zh, "en": [], "note": str(e.get("note") or "")}
            out.append(by_zh[k])
        item = by_zh[k]
        if e.get("note") and not item["note"]:
            item["note"] = str(e.get("note")).strip()
        for v in e.get("en") or []:
            v = str(v).strip()
            nv = _norm_lat(v)
            if not v or not nv:
                continue
            if nv in owner and owner[nv] != k:
                conflicts.append({"en": v, "zh": zh, "owner": by_zh[owner[nv]]["zh"]})
                continue
            owner[nv] = k
            if nv not in {_norm_lat(x) for x in item["en"]}:
                item["en"].append(v)
    return out, conflicts


def glossary_text_index(entries=None):
    """英文归一写法 → (中文, 原始写法)。"""
    if entries is None:
        entries = load_glossary().get("entries") or []
    idx = {}
    for e in entries:
        for v in e.get("en") or []:
            nv = _norm_lat(v)
            if nv and (nv not in idx or len(v) > len(idx[nv][1])):
                idx[nv] = (e["zh"], v)
    return idx


def glossary_hits(text, entries=None):
    """在文本里找术语命中。中文直接子串（简繁互通），英文按「空格/连字符/大小写」柔性匹配。"""
    if entries is None:
        entries = load_glossary().get("entries") or []
    hits, seen = [], set()
    for e in entries:
        zh = e["zh"]
        forms = [zh]
        if re.search("[" + CJK + "]", zh):
            for f in (_zh(zh, "zh-hant"), _zh(zh, "zh-hans")):
                if f and f not in forms:
                    forms.append(f)
            if any(f and f in text for f in forms) and ("zh", zh) not in seen:
                seen.add(("zh", zh))
                hits.append({"kind": "zh", "zh": zh, "en": "", "forms": forms})
        for v in e.get("en") or []:
            parts = [x for x in LAT_SPLIT.split(v) if x]
            if not parts:
                continue
            pat = r"(?<![A-Za-z])" + LAT_SEP.join(re.escape(x) for x in parts) + r"(?![A-Za-z])"
            m = re.search(pat, text, re.I)
            if m and ("en", _norm_lat(m.group(0))) not in seen:
                seen.add(("en", _norm_lat(m.group(0))))
                hits.append({"kind": "en", "zh": zh, "en": m.group(0), "forms": forms})
    return hits


@app.get("/api/glossary")
def api_glossary_get():
    return jsonify(load_glossary())


@app.post("/api/glossary")
def api_glossary_set():
    """全量保存：前端把编辑后的整张表发上来，这里统一归一化去重。"""
    body = request.get_json(force=True, silent=True) or {}
    entries, conflicts = glossary_merge(body.get("entries") or [])
    en_only = merge_en_only(body.get("en_only") or [])
    save_glossary({"entries": entries, "en_only": en_only})
    return jsonify({"ok": True, "entries": entries, "en_only": en_only, "conflicts": conflicts})


@app.post("/api/name/skip")
def api_name_skip():
    """名词栏里点「忽略」：这个词以后不再当专名（不再套括号、不出现在清单里）。"""
    body = request.get_json(force=True, silent=True) or {}
    en = str(body.get("en") or "").strip()
    if not en:
        return jsonify({"error": "缺少英文写法"}), 400
    on = bool(body.get("skip", True))
    s = dict(DEFAULT_SETTINGS)
    s.update(load_settings() or {})
    cur = [str(x) for x in (s.get("name_skip") or []) if str(x or "").strip()]
    low = en.lower()
    cur = [x for x in cur if x.lower() != low]
    if on:
        cur.append(en)
    s["name_skip"] = cur
    save_settings(s)
    return jsonify({"ok": True, "name_skip": cur})


@app.post("/api/glossary/add")
def api_glossary_add():
    """加一条：中文 + 英文变体（逗号、分号、竖线、斜线分隔都行）。中文已存在就并入。
    中文名留空、只填英文写法时，按「单语术语」存进 en_only：正文里照样加粗，但不改译文。"""
    body = request.get_json(force=True, silent=True) or {}
    zh = str(body.get("zh") or "").strip()
    raw = body.get("en")
    if isinstance(raw, list):
        ens = [str(x).strip() for x in raw]
    else:
        ens = [x.strip() for x in re.split(r"[;,|，；、／/]+", str(raw or ""))]
    ens = [x for x in ens if x]
    if not zh and not ens:
        return jsonify({"error": "中文名和英文写法至少填一个"}), 400
    cur = load_glossary()
    en_only = cur.get("en_only") or []
    conflicts = []
    if zh:
        entries, conflicts = glossary_merge(
            (cur.get("entries") or []) + [{"zh": zh, "en": ens, "note": str(body.get("note") or "")}])
    else:
        entries = cur.get("entries") or []
        en_only = merge_en_only(en_only + ens)
    save_glossary({"entries": entries, "en_only": en_only})
    return jsonify({"ok": True, "entries": entries, "en_only": en_only,
                    "en_only_added": (not zh), "conflicts": conflicts})


@app.post("/api/glossary/delete")
def api_glossary_delete():
    """删一条：传 zh 删双语条目；传 en 删「只有英文」的单语条目。"""
    body = request.get_json(force=True, silent=True) or {}
    zh = _norm_zh(body.get("zh") or "")
    en = str(body.get("en") or "").strip()
    if not zh and not en:
        return jsonify({"error": "要删哪一条？"}), 400
    cur = load_glossary()
    entries = cur.get("entries") or []
    en_only = cur.get("en_only") or []
    if zh:
        entries = [e for e in entries if _norm_zh(e["zh"]) != zh]
    if en:
        ne = _norm_lat(en)
        en_only = [v for v in en_only if _norm_lat(v) != ne]
    save_glossary({"entries": entries, "en_only": en_only})
    return jsonify({"ok": True, "entries": entries, "en_only": en_only})


# ------------------------------------------------ 待确认术语（翻译里冒出来、还没进术语库的）
# 数据来源：这本书「人工翻译过的块」译文里带的 terms / names（翻译引擎顺手抽出来的
# 术语与专名）。术语库里已经有了的不再列；用户点过「排除」的也不再列（term_skip.json）。
TERM_SKIP_PATH = WEB / "term_skip.json"


def load_term_skip():
    try:
        d = json.loads(TERM_SKIP_PATH.read_text(encoding="utf-8")) or {}
    except Exception:
        return {"items": []}
    if isinstance(d, list):
        return {"items": [str(x) for x in d]}
    return {"items": [str(x) for x in (d.get("items") or [])]}


def save_term_skip(d):
    TERM_SKIP_PATH.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def _term_key_skip(zh, en):
    ne = _norm_lat(en)
    return ("en:" + ne) if ne else ("zh:" + _norm_zh(zh))


def _term_pending(fid):
    """这本书人工译过的块里出现过、术语库还没收录的术语/专名（按英文写法合并计数）。"""
    if not fid:
        return []
    d = resdir(fid) / "translate"
    if not d.is_dir():
        return []
    gl = load_glossary()
    gl_en = glossary_text_index(gl.get("entries") or [])
    gl_zh = {_norm_zh(e.get("zh")) for e in (gl.get("entries") or [])}
    gl_solo = {_norm_lat(v) for v in (gl.get("en_only") or [])}
    skip = set(load_term_skip().get("items") or [])
    out = {}
    try:
        files = [p for p in d.iterdir()
                 if p.name.startswith("p") and re.search(r"_v\d+\.json$", p.name)]
    except Exception:
        return []
    for p in files:
        try:
            j = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if j.get("auto"):                      # 导出时批量翻的不算：那是机器顺手翻的
            continue
        try:
            pg, bid = int(j.get("page") or 0), str(j.get("block") or "")
        except Exception:
            continue
        zh_all = str(j.get("zh") or "")
        cand = []
        for t in (j.get("terms") or []):
            cand.append(("term", t))
        for n in (j.get("names") or []):
            cand.append(("name", n))
        for kind, t in cand:
            zh = str((t or {}).get("zh") or "").strip()
            en = str((t or {}).get("en") or "").strip()
            if not zh or not en:
                continue
            ne, nz = _norm_lat(en), _norm_zh(zh)
            if not ne:
                continue
            if ne in gl_en or ne in gl_solo:    # 库里已有这个英文写法（或同名单语条目）
                continue
            if nz and nz in gl_zh:              # 或者已有同名中文条目（换了英文写法）
                continue
            if _term_key_skip(zh, en) in skip:
                continue
            k = "en:" + ne
            it = out.get(k)
            if not it:
                it = out[k] = {"key": k, "zh": zh, "en": en, "count": 0,
                               "pages": [], "hits": [], "kind": kind}
            it["count"] += 1
            if pg not in it["pages"]:
                it["pages"].append(pg)
            if len(it["hits"]) < 3 and zh_all:
                it["hits"].append({"page": pg, "bid": bid, "zh": zh_all[:120]})
            if len(zh) > len(it["zh"]):          # 同一英文写法有多种中文译名：留更完整的
                it["zh"] = zh
    res = list(out.values())
    res.sort(key=lambda x: (-x["count"], x["en"].lower()))
    for it in res:
        it["pages"].sort()
        it["where"] = "、".join("P%d" % (p + 1) for p in it["pages"][:4]) \
            + ("…" if len(it["pages"]) > 4 else "")
    return res


@app.get("/api/terms/pending")
def api_terms_pending():
    fid = str(request.args.get("file") or "")
    if not fid or not result_path(fid).exists():
        return jsonify({"items": [], "total": 0})
    items = _term_pending(fid)
    if request.args.get("count"):
        return jsonify({"total": len(items)})
    return jsonify({"items": items, "total": len(items)})


@app.post("/api/terms/pending/add")
def api_term_pending_add():
    """入库：中文名（可改）+ 英文写法 → 写进术语库；同名条目会合并英文变体。"""
    body = request.get_json(force=True, silent=True) or {}
    zh = str(body.get("zh") or "").strip()
    en = str(body.get("en") or "").strip()
    if not zh or not en:
        return jsonify({"error": "中文名和英文写法都要有"}), 400
    cur = load_glossary()
    old_zh = str(body.get("old_zh") or "").strip()
    entries = cur.get("entries") or []
    if old_zh and _norm_zh(old_zh) != _norm_zh(zh):
        # 同一条术语改了中文名：先把原来那条（old_zh）摘掉，再按新名字入库，
        # 否则「同一英文写法被两个中文占用」会判成冲突，白改一场。
        entries = [e for e in entries if _norm_zh(e.get("zh")) != _norm_zh(old_zh)]
    entries, conflicts = glossary_merge(
        entries + [{"zh": zh, "en": [en], "note": str(body.get("note") or "")}])
    en_only = [v for v in (cur.get("en_only") or []) if _norm_lat(v) != _norm_lat(en)]
    save_glossary({"entries": entries, "en_only": en_only})
    own = [c for c in conflicts if _norm_lat(c.get("en")) == _norm_lat(en)]
    return jsonify({"ok": True, "zh": zh, "en": en, "conflicts": conflicts,
                    "conflict": own[0] if own else None})


@app.post("/api/terms/pending/skip")
def api_term_pending_skip():
    """排除：这个词以后不再进待确认清单（术语库不动）。"""
    body = request.get_json(force=True, silent=True) or {}
    zh = str(body.get("zh") or "").strip()
    en = str(body.get("en") or "").strip()
    if not zh and not en:
        return jsonify({"error": "要排除哪一条？"}), 400
    on = bool(body.get("skip", True))
    d = load_term_skip()
    cur = set(d.get("items") or [])
    k = _term_key_skip(zh, en)
    if on:
        cur.add(k)
    else:
        cur.discard(k)
    save_term_skip({"items": sorted(cur)})
    return jsonify({"ok": True, "total": len(cur)})


# ---------------------------------------------------- 术语入库后同步旧译文
def _tr_cache_files(fid):
    d = resdir(fid) / "translate"
    if not d.is_dir():
        return []
    return [p for p in d.iterdir() if p.suffix == ".json" and p.name.startswith("p")]


def _term_res(ens):
    """术语英文变体 → 正则：空格和连字符可互换，两边不能贴着别的字母（Fuh-kien / Fuh Kien / FUHKIEN？不合并）。"""
    out = []
    for x in ens or []:
        x = str(x or "").strip()
        parts = [re.escape(t) for t in re.split(r"[\s\-]+", x) if t]
        if not parts:
            continue
        out.append(re.compile(r"(?<![A-Za-z])" + r"[\s\-]*".join(parts) + r"(?![A-Za-z])", re.I))
    return out


def _trsync_hits(fid, ens, manual_only=False):
    """这本书里「已有译文、且原文命中该术语」的块：[(page, bid, auto, [旧缓存文件])]
    manual_only=True 时只算「人工点过翻译」的块（导出时批量翻的不算）。"""
    data = load_result(fid) or {}
    pages = data.get("pages") or []
    res = _term_res(ens)
    if not res:
        return []
    groups = {}
    for p in _tr_cache_files(fid):
        try:
            j = json.loads(p.read_text(encoding="utf-8"))
            pg = int(j.get("page"))
            bid = str(j.get("block"))
        except Exception:
            continue
        g = groups.setdefault((pg, bid), {"files": [], "auto": True})
        g["files"].append(p)
        if not j.get("auto"):
            g["auto"] = False
    hits = []
    for (pg, bid), g in groups.items():
        if manual_only and g["auto"]:
            continue
        if pg < 0 or pg >= len(pages):
            continue
        blk = next((b for b in (pages[pg].get("blocks") or []) if str(b.get("id")) == bid), None)
        text = str((blk or {}).get("content") or "")
        if not text:
            continue
        if any(r.search(text) for r in res):
            hits.append((pg, bid, g["auto"], g["files"]))
    hits.sort(key=lambda x: (x[0], x[1]))
    return hits


def _trstale_hits(fid):
    """这本书里「已经有译文、但译的不是最新术语」的块：[(page, bid, auto, [缓存文件])]。
    人工点译的、全文翻译 / 自动翻译出来的都算 —— 术语改了就该处处生效。"""
    data = load_result(fid) or {}
    pages = data.get("pages") or []
    if not pages:
        return []
    cfg = _tr_cfg()
    xlmap = _tr_xl_map(fid)
    groups = {}
    for p in _tr_cache_files(fid):
        try:
            j = json.loads(p.read_text(encoding="utf-8"))
            pg = int(j.get("page"))
            bid = str(j.get("block"))
        except Exception:
            continue
        g = groups.setdefault((pg, bid), {"files": [], "auto": True, "tks": []})
        g["files"].append(p)
        g["tks"].append(str(j.get("tk") or ""))
        if not j.get("auto"):
            g["auto"] = False
    hits = []
    for (pg, bid), g in groups.items():
        if pg < 0 or pg >= len(pages):
            continue
        if (pg, bid) in xlmap:
            continue                 # 跨页块按拼好的整句算指纹，别误判成过期
        blk = next((b for b in (pages[pg].get("blocks") or []) if str(b.get("id")) == bid), None)
        text = str((blk or {}).get("content") or "").strip()
        if not text or not _tr_need(text):
            continue
        try:
            if not glossary_hits(text):
                continue             # 原文里没有术语，改术语跟它无关，别白花钱重译
        except Exception:
            pass
        if _tr_tkey(text, cfg) in g["tks"]:
            continue                 # 已经有一份是按最新术语译的
        hits.append((pg, bid, g["auto"], g["files"]))
    hits.sort(key=lambda x: (x[0], x[1]))
    return hits


def _trstale_targets():
    """全库扫：哪些文档里有「没跟上最新术语库」的已译段落。"""
    out = []
    for it in reversed(load_index()):
        fid = str(it.get("id") or "")
        if not fid:
            continue
        try:
            if not load_result(fid):
                continue
        except Exception:
            continue
        try:
            hits = _trstale_hits(fid)
        except Exception:
            hits = []
        if hits:
            out.append({"file": fid, "name": str(it.get("name") or fid),
                        "total": len(hits), "hits": hits})
    return out


def _trsync_worker(jid, fid, hits, zh):
    j = JOBS.get(jid)
    if not j:
        return
    cfg = _tr_cfg()
    ok = fail = 0
    try:
        for i, (pg, bid, auto, files) in enumerate(hits, 1):
            _job_check(j, "P%d" % (pg + 1))
            j["phase"] = "P%d · 第 %d/%d 条" % (pg + 1, i, len(hits))
            data = load_result(fid) or {}
            pages = data.get("pages") or []
            blk = next((b for b in (pages[pg].get("blocks") or []) if str(b.get("id")) == bid), None)
            text = str((blk or {}).get("content") or "").strip()
            if not text:
                fail += 1
                j["done"] = i
                continue
            # 用 _tr_one 重译：跨页同段要拼整句、缓存要落在两页共用的那一格，
            # 自己另写一份的话，界面读的是槽位那份，等于白翻（还会留一个重复缓存）。
            try:
                out = _tr_one(fid, pg, bid, cfg, data=data, force=True,
                              auto=auto, extra={"synced": zh})
            except Exception as exc:
                fail += 1
                j["msg"] = str(exc)[:80]
                j["done"] = i
                continue
            if not isinstance(out, dict) or out.get("no_tr"):
                fail += 1
                j["done"] = i
                continue
            ok += 1
            j["done"] = i
        j["state"] = "done"
        j["phase"] = "同步完成"
        j["msg"] = "重译 %d 条，失败 %d 条" % (ok, fail)
    except JobCancelled as exc:
        j["state"] = "cancelled"
        j["phase"] = "已取消"
        j["msg"] = str(exc)
    except Exception as exc:
        j["state"] = "error"
        j["phase"] = "出错"
        j["error"] = str(exc)
    j["t1"] = time.time()


def _trsync_all_targets(ens, manual_only=False):
    """全库扫描：哪几本文档里有「已有译文、且原文命中该术语」的块。
    默认连「全文翻译」顺手翻出来的块一起算 —— 用户改术语就是要它在哪儿都生效。
    返回 [{"file","name","total","hits"}]，没有命中的文件不返回。"""
    out = []
    for it in reversed(load_index()):
        fid = str(it.get("id") or "")
        if not fid:
            continue
        try:
            if not load_result(fid):
                continue
        except Exception:
            continue
        try:
            hits = _trsync_hits(fid, ens, manual_only=manual_only)
        except Exception:
            hits = []
        if hits:
            out.append({"file": fid, "name": str(it.get("name") or fid),
                        "total": len(hits), "hits": hits})
    return out


def _trsync_all_worker(jid, targets, zh):
    """跨文档同步：只重译「人工点过翻译」且命中该术语的块。"""
    j = JOBS.get(jid)
    if not j:
        return
    cfg = _tr_cfg()
    ok = fail = done = 0
    total = int(j.get("total") or 0)
    try:
        for t in targets:
            fid = t["file"]
            nm = str(t.get("name") or fid)
            for (pg, bid, auto, files) in t["hits"]:
                _job_check(j, "%s P%d" % (nm, pg + 1))
                j["phase"] = "%s · 第 %d/%d 条" % (nm[:26], done + 1, total)
                data = load_result(fid) or {}
                pages = data.get("pages") or []
                blk = next((b for b in (pages[pg].get("blocks") or []) if str(b.get("id")) == bid), None)
                text = str((blk or {}).get("content") or "").strip()
                if not text:
                    fail += 1
                    done += 1
                    j["done"] = done
                    continue
                try:
                    out = _tr_one(fid, pg, bid, cfg, data=data, force=True,
                                  auto=auto, extra={"synced": zh})
                except Exception as exc:
                    fail += 1
                    done += 1
                    j["done"] = done
                    j["msg"] = str(exc)[:80]
                    continue
                if not isinstance(out, dict) or out.get("no_tr"):
                    fail += 1
                    done += 1
                    j["done"] = done
                    continue
                ok += 1
                done += 1
                j["done"] = done
        j["state"] = "done"
        j["phase"] = "同步完成"
        j["msg"] = "重译 %d 条，失败 %d 条" % (ok, fail)
    except JobCancelled as exc:
        j["state"] = "cancelled"
        j["phase"] = "已取消"
        j["msg"] = str(exc)
    except Exception as exc:
        j["state"] = "error"
        j["phase"] = "出错"
        j["error"] = str(exc)
    j["t1"] = time.time()


@app.post("/api/glossary/sync")
def api_glossary_sync():
    """术语入库/改动后：把命中该术语、且已经有译文的块重译一遍（术语重新生效）。
    scope=file（默认）只动 file 这一本；scope=all 扫全部文档，但只算「人工点过翻译」的块。
    dry=1 只报数量不动手。"""
    body = request.get_json(force=True, silent=True) or {}
    fid = str(body.get("file") or "")
    zh = str(body.get("zh") or "").strip()
    raw = body.get("en")
    ens = raw if isinstance(raw, list) else [x for x in re.split(r"[;,|，；、／/]+", str(raw or ""))]
    ens = [str(x).strip() for x in ens if str(x).strip()]
    # 改了英文写法、或者整条删掉：旧写法命中的段落也得算进来，
    # 不然它们会一直挂着带旧名字的译文（删术语时 zh 是空的，靠 old_en 定位）。
    raw_old = body.get("old_en")
    olds = raw_old if isinstance(raw_old, list) else [x for x in re.split(r"[;,|，；、／/]+", str(raw_old or ""))]
    for _x in olds:
        _x = str(_x).strip()
        if _x and _x not in ens:
            ens.append(_x)
    if not zh:
        zh = ens[0] if ens else ""
    # stale=1：不看具体某条术语，直接挑「没跟上当前术语库」的已译段落（校对中心的「命中更新的」）
    stale = bool(body.get("stale"))
    if not stale and not ens:
        return jsonify({"error": "缺 en"}), 400
    if str(body.get("scope") or "") == "all":
        targets = _trstale_targets() if stale else _trsync_all_targets(ens)
        total = sum(t["total"] for t in targets)
        if body.get("dry"):
            return jsonify({"ok": True, "total": total, "count": len(targets),
                            "files": [{"file": t["file"], "name": t["name"], "total": t["total"]}
                                      for t in targets]})
        if not total:
            return jsonify({"ok": True, "total": 0, "job": ""})
        jid = job_new("trsync", "同步术语译文（%d 个文档 · %d 条）" % (len(targets), total),
                      total=total)
        threading.Thread(target=_trsync_all_worker, args=(jid, targets, zh), daemon=True).start()
        return jsonify({"ok": True, "total": total, "count": len(targets), "job": jid})
    if not fid:
        return jsonify({"error": "缺 file"}), 400
    if not load_result(fid):
        return jsonify({"error": "尚无结果"}), 404
    hits = _trstale_hits(fid) if stale else _trsync_hits(fid, ens)
    if body.get("dry"):
        return jsonify({"ok": True, "total": len(hits),
                        "items": [{"page": p, "block": b} for p, b, _a, _f in hits]})
    if not hits:
        return jsonify({"ok": True, "total": 0, "job": ""})
    jid = job_new("trsync", "同步术语译文（%d 条）" % len(hits), total=len(hits))
    threading.Thread(target=_trsync_worker, args=(jid, fid, hits, zh), daemon=True).start()
    return jsonify({"ok": True, "total": len(hits), "job": jid})


# ---------------------------------------------------------------- 翻译
TR_HF_DIR = WEB / "models" / "hf"
TR_LOCAL_NAME = "Helsinki-NLP/opus-mt-en-zh"
TR_LOCAL_REPO = "models--Helsinki-NLP--opus-mt-en-zh"
TR_LOCK = threading.Lock()
TR_LOCAL = {}
TR_PLACE = re.compile(r"\[\[(\d+)\]\]")
# 在线引擎会改写占位符（百度把 [[1]] 变成 [1]，甚至整个吞掉），所以：
# ① 掩码改用中文标点〔n〕，百度实测能原样保留；② 还原时放宽括号数量与种类
TR_TOK = re.compile(r"[\[〔【⟦]\s*\[?\s*(\d{1,3})\s*\]?\s*[\]〕】⟧]")
TR_ENGINE_NAMES = {"off": "关闭", "local": "本地小模型",
                   "hymt": "本地 Hy-MT3", "baidu": "百度翻译", "deepl": "DeepL",
                   "google": "Google 云翻译", "openai": "OpenAI 兼容"}
LOCAL_LIKE = ("local",)   # 本地小模型路线：不占位符、译后补双语

# ---------------------------------------------------------------- 本地 Hy-MT3
# 腾讯混元翻译模型（Apache-2.0），GGUF 量化 + 随包的 llama-server。
# 模型和 llama-server 都放在本文件夹里，整个 webui 目录拷走就能用，换盘符也不受影响。
HYMT_DIR = WEB / "models" / "hy-mt3"
HYMT_BIN = WEB / "llama" / "llama-server.exe"
HYMT_PORT = 18080
HYMT_MODELS = {
    "1.8b": {"file": "Hy-MT3-1.8B-Q4_K_M.gguf", "label": "1.8B（快）",
             "note": "约 1.3 GB · 快，够用", "bytes": 1348432160},
    "7b": {"file": "Hy-MT3-7B-Q8_0.gguf", "label": "7B（准）",
           "note": "约 8.7 GB · 慢一点，译文更准", "bytes": 8725748608},
}
HYMT_DEFAULT = "1.8b"
HYMT_STATE = {"proc": None, "key": None, "ready_at": 0.0}
HYMT_LOCK = threading.Lock()

# 模型不在包里的原因：体积太大（1.8B 1.3 GB / 7B 8.7 GB），单独下发。
# 用户点「预载到显存」发现缺文件时，前端会问要不要现下，这里就是下载源：
# 先走国内镜像（快），失败再回官方 HF。
HYMT_SOURCES = {
    "1.8b": ("tencent/Hy-MT3-1.8B-GGUF", "Hy-MT3-1.8B-Q4_K_M.gguf"),
    "7b": ("tencent/Hy-MT3-7B-GGUF", "Hy-MT3-7B-Q8_0.gguf"),
}
HYMT_MIRRORS = ("https://hf-mirror.com", "https://huggingface.co")
HYMT_DL = {"state": "idle", "model": "", "done": 0, "total": 0,
           "error": "", "url": "", "t0": 0.0, "mirror": ""}


def hymt_dl_info():
    """给前端看的下载进度：state = idle / running / done / error。"""
    d = dict(HYMT_DL)
    tot = int(d.get("total") or 0)
    done = int(d.get("done") or 0)
    d["percent"] = 100 if d.get("state") == "done" else (int(min(99, done * 100.0 / tot)) if tot else 0)
    d["mb_done"] = round(done / 1048576.0, 1)
    d["mb_total"] = round(tot / 1048576.0, 1)
    if d.get("t0") and d.get("state") == "running":
        el = max(0.5, time.time() - d["t0"])
        d["speed"] = round(done / 1048576.0 / el, 2)
    d.pop("t0", None)
    return d


def _hymt_download_worker(key):
    it = HYMT_MODELS.get(key) or {}
    repo, fname = HYMT_SOURCES.get(key, ("", it.get("file") or ""))
    if not repo or not fname:
        HYMT_DL.update(state="error", error="这个模型没有配下载地址：" + str(key))
        return
    dst = HYMT_DIR / it["file"]
    tmp = dst.with_name(dst.name + ".part")
    try:
        import requests
        HYMT_DIR.mkdir(parents=True, exist_ok=True)
        last = ""
        for base in HYMT_MIRRORS:
            url = "%s/%s/resolve/main/%s" % (base.rstrip("/"), repo, fname)
            HYMT_DL.update(state="running", model=key, done=0, total=0,
                           error="", url=url, mirror=base, t0=time.time())
            try:
                with requests.get(url, stream=True, timeout=(15, 60),
                                  headers={"User-Agent": "PaddleOCR-VL-WebUI"}) as r:
                    if r.status_code != 200:
                        last = "%s 返回 HTTP %d" % (base, r.status_code)
                        continue
                    tot = int(r.headers.get("Content-Length") or 0)
                    HYMT_DL["total"] = tot
                    done = 0
                    with tmp.open("wb") as fh:
                        for blk in r.iter_content(chunk_size=1048576):
                            if blk:
                                fh.write(blk)
                                done += len(blk)
                                HYMT_DL["done"] = done
                got = tmp.stat().st_size
                if tot and got != tot:
                    last = "下载不完整（%d / %d 字节）" % (got, tot)
                    continue
                if got < 1024 * 1024:
                    last = "下回来的文件不对（只有 %d 字节）" % got
                    continue
                os.replace(tmp, dst)
                HYMT_DL.update(state="done", done=got, total=got, error="")
                print("[hymt] 模型已就位：%s（%d 字节）" % (dst, got))
                return
            except Exception as exc:
                last = "%s：%s" % (base, exc)
                continue
        HYMT_DL.update(state="error", error=(last or "下载失败，两个源都没通")[:300])
    except Exception as exc:
        HYMT_DL.update(state="error", error=str(exc)[:300])
    finally:
        try:
            if tmp.exists() and HYMT_DL.get("state") != "done":
                tmp.unlink()
        except Exception:
            pass

def hymt_ready(key=None):
    k = str(key or HYMT_DEFAULT).lower()
    it = HYMT_MODELS.get(k)
    try:
        return bool(it) and HYMT_BIN.exists() and (HYMT_DIR / it["file"]).exists()
    except Exception:
        return False


def hymt_models_info():
    out = []
    for k, it in HYMT_MODELS.items():
        out.append({"id": k, "label": it["label"], "note": it["note"], "ready": hymt_ready(k)})
    return out


def _hymt_port_busy():
    sk = socket.socket()
    sk.settimeout(0.3)
    try:
        sk.connect(("127.0.0.1", HYMT_PORT))
        return True
    except Exception:
        return False
    finally:
        try:
            sk.close()
        except Exception:
            pass


def _hymt_health(timeout=2.0):
    try:
        import requests
        r = requests.get("http://127.0.0.1:%d/health" % HYMT_PORT, timeout=timeout)
        return r.status_code == 200
    except Exception:
        return False


def _hymt_alive(key=None):
    p = HYMT_STATE.get("proc")
    if p is None or p.poll() is not None:
        return False
    if key and HYMT_STATE.get("key") != key:
        return False
    return _hymt_health(0.8)


def _hymt_kill(wait=6):
    p = HYMT_STATE.get("proc")
    if p is not None:
        try:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=wait)
                except Exception:
                    p.kill()
        except Exception:
            pass
    HYMT_STATE.update(proc=None, key=None, ready_at=0.0)


def _hymt_ngl():
    """给 llama-server 的 -ngl（把多少层模型层放到显卡上）。

    只有确认本机有能用的 NVIDIA 显卡（飞桨 CUDA 版认得到的显存 ≥ 6 GB）才上卡，
    否则一律 0（纯 CPU）。原因：llama.cpp 的 Vulkan 后端会去抢 AMD / Intel 核显，
    Zen4 APU（如 Radeon 780M）上加载模型时直接崩，日志里连一行报错都没有，
    停在「llama threadpool init」后面就没了。翻译用 1.8B 跑 CPU 完全够。
    想强制试显卡/CPU 可以用环境变量 POCR_HYMT_NGL 覆盖（0 或 99）。
    """
    try:
        force = os.environ.get("POCR_HYMT_NGL")
        if force is not None and str(force).strip() != "":
            return max(0, min(99, int(str(force).strip())))
    except Exception:
        pass
    try:
        gb = _gpu_total_gb()
    except Exception:
        gb = 0.0
    return 99 if gb >= 6.0 else 0


def _hymt_threads():
    """翻译线程数：留两个核给 WebUI 自己和系统，别把 8 核笔记本按满。"""
    try:
        n = os.cpu_count() or 4
    except Exception:
        n = 4
    return max(2, min(8, n - 2))


def _hymt_start(key, ngl=None):
    """起一个 llama-server（本机 127.0.0.1:18080），等它报 healthy 再返回。"""
    import subprocess as _sub
    it = HYMT_MODELS.get(str(key).lower())
    if not it:
        raise RuntimeError("未知的本地模型：" + str(key))
    if not HYMT_BIN.exists():
        raise RuntimeError("llama-server 不在位：" + str(HYMT_BIN))
    model = HYMT_DIR / it["file"]
    if not model.exists():
        raise RuntimeError("本地翻译模型不在位：" + str(model))
    _hymt_kill()
    for _ in range(12):                 # 上一个进程可能还没放开端口
        if not _hymt_port_busy():
            break
        time.sleep(0.4)
    flags = getattr(_sub, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    if ngl is None:
        ngl = _hymt_ngl()
    log = (WEB / "hymt_server.log").open("ab", buffering=0)
    cmd = [str(HYMT_BIN), "-m", str(model), "-c", "4096", "-ngl", str(int(ngl)),
           "-t", str(_hymt_threads()), "--host", "127.0.0.1", "--port", str(HYMT_PORT)]
    proc = _sub.Popen(cmd, cwd=str(HYMT_BIN.parent), stdout=log, stderr=log,
                      stdin=_sub.DEVNULL, creationflags=flags)
    HYMT_STATE.update(proc=proc, key=str(key).lower(), ready_at=0.0)
    log.close()
    t0 = time.time()
    while time.time() - t0 < 300:
        if proc.poll() is not None:
            # 显卡后端起不来（llama.cpp 的 Vulkan 会把 AMD / Intel 核显直接跑崩，
            # 进程秒退、日志里一行报错都没有）：退一步用纯 CPU 再来一次，
            # 别让人对着空白日志猜。只降级一次，避免来回重启。
            if int(ngl) > 0:
                try:
                    with (WEB / "hymt_server.log").open("a", encoding="utf-8") as fh:
                        fh.write("[hymt] -ngl %s 起不来（退出码 %s），改用纯 CPU 重试\n"
                                 % (ngl, proc.returncode))
                except Exception:
                    pass
                return _hymt_start(key, ngl=0)
            raise RuntimeError("本地模型启动失败，原因见 webui/hymt_server.log")
        if _hymt_health(1.0):
            HYMT_STATE["ready_at"] = time.time()
            return proc
        time.sleep(0.6)
    raise RuntimeError("本地模型 5 分钟没起来，原因见 webui/hymt_server.log")


def _hymt_ensure(key):
    """要用的模型没在跑就换过去（同一时间只留一个，免得两条吃满显存）。
    返回 True 表示这次真的挂了进程（前端提醒一句「模型已挂载」）。"""
    k = str(key or HYMT_DEFAULT).lower()
    if not hymt_ready(k):
        raise RuntimeError("本地 Hy-MT3 模型没装好：" + str(HYMT_DIR / HYMT_MODELS.get(k, {}).get("file", "")))
    with HYMT_LOCK:
        if _hymt_alive(k):
            return False
        _hymt_start(k)
        return True


def _tr_hymt(text, cfg):
    """本地 Hy-MT3：先把术语按官方「参考下面的翻译：A 翻译成 B」写进提示词，
    再送正文；正文里的专名已在上层换成〔n〕占位符，译完再还原，双保险。"""
    key = str(cfg.get("hymt_model") or HYMT_DEFAULT).lower()
    if _hymt_ensure(key):
        cfg["_hymt_mounted"] = True      # 首次挂载（含停止飞桨之后第一次翻译）
    import requests
    terms = [t for t in (cfg.get("_terms_hint") or []) if t and t[0] and t[1]][:40]
    head = ""
    if terms:
        head = "参考下面的翻译：\n" + "\n".join("%s 翻译成 %s" % (a, b) for a, b in terms) + "\n"
    body = head + "将以下文本翻译为 %s，注意只需要输出翻译后的结果，不要额外解释：\n" % tr_lang_name(cfg.get("to")) + str(text)
    r = requests.post("http://127.0.0.1:%d/v1/chat/completions" % HYMT_PORT,
                      json={"model": key, "temperature": 0, "top_p": 1,
                            "max_tokens": 2048, "stream": False,
                            "messages": [{"role": "system", "content": tr_prompt(cfg, "〔n〕")},
                                         {"role": "user", "content": body}]},
                      timeout=600)
    try:
        d = r.json()
    except Exception:
        raise RuntimeError("本地模型返回的不是 JSON（HTTP %s）" % r.status_code)
    try:
        return str(d["choices"][0]["message"]["content"] or "")
    except Exception:
        raise RuntimeError("本地模型返回异常：%s" % (str(d.get("error") or d)[:200]))


# ---------------------------------------------------------------- 翻译方向
# 一份统一的语言清单，各引擎再映射成自己的代码
TR_LANGS = [
    ("auto", "自动检测"),
    ("zh", "简体中文"), ("zh-TW", "繁体中文"),
    ("en", "英文"), ("ja", "日文"), ("ko", "韩文"),
    ("fr", "法文"), ("de", "德文"), ("es", "西班牙文"),
    ("ru", "俄文"), ("it", "意大利文"), ("pt", "葡萄牙文"),
]
TR_LANG_NAME = dict(TR_LANGS)
TR_LANG_KEYS = [k for k, _ in TR_LANGS]
TR_TARGETS = [k for k, _ in TR_LANGS if k != "auto"]
TR_CODES = {
    "baidu": {"auto": "auto", "zh": "zh", "zh-TW": "cht", "en": "en", "ja": "jp",
              "ko": "kor", "fr": "fra", "de": "de", "es": "spa", "ru": "ru",
              "it": "it", "pt": "pt"},
    "deepl": {"zh": "ZH", "zh-TW": "ZH-HANT", "en": "EN", "ja": "JA", "ko": "KO",
              "fr": "FR", "de": "DE", "es": "ES", "ru": "RU", "it": "IT", "pt": "PT"},
    "google": {"zh": "zh-CN", "zh-TW": "zh-TW", "en": "en", "ja": "ja", "ko": "ko",
               "fr": "fr", "de": "de", "es": "es", "ru": "ru", "it": "it", "pt": "pt"},
}


def tr_lang_code(engine, lang):
    """界面语言 → 该引擎的代码；DeepL / Google 的 auto 表示「不传源语言」。"""
    lang = str(lang or "").strip() or "auto"
    if engine in ("deepl", "google") and lang == "auto":
        return ""
    return (TR_CODES.get(engine) or {}).get(lang) or lang


def tr_lang_name(lang):
    return TR_LANG_NAME.get(str(lang or "zh"), "简体中文")


def tr_prompt(cfg, token_style="[[n]]"):
    """大模型类引擎（本地 Hy-MT3 / OpenAI 兼容）的系统提示词，方向跟着设置走。"""
    src_l = str(cfg.get("from") or "auto")
    tgt_l = str(cfg.get("to") or "zh")
    src_txt = "原文" if src_l == "auto" else tr_lang_name(src_l)
    tgt_txt = tr_lang_name(tgt_l)
    return ("你是专业译者，把%s译成%s。\n规则：\n"
            "1. 逐行翻译：输入几行就输出几行，行序一一对应，不要合并、拆分，不要加序号；\n"
            "2. 形如 %s 的占位符是专名，必须原样保留编号，不要翻译、不要改括号；\n"
            "3. 上面给出的译名必须照用；没给出的按通行译名，拿不准时音译；\n"
            "4. 只输出译文，不要解释，不要插空行。" % (src_txt, tgt_txt, token_style))


def _tr_lang_or(v, dflt, allow):
    v = str(v or "").strip()
    return v if v in allow else dflt


def _tr_cfg(settings=None):
    s = settings or load_settings()
    eng = str(s.get("translate_engine") or "off").lower()
    if eng in ("local", "nllb"):      # 老配置里存的本地引擎都已下线（opus 效果不行、NLLB 已移除）
        eng = "off"
    return {
        "engine": eng,
        "key": str(s.get("translate_key") or "").strip(),
        "bkey": str(s.get("translate_bkey") or "").strip(),
        "gkey": str(s.get("translate_gkey") or "").strip(),
        "appid": str(s.get("translate_appid") or "").strip(),
        "base": str(s.get("translate_base") or "").strip().rstrip("/"),
        "model": str(s.get("translate_model") or "").strip(),
        "hymt_model": str(s.get("hymt_model") or HYMT_DEFAULT).strip().lower(),
        "bilingual": bool(s.get("translate_bilingual", True)),
        "from": _tr_lang_or(s.get("tr_from"), "auto", TR_LANG_KEYS),
        "to": _tr_lang_or(s.get("tr_to"), "zh", TR_TARGETS),
        "to_is_zh": _tr_lang_or(s.get("tr_to"), "zh", TR_TARGETS) in ("zh", "zh-TW"),
    }


_ABBR = ("Dr.", "Mr.", "Mrs.", "Ms.", "Rev.", "Prof.", "St.", "No.", "Vol.",
         "pp.", "cf.", "i.e.", "e.g.", "etc.", "Jr.", "Sr.",
         "J.", "O.", "F.", "P.", "B.", "W.", "H.", "C.", "S.", "T.", "M.", "A.", "E.", "R.", "D.")


def split_sent(text, zh=False):
    """切句。英文按 . ! ? 后接空白（保护 Dr. / J. 这类缩写），中文按 。！？；。"""
    t = str(text or "").strip()
    if not t:
        return []
    if zh:
        parts = [x.strip() for x in re.split(r"(?<=[。！？；])", t) if x.strip()]
        return parts or [t]
    marks = {}
    for i, a in enumerate(_ABBR):
        key = "\x00%d\x00" % i
        if a in t:
            marks[key] = a
            t = t.replace(a, key)
    parts = [x.strip() for x in re.split(r"(?<=[.!?])\s+", t) if x.strip()]
    out = []
    for p in parts:
        for k, a in marks.items():
            p = p.replace(k, a)
        if p.strip():
            out.append(p.strip())
    return out or [str(text).strip()]


def align_pairs(src, dst):
    """把原文句与译文句配对。句数相同直接一一对应，否则按字符长度比例切分译文。"""
    src = list(src or [])
    dst = [x for x in (dst or []) if str(x).strip()]
    if not src:
        return []
    if len(src) == len(dst):
        return list(zip(src, dst))
    joined = "".join(dst)
    total = sum(len(s) for s in src) or 1
    out, pos = [], 0
    for i, s in enumerate(src):
        if i == len(src) - 1:
            cut = joined[pos:]
        else:
            share = max(1, int(round(len(joined) * len(s) / total)))
            cut = joined[pos:pos + share]
            pos += share
        out.append((s, cut or s))
    return out


def gloss_flex_pattern(v):
    """把英文写法转成柔性格：忽略大小写，字母之间允许 0-2 个空格/连字符/点，
    所以 Xiapu 能命中 Xiapu、Xia Pu、Xia-Pu、Xia -Pu。"""
    chars = [c for c in str(v or "") if c.isalnum()]
    if len(chars) < 4:
        parts = [x for x in LAT_SPLIT.split(str(v or "")) if x]
        if not parts:
            return None
        return r"(?<![A-Za-z])" + LAT_SEP.join(re.escape(x) for x in parts) + r"(?![A-Za-z])"
    return r"(?<![A-Za-z])" + LAT_SEP.join(re.escape(c) for c in chars) + r"(?![A-Za-z])"


def _tr_mask(text, entries=None):
    """把命中的英文专名换成 [[n]] 占位符，避免引擎把它们音译成别的字。
    长写法优先（J. O. Fraser 先于 Fraser），全篇替换，不只替第一个。"""
    if entries is None:
        entries = load_glossary().get("entries") or []
    variants = []
    for e in entries:
        for v in e.get("en") or []:
            if re.search(r"[A-Za-z]", str(v)):
                variants.append((str(v), e["zh"]))
    variants.sort(key=lambda x: -len(x[0]))
    table, n, out = {}, 0, str(text)
    for v, zh in variants:
        pat = gloss_flex_pattern(v)
        if not pat:
            continue

        def _sub(m, zh=zh):
            nonlocal n
            n += 1
            table[n] = {"zh": zh, "en": m.group(0)}
            return "〔%d〕" % n

        out = re.sub(pat, _sub, out, flags=re.I)
    return out, table


def _tr_unmask(text, table, bilingual):
    """还原占位符。在线引擎常把 [[1]] 吐成 [1] / [1]] / 【1】，所以这里容忍括号数量错乱，
    只认「数字在表里」的那种，避免误伤正文里的普通数字。"""
    def _sub(m):
        try:
            idx = int(m.group(1))
        except Exception:
            return m.group(0)
        it = table.get(idx)
        if not it:
            return m.group(0)
        return "%s（%s）" % (it["zh"], it["en"]) if bilingual else it["zh"]
    res = TR_TOK.sub(_sub, str(text))
    # 占位符挤在逗号/括号旁时，百度会把紧邻的 THE / A 留在中文里（「，THE 怒江」），擦掉
    res = re.sub(r"\b(?:THE|The|the|AN|An|an|A|a)\s*(?=[" + CJK + r"])", "", res)
    return res


def _tr_engine_call(text, cfg):
    """按引擎发一次请求（在线引擎共用，单句补救也走这里）。"""
    e = cfg["engine"]
    if e == "local":
        return _tr_local(text)
    if e == "hymt":
        return _tr_hymt(text, cfg)
    if e == "baidu":
        return _tr_baidu(text, cfg)
    if e == "deepl":
        return _tr_deepl(text, cfg)
    if e == "google":
        return _tr_google(text, cfg)
    if e == "openai":
        return _tr_openai(text, cfg)
    raise RuntimeError("未知翻译引擎：" + str(e))


def _tr_term_in(zh, it):
    z = str(it.get("zh") or "")
    if z and z in str(zh):
        return True
    en = str(it.get("en") or "")
    if en:
        pat = gloss_flex_pattern(en)
        if pat and re.search(pat, str(zh), re.I):
            return True
    return False


EN_COMMON_PATH = WEB / "data" / "en_words.txt"
_EN_COMMON = None


def _en_common():
    """英文词表（370k 常用/词典词），用来把普通词从「专名候选」里筛掉。
    宁可漏掉几个本来就是英文词的专名（在名词栏点一下「入库」即可），
    也不要把 slender / steeply 这类普通词套上括号。"""
    global _EN_COMMON
    if _EN_COMMON is None:
        s = set()
        try:
            for w in EN_COMMON_PATH.read_text(encoding="utf-8", errors="ignore").split():
                w = w.strip().lower()
                if w:
                    s.add(w)
        except Exception:
            pass
        _EN_COMMON = s
    return _EN_COMMON


def _en_word_known(word):
    common = _en_common()
    x = re.sub(r"[^A-Za-z']", "", str(word or "")).lower()
    if not x:
        return True
    if x in common or (x.endswith("'s") and x[:-2] in common):
        return True
    for suf in ("s", "es", "ed", "d", "ing", "ly", "er", "est", "y", "al", "ian"):
        if len(x) > len(suf) + 2 and x.endswith(suf) and x[:-len(suf)] in common:
            return True
    return False


def _name_skip_set():
    """用户点过「忽略」的词，不再当专名（存 settings 里，跨文件共用）。"""
    try:
        raw = load_settings().get("name_skip") or []
    except Exception:
        raw = []
    return {str(x).strip().lower() for x in raw if str(x or "").strip()}


def _name_candidates(text, limit=12):
    """从（已掩码的）原文里挑出可能的人名 / 地名 / 机构名，用于译文里补「中文（原名）」。
    偏保守：称谓后的名字（哪怕在词典里）、逗号成对的地名、以及词表里没有的短专名（CIM / KRAEZER）。"""
    t = str(text or "")
    out, seen = [], set()
    skip = _name_skip_set()

    def add(raw, force=False):
        raw = re.sub(r"\s+", " ", str(raw or "")).strip(" .,;:()[]\"'“”")
        letters = re.sub(r"[^A-Za-z]", "", raw)
        if len(letters) < 3 or len(letters) > 40 or len(raw.split()) > 4:
            return
        key = letters.lower()
        if key in seen or key in skip or raw.lower() in skip:
            return
        if not force and all(_en_word_known(x) for x in raw.split()):
            return
        seen.add(key)
        out.append(raw)

    # ① Mr. Fraser 这类：称谓后面的一定是名字
    for m in re.finditer(r"\b(?:Mr|Mrs|Miss|Dr|Rev|Prof|Sir|Lady)\.?\s+"
                         r"([A-Z][A-Za-z'’.\-]*(?:\s+[A-Z][A-Za-z'’.\-]*){0,2})", t):
        add(m.group(1), True)
    # ② Tengyueh, Yunnan 这类：逗号成对的地名（两个都查，词表里没有的才留）
    for m in re.finditer(r"\b([A-Z][A-Za-z'’\-]{2,})\s*,\s*([A-Z][A-Za-z'’\-]{2,})\b", t):
        add(m.group(1))
        add(m.group(2))
    # ③ 词表里没有的专名 / 机构缩写（Salween、CIM、Kraezer）；OCR 断词（后面紧跟连字符的）跳过
    for m in re.finditer(r"(?<![A-Za-z])[A-Z][A-Za-z'’.\-]{2,}", t):
        after = t[m.end():m.end() + 1]
        if after == "-" or (m.end() < len(t) and t[m.end()] == "“"):
            continue
        add(m.group(0))
    return out[:limit]


def _tr_name_zh(names, cfg):
    """把候选名一次批量译成中文（每行一个）。行数对不上就整批放弃，宁可不做也不张冠李戴。"""
    if not names:
        return {}
    try:
        # 批量要中文名时不要把「参考下面的翻译」一起塞进去：那一堆中英混行会让行数对不上
        raw = _tr_engine_call("\n".join(names), dict(cfg, _terms_hint=[]))
    except Exception:
        return {}
    lines = [x.strip() for x in str(raw).split("\n") if x.strip()]
    if len(lines) != len(names):
        return {}
    out = {}
    for en, zh in zip(names, lines):
        zh = zh.strip().strip("。.，,、;；:：")
        if len(zh) >= 2 and zh.lower() != en.lower() and re.search("[" + CJK + "]", zh):
            out[en] = zh
    return out


def _tr_inline_names(line, mapping):
    """把已经译出来的中文名补成「中文（English）」。长名先处理，已带括号的跳过。"""
    s = str(line)
    for en, zh in sorted((mapping or {}).items(), key=lambda kv: -len(kv[1])):
        if not en or not zh:
            continue
        tagged = "%s（%s）" % (zh, en)
        if tagged in s:
            continue
        i = s.find(zh)
        if i < 0:
            continue
        tail = s[i + len(zh):i + len(zh) + len(en) + 3]
        if en in tail:
            continue
        s = s[:i] + tagged + s[i + len(zh):]
    return s


def _tr_rescue_lost(en, zh, table, cfg):
    """在线引擎把 [[n]] 吞掉时（百度尤其常见，整段人名会凭空消失），
    这一句改用「中文名直接嵌进原文」重译一次，保证人名地名不会丢。只对真丢了的那句多发一次请求。"""
    idxs = []
    for m in TR_TOK.finditer(str(en)):
        try:
            idxs.append(int(m.group(1)))
        except Exception:
            pass
    lost = [i for i in idxs if table.get(i) and not _tr_term_in(zh, table[i])]
    if not lost:
        return zh
    def _sub(m):
        it = table.get(int(m.group(1))) or {}
        cn = str(it.get("zh") or "")
        return cn if cn else m.group(0)

    cand = TR_TOK.sub(_sub, str(en))
    # 中文名嵌进英文后，「THE 怒江」这种混合片段引擎会原样留下 THE，先擦掉
    cand = re.sub(r"\b(?:THE|The|the|AN|An|an|A|a)\s*(?=[" + CJK + r"])", "", cand)
    used = [table.get(i) or {} for i in idxs if table.get(i)]
    cand = cand.strip()
    if not cand:
        return zh
    try:
        zh2 = str(_tr_engine_call(re.sub(r"\s*\n\s*", " ", cand), cfg) or "").strip()
    except Exception:
        return zh
    lost_cn = [str((table.get(i) or {}).get("zh") or "") for i in lost]
    if not any(c and c in zh2 for c in lost_cn):
        return zh
    out = zh2
    if cfg.get("bilingual"):
        for it in used:
            cn, orig = str(it.get("zh") or ""), str(it.get("en") or "")
            if cn and orig and cn in out and ("（%s）" % orig) not in out:
                out = out.replace(cn, "%s（%s）" % (cn, orig), 1)
    return out


def tr_local_ready():
    try:
        snaps = TR_HF_DIR / TR_LOCAL_REPO / "snapshots"
        return any(p for p in snaps.glob("*/*.bin")) or any(p for p in snaps.glob("*/*.safetensors"))
    except Exception:
        return False


def _tr_norm(s):
    """归一化：去掉标点空格、统一大小写，用来判断「整句就是一个专名」。"""
    return re.sub(r"[^0-9a-z\u4e00-\u9fff]+", "", str(s or "").lower())


def _tr_term_exact(text, entries):
    """整句就是术语表里的某个英文写法时，直接给中文名。
    本地小模型对纯标题句没辙（CHINA'S MILLIONS → 中国的千千万万），这里兜住。"""
    t = _tr_norm(text)
    if not t:
        return None
    for e in entries or []:
        for v in e.get("en") or []:
            if _tr_norm(v) and _tr_norm(v) == t:
                return e["zh"]
    return None


def _tr_label_en(zh, entries, bilingual, source=""):
    """本地小模型常把英文专名原样留在译文里：命中术语的英文原形一律换成中文名，
    开了双语再补「（英文原形）」。
    若模型把专名音译成了别的字（译文里既没有中文名也没有原形），在句末加
    「（术语：Lisu＝傈僳）」，让校对时一眼看到漏译。
    没进术语表的专名保持英文不动，正好提醒人去补表。"""
    out = str(zh)
    pairs_en = []
    for e in entries or []:
        for v in e.get("en") or []:
            if gloss_flex_pattern(v):
                pairs_en.append((str(v), e["zh"]))
    pairs_en.sort(key=lambda x: -len(x[0]))  # 长变体优先，别把 "J. O. Fraser" 拆成两截
    done = []

    def _sub(m, z):
        already = out[:m.start()].endswith(z + "（")  # 已经是「中文（英文）」了，别套两层
        if already:
            done.append(m.group(0))
        elif bilingual:
            done.append("%s（%s）" % (z, m.group(0)))
        else:
            done.append(z)
        return "\x01%d\x01" % (len(done) - 1)

    for v, zh_ in pairs_en:
        # 大小写不敏感：模型常把 Fraser 写成 FRASER / fraser
        out = re.sub(gloss_flex_pattern(v), lambda m, z=zh_: _sub(m, z), out, flags=re.I)
    for i, t in enumerate(done):  # 先占位再回填，避免已加好括号的名字被短变体二次命中
        out = out.replace("\x01%d\x01" % i, t)
    if bilingual and source:
        for e in entries or []:
            z = e.get("zh")
            if not z or (z + "（") in out or z not in out:
                continue
            vs = [v for v in (e.get("en") or []) if v]
            if not vs:
                continue
            if not any(re.search(gloss_flex_pattern(v), str(source), re.I) for v in vs):
                continue
            out = out.replace(z, "%s（%s）" % (z, vs[0]), 1)  # 中文没有词边界，只补第一次
    return out


TR_VERIFY = {}          # engine -> {"ok":bool, "detail":str, "sig":str, "ts":float}
TR_VERIFY_TTL = 900


def _tr_engine_cred(eid, cfg):
    """该引擎真正用到的凭据，用来判断「密钥变了要重新验」。"""
    if eid == "baidu":
        return (cfg["appid"], cfg["bkey"] or cfg["key"])
    if eid == "google":
        return (cfg["gkey"] or cfg["key"],)
    return (cfg["key"],)


def _tr_verify_one(eid, cfg):
    """用 hello 真打一次，确认这个引擎能出译文（在线引擎才用）。"""
    probe = dict(cfg)
    probe["engine"] = eid
    try:
        if eid == "baidu":
            zh = _tr_baidu("hello", probe)
        elif eid == "deepl":
            zh = _tr_deepl("hello", probe)
        elif eid == "google":
            zh = _tr_google("hello", probe)
        elif eid == "openai":
            zh = _tr_openai("hello", probe)
        else:
            return {"ok": False, "detail": "未知引擎"}
    except Exception as exc:
        return {"ok": False, "detail": str(exc)[:220]}
    return {"ok": bool(str(zh or "").strip()), "detail": ""}


def _sleep_boot(sec):
    import time as _t
    _t.sleep(sec)


def _tr_verify_all(force=False):
    """后台验一遍已配凭据的在线引擎；结果缓存 15 分钟，不阻塞请求。"""
    import time as _t
    cfg = _tr_cfg()
    todo = []
    for eid in ("baidu", "deepl", "google", "openai"):
        cred = tuple(str(x or "") for x in _tr_engine_cred(eid, cfg))
        if not any(cred):
            continue
        sig = "|".join(cred)
        old = TR_VERIFY.get(eid) or {}
        if not force and old.get("sig") == sig and (_t.time() - old.get("ts", 0)) < TR_VERIFY_TTL:
            continue
        todo.append((eid, cfg, sig))
    if not todo:
        return

    def run():
        for eid, c, sig in todo:
            v = _tr_verify_one(eid, c)
            v.update({"sig": sig, "ts": _t.time()})
            TR_VERIFY[eid] = v

    threading.Thread(target=run, daemon=True).start()


def tr_engines_info():
    """浮窗下拉用：engines 是真能用的，hidden 是配了但实测用不了（密钥失效 / 没启用 / 没绑结算）。"""
    cfg = _tr_cfg()
    good, hidden = [], []

    def add(eid, note=""):
        good.append({"id": eid, "name": TR_ENGINE_NAMES.get(eid, eid), "note": note})

    try:
        if hymt_ready(cfg["hymt_model"]):
            add("hymt", "离线 · 术语命中最好 · %s" % HYMT_MODELS[cfg["hymt_model"]]["label"])
    except Exception:
        pass
    online = []
    if cfg["appid"] and (cfg["bkey"] or cfg["key"]):
        online.append(("baidu", "在线 · 已配 AppID"))
    if cfg["key"]:
        online.append(("deepl", "在线 · 已配 Key"))
    if cfg["gkey"]:
        online.append(("google", "在线 · 已配 Key"))
    if cfg["key"] and cfg["base"]:
        online.append(("openai", "在线 · 已配 Key"))
    for eid, note in online:
        v = TR_VERIFY.get(eid) or {}
        if v and not v.get("ok"):
            hidden.append({"id": eid, "name": TR_ENGINE_NAMES.get(eid, eid),
                           "reason": (v.get("detail") or "调用失败")[:160]})
            continue
        add(eid, note)
    return {"engines": good, "hidden": hidden}


def _zh_punct(s):
    """本地小模型常输出英文标点（, . ? !），统一成中文标点。
    只替换「汉字后面紧跟」的那种，不会动英文缩写、数字小数和英文原文。"""
    t = str(s or "")
    if not t or not re.search(r"[\u4e00-\u9fff]", t):
        return t
    t = re.sub(r"(?<=[\u4e00-\u9fff])\s*,\s*", "，", t)
    t = re.sub(r"(?<=[\u4e00-\u9fff])\s*\.\s*(?![0-9])", "。", t)
    t = re.sub(r"(?<=[\u4e00-\u9fff])\s*;\s*", "；", t)
    t = re.sub(r"(?<=[\u4e00-\u9fff])\s*:\s*", "：", t)
    t = re.sub(r"(?<=[\u4e00-\u9fff])\s*\?\s*", "？", t)
    t = re.sub(r"(?<=[\u4e00-\u9fff])\s*!\s*", "！", t)
    t = re.sub(r"\.\s*$", "。", t)                        # 行末英文句号（含引号收尾的情形）
    t = re.sub(r"(?<=[\"”’])\s*,\s*", "，", t)            # 引号后紧跟的逗号
    if t.count('"') % 2 == 1:                            # 引号不配对时补齐右引号
        t = t + '"'
    return t


def _tr_local(text):
    """本地 opus-mt-en-zh（Marian，纯 CPU）。第一次用到才加载，之后常驻。"""
    if not tr_local_ready():
        raise RuntimeError("本地翻译模型还没下好：" + str(TR_HF_DIR / TR_LOCAL_REPO))
    with TR_LOCK:
        if not TR_LOCAL:
            import glob
            import os
            import torch
            from transformers import MarianConfig, MarianMTModel, MarianTokenizer
            os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
            snaps = sorted(glob.glob(str(TR_HF_DIR / TR_LOCAL_REPO / "snapshots" / "*")))
            if not snaps:
                raise RuntimeError("本地翻译模型的快照目录是空的")
            snap = snaps[-1]
            tok = MarianTokenizer.from_pretrained(snap)
            cfg = MarianConfig.from_pretrained(snap)
            mdl = MarianMTModel(cfg)
            bin_path = os.path.join(snap, "pytorch_model.bin")
            if os.path.exists(bin_path):
                state = torch.load(bin_path, map_location="cpu", weights_only=False)
                mdl.load_state_dict(state, strict=False)
            mdl.eval()
            TR_LOCAL.update(tok=tok, mdl=mdl, torch=torch)
        tok, mdl, torch = TR_LOCAL["tok"], TR_LOCAL["mdl"], TR_LOCAL["torch"]
        lines = [x for x in str(text).split("\n") if x.strip()]
        if not lines:
            return ""
        batch = tok(lines, return_tensors="pt", padding=True, truncation=True, max_length=512)
        with torch.no_grad():
            gen = mdl.generate(**batch, max_new_tokens=256, num_beams=2)
        outs = [x.strip() for x in tok.batch_decode(gen, skip_special_tokens=True)]
        return "\n".join(outs)


def _tr_baidu(text, cfg):
    import hashlib
    import random
    import requests
    bkey = cfg.get("bkey") or cfg["key"]
    if not cfg["appid"] or not bkey:
        raise RuntimeError("百度翻译需要在设置里填 AppID 和密钥")
    salt = str(random.randint(100000, 999999))
    sign = hashlib.md5((cfg["appid"] + text + salt + bkey).encode("utf-8")).hexdigest()
    r = requests.post("https://fanyi-api.baidu.com/api/trans/vip/translate",
                      data={"q": text, "from": tr_lang_code("baidu", cfg.get("from")),
                            "to": tr_lang_code("baidu", cfg.get("to")), "appid": cfg["appid"],
                            "salt": salt, "sign": sign}, timeout=25)
    d = r.json()
    if "trans_result" not in d:
        raise RuntimeError("百度翻译返回错误：%s" % (d.get("error_msg") or d.get("error_code") or d))
    return "\n".join(str(x.get("dst") or "") for x in d["trans_result"])


def _tr_deepl(text, cfg):
    import requests
    if not cfg["key"]:
        raise RuntimeError("DeepL 需要在设置里填 API Key")
    base = cfg["base"] or "https://api-free.deepl.com"
    payload = {"text": text, "target_lang": tr_lang_code("deepl", cfg.get("to"))}
    src_code = tr_lang_code("deepl", cfg.get("from"))
    if src_code:                                  # 留空＝让 DeepL 自己识别
        payload["source_lang"] = src_code
    r = requests.post(base + "/v2/translate",
                      headers={"Authorization": "DeepL-Auth-Key " + cfg["key"]},
                      data=payload, timeout=30)
    d = r.json()
    if "translations" not in d:
        raise RuntimeError("DeepL 返回错误：%s" % (d.get("message") or d))
    return str(d["translations"][0].get("text") or "")


def _tr_google(text, cfg):
    """Google Cloud Translation v2（Basic），用 API Key 调用，一次请求译整块。"""
    import html as _html
    import requests
    gkey = cfg.get("gkey") or cfg["key"]
    if not gkey:
        raise RuntimeError("Google 云翻译需要在设置里填 API Key")
    base = cfg["base"] or "https://translation.googleapis.com"
    if not base.startswith("http"):
        base = "https://translation.googleapis.com"
    try:
        gdata = {"q": text, "target": tr_lang_code("google", cfg.get("to")), "format": "text"}
        gsrc = tr_lang_code("google", cfg.get("from"))
        if gsrc:                                  # 留空＝自动检测
            gdata["source"] = gsrc
        r = requests.post(base.rstrip("/") + "/language/translate/v2",
                          params={"key": gkey}, data=gdata, timeout=40)
    except requests.exceptions.RequestException as exc:
        raise RuntimeError("Google 云翻译连不上（国内需代理或反代）：%s" % exc)
    try:
        d = r.json()
    except Exception:
        raise RuntimeError("Google 云翻译返回非 JSON（HTTP %s），通常是网络被拦或 Key 无效" % r.status_code)
    if "data" not in d:
        err = (d.get("error") or {})
        msg = str(err.get("message") or d)
        reason = ""
        for det in (err.get("details") or []):
            if det.get("reason"):
                reason = str(det["reason"])
        if reason in ("ACCESS_DENIED", "SERVICE_DISABLED", "API_KEY_SERVICE_BLOCKED",
                      "BILLING_DISABLED", "API_KEY_HTTP_REFERRER_BLOCKED"):
            hint = {"ACCESS_DENIED": "该项目没启用 Cloud Translation API，或密钥的「API 限制」里没勾它",
                    "SERVICE_DISABLED": "该项目的 Cloud Translation API 未启用",
                    "API_KEY_SERVICE_BLOCKED": "密钥的「API 限制」没勾 Cloud Translation API",
                    "BILLING_DISABLED": "该项目没绑结算账号（免费额度也要绑）",
                    "API_KEY_HTTP_REFERRER_BLOCKED": "密钥的「应用限制」卡住了本机调用"}.get(reason, "")
            raise RuntimeError("Google 拒绝了这个 Key（%s｜%s）：%s。请到 Cloud Console 检查：①项目已启用 "
                               "Cloud Translation API ②密钥的 API 限制里勾了它（或改「不限制密钥」）③项目已绑结算账号"
                               % (msg, reason, hint))
        raise RuntimeError("Google 云翻译返回错误：%s" % msg)
    out = []
    for x in (d["data"].get("translations") or []):
        out.append(_html.unescape(str(x.get("translatedText") or "")))
    return "\n".join(out)


def _tr_openai(text, cfg):
    import requests
    if not cfg["key"]:
        raise RuntimeError("OpenAI 兼容引擎需要在设置里填 API Key")
    base = (cfg["base"] or "https://api.openai.com/v1").rstrip("/")
    model = cfg["model"] or "gpt-4o-mini"
    r = requests.post(base + "/chat/completions",
                      headers={"Authorization": "Bearer " + cfg["key"],
                               "Content-Type": "application/json"},
                      json={"model": model, "temperature": 0.2,
                            "messages": [{"role": "system", "content": tr_prompt(cfg)},
                                         {"role": "user", "content": text}]},
                      timeout=90)
    d = r.json()
    try:
        return str(d["choices"][0]["message"]["content"] or "")
    except Exception:
        raise RuntimeError("接口返回异常：%s" % (d.get("error") or d))


def _names_dedupe(names):
    """同一中文只留一条，库里已收录的排前面。"""
    out, seen = [], set()
    for n in sorted(names or [], key=lambda x: 0 if x.get("in_glossary") else 1):
        key = _norm_zh(n.get("zh") or "")
        if key and key in seen:
            continue
        seen.add(key)
        out.append(n)
    return out


def translate_block(text, cfg=None, tail=None):
    """翻译一个块，返回 {zh, pairs, terms, engine}。
    tail 不空时表示这是「跨页同段」的整段：tail 是上一页那一截，
    这里只用来标出粘接句，好让界面把「上一页的部分」和「这一页的部分」分开显示。"""
    cfg = cfg or _tr_cfg()
    engine = cfg["engine"]
    if engine in ("", "off"):
        raise RuntimeError("翻译未开启：请到设置里选一个翻译引擎")
    to_zh = bool(cfg.get("to_is_zh", True))       # 目标是中文才做术语/双语/中文标点那套
    entries = load_glossary().get("entries") or []
    hits = glossary_hits(text, entries)
    if engine == "hymt" and to_zh:
        # 本地 Hy-MT3 吃提示词：把本块命中的术语按「A 翻译成 B」喂给它做参考（占位符仍照旧保护）
        seen_t, hint = set(), []
        for h in hits:
            if h.get("kind") != "en":
                continue
            en, zh = str(h.get("en") or "").strip(), str(h.get("zh") or "").strip()
            if not en or not zh or (en.lower(), zh) in seen_t:
                continue
            seen_t.add((en.lower(), zh))
            hint.append((en, zh))
        cfg = dict(cfg, _terms_hint=hint)
    if engine in LOCAL_LIKE or not to_zh:
        masked, table = str(text), {}
        auto_names = {}
    else:
        masked, table = _tr_mask(text)
        # 库外的人名地名机构名：先挑候选，再批量要一遍中文名，好在译文里补「中文（原名）」
        auto_names = {}
        try:
            cands = _name_candidates(masked, limit=12)
            if cands:
                auto_names = _tr_name_zh(cands, cfg)
        except Exception:
            auto_names = {}
    # 句子内部的软换行先压成空格：否则 payload 的实际行数多于句数，
    # 译文按行对齐时整段错位（一句话的译文被拆到下一句开头）
    sents = [re.sub(r"\s*\n\s*", " ", x).strip() for x in split_sent(masked)]
    sents = [x for x in sents if x]
    payload = "\n".join(sents)
    raw = _tr_engine_call(payload, cfg)
    zh_lines = [x.strip() for x in str(raw).split("\n") if x.strip()]
    if not zh_lines:
        zh_lines = split_sent(raw, zh=True)
    pairs = align_pairs(sents, zh_lines)
    # 跨页同段：0=上一页那截、1=跨页粘接的那一句（两页共有）、2=这一页接着的部分
    seg_j = _xl_seg_index(masked, tail) if tail else None
    out_pairs = []
    for pi_i, (en, zh) in enumerate(pairs):
        seg = 0
        if seg_j is not None:
            seg = 0 if pi_i < seg_j else (1 if pi_i == seg_j else 2)
        if not to_zh:
            out_pairs.append({"en": en, "zh": zh, "seg": seg})
            continue
        if engine in LOCAL_LIKE:
            en_out = en
            hit_zh = _tr_term_exact(en, entries)
            if hit_zh:
                zh_out = ("%s（%s）" % (hit_zh, str(en).strip())) if cfg["bilingual"] else hit_zh
            else:
                zh_out = _tr_label_en(zh, entries, cfg["bilingual"], en)
        else:
            # 原文列要还原成英文原形，别把术语的中文名显示在原文里（那会让人以为原文被改过）
            if table:
                en_out = TR_TOK.sub(
                    lambda m: (table.get(int(m.group(1))) or {}).get("en") or m.group(0), en
                )
            else:
                en_out = en
            zh_out = _tr_unmask(zh, table, cfg["bilingual"])
            if table:
                zh_out = _tr_rescue_lost(en, zh_out, table, cfg)
            if cfg["bilingual"] and auto_names:
                zh_out = _tr_inline_names(zh_out, auto_names)
        out_pairs.append({"en": en_out, "zh": _zh_punct(zh_out), "seg": seg})
    # 术语漏译清单：原文命中、译文里既没有中文名也没有英文原形（多半被音译成了别的字），
    # 放到浮窗底部提示，不塞进译文正文里
    zh_all = "".join(p["zh"] for p in out_pairs)
    missed = []
    for e in (entries or []) if to_zh else []:
        z = str(e.get("zh") or "")
        vs = [v for v in (e.get("en") or []) if v]
        if not z or not vs or not re.search("[" + CJK + "]", z):
            continue
        pats = [gloss_flex_pattern(v) for v in vs]
        pats = [p for p in pats if p]
        if not pats or not any(re.search(p, text, re.I) for p in pats):
            continue
        if z in zh_all or any(re.search(p, zh_all, re.I) for p in pats):
            continue
        missed.append({"zh": z, "en": vs[0]})
    # 名词清单：库内命中的 + 自动识别到的库外专名，给浮窗的「本块名词」栏用
    names = []
    for h in hits:
        if h.get("kind") != "en":
            continue
        en = str(h.get("en") or "")
        if not en or any(n["en"].lower() == en.lower() for n in names):
            continue
        names.append({"en": en, "zh": str(h.get("zh") or ""), "in_glossary": True})
    for en, zh in auto_names.items():
        if not en or any(n["en"].lower() == en.lower() for n in names):
            continue
        names.append({"en": en, "zh": zh, "in_glossary": False})
    # 同一中文只留一条（富能仁 ← FRASER / MR. FRASER 只显示一次），库内的排在前面
    names = _names_dedupe(names)
    return {
        "zh": "".join(p["zh"] for p in out_pairs),
        "pairs": out_pairs,
        "terms": [{"zh": t["zh"], "en": t["en"]} for t in hits if t.get("kind") == "en"],
        "names": names[:20],
        "missed": missed[:8],
        "engine": engine,
        "engine_name": TR_ENGINE_NAMES.get(engine, engine),
        "hymt_mounted": bool(cfg.get("_hymt_mounted")),
    }


def _gl_tag():
    """整张术语表的指纹。只给旧版（v3）缓存判新旧用，新缓存按块算 _tr_tkey。"""
    import hashlib
    g = json.dumps(load_glossary().get("entries") or [], ensure_ascii=False, sort_keys=True)
    return hashlib.md5(g.encode("utf-8")).hexdigest()[:8]


def _tr_tkey(text, cfg=None):
    """一块译文的有效期指纹：只算「这段正文真正命中的术语」+ 影响输出的翻译设置。
    旧版（v3）拿整张术语表的 md5 当文件名，术语表改一个字，全书的译文缓存就全部失效
    —— 界面上表现成「译好的东西全没了」，只好整本重译。按块算之后，
    改一条术语只让含它的段落失效，别的段落译文照旧。"""
    import hashlib
    cfg = cfg or _tr_cfg()
    pairs = []
    try:
        for h in glossary_hits(str(text or "")):
            pairs.append([_norm_lat(h.get("en") or ""), str(h.get("zh") or "")])
    except Exception:
        pairs = []
    pairs.sort()
    bits = [pairs,
            str(cfg.get("bilingual")),
            str(cfg.get("to") or ""),
            # 本地 Hy-MT 两个体量分开算：换了模型要能看出差别
            ("hymt-" + str(cfg.get("hymt_model") or HYMT_DEFAULT))
            if cfg.get("engine") == "hymt" else str(cfg.get("engine") or "")]
    return hashlib.md5(json.dumps(bits, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:8]


def tr_cache_path(file_id, page, block_id, cfg=None):
    """译文缓存文件：按「页 + 块 + 引擎」定位，不再把术语指纹拼进文件名。
    术语有没有过期，由 JSON 里的 tkey 判断（见 _tr_tkey），这样改一条术语不会连累别的段落。"""
    cfg = cfg or _tr_cfg()
    d = resdir(file_id) / "translate"
    d.mkdir(parents=True, exist_ok=True)
    name = "p%d_%s_%s_v4.json" % (int(page),
                                  re.sub(r"[^0-9A-Za-z_-]+", "_", str(block_id))[:24],
                                  # 本地 Hy-MT3 两个体量分开缓存：换了模型能看到新译文，不会拿旧的糊弄
                                  ("hymt-" + str(cfg.get("hymt_model") or HYMT_DEFAULT))
                                  if cfg["engine"] == "hymt" else cfg["engine"])
    return d / name


def _tr_stale(d, text, cfg=None):
    """这份缓存是按旧术语翻的吗？带 tkey 就精确比；没有 tkey 的老文件认作有效。"""
    if not isinstance(d, dict):
        return True
    tk = str(d.get("tk") or "")
    if not tk:
        return False
    return tk != _tr_tkey(text, cfg)


_TR_XL_MEMO = {}


def _tr_xl_map(fid):
    """跨页同段的块 → 缓存槽位（两页共用上一页尾块那一份缓存）。
    返回 {(page, bid): (c_page, c_bid)}。读译文、判已译都得按槽位找文件，
    否则「下一页接着写的首块」永远读不到自己刚译好的那份，每看一次就白翻一次。"""
    try:
        p = _xl_links_path(fid)
        st = p.stat()
    except Exception:
        return {}
    key = (int(st.st_mtime), st.st_size)
    hit = _TR_XL_MEMO.get(fid)
    if hit and hit[0] == key:
        return hit[1]
    m = {}
    try:
        for _k, v in (load_cross_links(fid) or {}).items():
            if not isinstance(v, dict) or v.get("rejected"):
                continue
            try:
                fp, fb = int(v.get("from_page") or 0), str(v.get("from_bid"))
                tp, tb = int(v.get("to_page") or 0), str(v.get("to_bid"))
            except Exception:
                continue
            m[(fp, fb)] = (fp, fb)
            m[(tp, tb)] = (fp, fb)
    except Exception:
        m = {}
    if len(_TR_XL_MEMO) > 6:
        _TR_XL_MEMO.clear()
    _TR_XL_MEMO[fid] = (key, m)
    return m


def _tr_prune(fid, page, bid, keep=None):
    """同一块只留一份译文缓存。术语改过名、换过引擎之后，旧指纹的缓存会一起留着：
    各窗口按 mtime 挑最新那份，一旦挑错就有人看到旧译文，所以写完新译文顺手清掉旧的。
    v3（文件名带术语指纹）和 v4 一起清，别让旧版残留一直挂着。"""
    d = resdir(fid) / "translate"
    if not d.is_dir():
        return
    pat = re.compile(r"^p%d_%s_.*_v[0-9]+\.json$" % (int(page),
                                                    re.sub(r"[^0-9A-Za-z_-]+", "_", str(bid))[:24]))
    files = [f for f in d.iterdir() if pat.match(f.name)]
    if len(files) < 2:
        return
    if keep is None:
        keep = max(files, key=lambda f: f.stat().st_mtime)
    for f in files:
        if f != keep:
            try:
                f.unlink()
            except Exception:
                pass


def _tr_migrate_v3(fid, data=None):
    """把旧版 v3 译文缓存（文件名里塞着整张术语表指纹）接管成 v4，只搬文件、不调引擎。
    规则：
      这段正文里没有任何术语命中 → 术语表怎么变都跟它无关，直接用；
      旧指纹正好等于当前术语表 → 有效，用；
      命中了改过的术语（指纹对不上）→ 不动它，留给同步按新术语重译。
    同一块有好几份旧文件的，只捡 mtime 最新的那份。"""
    d = resdir(fid) / "translate"
    if not d.is_dir():
        return 0
    data = data if data is not None else (load_result(fid) or {})
    pages = data.get("pages") or []
    if not pages:
        return 0
    cfg = _tr_cfg()
    cur = _gl_tag()
    newest = {}
    for f in d.iterdir():
        if not f.name.endswith("_v3.json") or not f.name.startswith("p"):
            continue
        body = f.name[:-len("_v3.json")]
        try:
            body, tag = body.rsplit("_", 1)
            body, _eng = body.rsplit("_", 1)
            pg_s, bid_pref = body[1:].split("_", 1)
            pg = int(pg_s)
        except Exception:
            continue
        try:
            mt = f.stat().st_mtime
        except Exception:
            continue
        key = (pg, bid_pref)
        if key not in newest or mt > newest[key][0]:
            newest[key] = (mt, f, tag)
    n = 0
    for (pg, bid_pref), (_mt, f, tag) in newest.items():
        try:
            j = json.loads(f.read_text(encoding="utf-8"))
            bid = str(j.get("block"))
        except Exception:
            continue
        blk = None
        if 0 <= pg < len(pages):
            blk = next((b for b in (pages[pg].get("blocks") or []) if str(b.get("id")) == bid), None)
        text = str((blk or {}).get("content") or "").strip()
        if not text:
            continue
        try:
            has_term = bool(glossary_hits(text))
        except Exception:
            has_term = True
        if has_term and tag != cur:
            continue                       # 命中的术语改过：旧的译文名字不对，留给重译
        j["tk"] = _tr_tkey(text, cfg)
        try:
            target = tr_cache_path(fid, pg, bid_pref, cfg)
            if target != f:
                target.write_text(json.dumps(j, ensure_ascii=False, indent=2), encoding="utf-8")
                f.unlink()
            n += 1
        except Exception:
            continue
    # 同一块已经有能读到的 v4 了，剩下的 v3 就是死文件（新版只认 v4），顺手清掉
    have_v4 = set()
    for f in d.iterdir():
        if not f.name.endswith("_v4.json"):
            continue
        try:
            jj = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        have_v4.add((str(jj.get("page")), str(jj.get("block"))))
    if have_v4:
        for (_pg, _pref), (_mt, f, _tag) in newest.items():
            if not f.exists():
                continue
            try:
                jj = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if (str(jj.get("page")), str(jj.get("block"))) in have_v4:
                try:
                    f.unlink()
                except Exception:
                    pass
    return n


def _tr_migrate_all():
    """开机后把各文档的旧译文缓存接管一遍。只动缓存文件，不重译、不花额度。"""
    try:
        dirs = [p for p in RESULTS.iterdir() if (p / "translate").is_dir()]
    except Exception:
        return
    for p in dirs:
        try:
            n = _tr_migrate_v3(p.name)
            if n:
                print("[tr] 接管旧译文缓存 %s: %d 块" % (p.name, n))
        except Exception as exc:
            print("[tr] 迁移 %s 跳过: %s" % (p.name, exc), file=sys.stderr)


@app.get("/api/online/status")
def api_online_status():
    return jsonify(online_status())


@app.post("/api/online/reset")
def api_online_reset():
    with ONLINE_LOCK:
        _online_write({"day": time.strftime("%Y-%m-%d"), "pages": {}, "exhausted": False})
    return jsonify({"ok": True, **online_status()})


@app.get("/api/translate/done")
def api_translate_done():
    """这一页里哪些块已经译过（读本地译文缓存）。
    术语改过的段落不算「已译」：那份译文里还是旧名字，界面别给人一个假的已译小标。"""
    fid = str(request.args.get("file") or "")
    try:
        idx = int(request.args.get("page") or 0)
    except Exception:
        idx = 0
    out = []
    d = resdir(fid) / "translate"
    if fid and d.exists():
        cfg = _tr_cfg()
        xlmap = _tr_xl_map(fid)
        texts = {}
        try:
            pages = (_tr_result(fid) or {}).get("pages") or []
            if 0 <= idx < len(pages):
                for blk in pages[idx].get("blocks") or []:
                    texts[str(blk.get("id"))] = str(blk.get("content") or "").strip()
        except Exception:
            texts = {}
        for f in d.iterdir():
            if not f.name.endswith(".json"):
                continue
            try:
                j = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if str(j.get("page")) != str(idx):
                continue
            b = j.get("block")
            if b is None or str(b) in out:
                continue
            t = texts.get(str(b))
            if t and (idx, str(b)) not in xlmap and _tr_stale(j, t, cfg):
                continue          # 术语改过的旧译文：别给它一个假的「已译」小标
            out.append(str(b))
    return jsonify({"file": fid, "page": idx, "blocks": out})


@app.get("/api/translate/status")
def api_translate_status():
    cfg = _tr_cfg()
    info = tr_engines_info()
    _tr_verify_all()      # 顺手在后台验一遍已配密钥的在线引擎，不阻塞这次返回
    return jsonify({"engine": cfg["engine"],
                    "engine_name": TR_ENGINE_NAMES.get(cfg["engine"], cfg["engine"]),
                    "local_ready": tr_local_ready(),
                                    "hymt_model": cfg["hymt_model"],
                    "hymt_models": hymt_models_info(),
                    "hymt_running": bool(HYMT_STATE.get("proc") and HYMT_STATE.get("proc").poll() is None),
                    "hymt_running_model": HYMT_STATE.get("key") if HYMT_STATE.get("proc") else None,
                    "glossary": len(load_glossary().get("entries") or []),
                    "key_set": bool(cfg["key"] or cfg["appid"]),
                    "engines": info["engines"],
                    "hidden_engines": info["hidden"],
                    "bilingual": cfg["bilingual"]})


@app.get("/api/hymt/status")
def api_hymt_status():
    cfg = _tr_cfg()
    p = HYMT_STATE.get("proc")
    return jsonify({"ok": True,
                    "model": cfg["hymt_model"],
                    "running": bool(p and p.poll() is None),
                    "running_model": HYMT_STATE.get("key"),
                    "ready": hymt_ready(cfg["hymt_model"]),
                    "bin": HYMT_BIN.exists(),
                    "models": hymt_models_info(),
                    "download": hymt_dl_info()})


@app.post("/api/hymt/warm")
def api_hymt_warm():
    """把当前选的模型先加载进显存，免得第一次翻译干等。"""
    cfg = _tr_cfg()
    key = str((request.get_json(silent=True) or {}).get("model") or cfg["hymt_model"]).lower()
    it = HYMT_MODELS.get(key)
    if not it:
        return jsonify({"ok": False, "code": "bad_model", "error": "未知的本地模型：" + key}), 400
    # 缺件要说清楚缺的是哪一样：缺模型 → 前端弹「还没下载模型，要不要现在下」；
    # 缺 llama-server → 那是包不完整，只能换包（自己去下 gguf 也救不回来）。
    if not (HYMT_DIR / it["file"]).exists():
        return jsonify({"ok": False, "code": "no_model", "model": key,
                        "file": it["file"], "dir": str(HYMT_DIR),
                        "size_mb": round(int(it.get("bytes") or 0) / 1048576.0, 1),
                        "error": "本地 Hy-MT3 模型没装好：%s" % (HYMT_DIR / it["file"])}), 409
    if not HYMT_BIN.exists():
        return jsonify({"ok": False, "code": "no_bin", "model": key,
                        "path": str(HYMT_BIN),
                        "error": "llama-server 不在位：" + str(HYMT_BIN)}), 409
    t0 = time.time()
    try:
        _hymt_ensure(key)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)[:300]}), 500
    return jsonify({"ok": True, "model": key, "seconds": round(time.time() - t0, 1)})


@app.post("/api/hymt/download")
def api_hymt_download():
    """把缺的 gguf 现下下来（写完 .part 再改名，下到一半断了不留假文件）。"""
    cfg = _tr_cfg()
    key = str((request.get_json(silent=True) or {}).get("model") or cfg["hymt_model"]).lower()
    it = HYMT_MODELS.get(key)
    if not it:
        return jsonify({"ok": False, "error": "未知的本地模型：" + key}), 400
    if (HYMT_DIR / it["file"]).exists():
        return jsonify({"ok": True, "already": True, "download": hymt_dl_info()})
    if HYMT_DL.get("state") == "running":
        return jsonify({"ok": True, "already": True, "download": hymt_dl_info()})
    HYMT_DL.update(state="running", model=key, done=0, total=0, error="", url="", t0=time.time())
    threading.Thread(target=_hymt_download_worker, args=(key,), daemon=True).start()
    return jsonify({"ok": True, "download": hymt_dl_info()})


@app.get("/api/hymt/download")
def api_hymt_download_progress():
    return jsonify({"ok": True, "download": hymt_dl_info()})


@app.post("/api/hymt/stop")
def api_hymt_stop():
    """把本地模型从显存里放掉（要跑本地识别、显存不够时用）。"""
    _hymt_kill()
    return jsonify({"ok": True})


def _stamp_in_glossary(d):
    """给翻译返回的 terms/names 补「已入库」标记：按当前术语库实时判断，
    不能信译文缓存里那份过期的记录（术语改过名字之后缓存还是老的）"""
    gl = {_term_key(e.get("zh")) for e in (load_glossary().get("entries") or [])}
    for k in ("terms", "names"):
        for x in d.get(k) or []:
            try:
                x["in_glossary"] = bool(_term_key(x.get("zh")) in gl)
            except Exception:
                pass
    return d


def is_block_verified(fid, idx, bid):
    """这块现在是不是「检查过」（只读 verified.json）。

    · 翻译跟检查是两件事：翻译过不等于检查过，所以这里只读、不写；
    · 要记「检查过」只能走 /api/verified（界面上那颗「检查」按钮）。
    """
    try:
        data = load_result(fid) or {}
        pages = data.get("pages") or []
        if idx < 0 or idx >= len(pages):
            return False
        blk = next((b for b in (pages[idx].get("blocks") or [])
                    if str(b.get("id")) == str(bid)), None)
        if not blk:
            return False
        k = bbox_key(blk.get("bbox"))
        if not k:
            return False
        ver = load_verified(fid)
        return k in set(ver.get(str(idx)) or [])
    except Exception as exc:
        print("[is-block-verified] %s" % exc, file=sys.stderr)
        return False


@app.post("/api/translate")
def api_translate():
    body = request.get_json(force=True, silent=True) or {}
    fid = str(body.get("file") or "")
    bid = "" if body.get("block") is None else str(body.get("block"))
    try:
        idx = int(body.get("page"))
    except Exception:
        return jsonify({"error": "page 必须是整数"}), 400
    force = bool(body.get("force"))
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    pages = data.get("pages") or []
    if idx < 0 or idx >= len(pages):
        return jsonify({"error": "页码越界"}), 400
    blk = next((b for b in (pages[idx].get("blocks") or []) if str(b.get("id")) == bid), None)
    if not blk:
        return jsonify({"error": "找不到该块"}), 404
    text = str(blk.get("content") or "").strip()
    if not text:
        return jsonify({"error": "该块没有文字"}), 400
    if _tr_to_is_zh() and not re.search(r"[A-Za-z]", text):
        return jsonify({"error": "该块没有英文，无需翻译"}), 400
    if not _tr_to_is_zh() and not re.search(r"[A-Za-z\u3400-\u9fff]", text):
        return jsonify({"error": "这块只有数字符号，没有可译的文字"}), 400
    # 跨页同段：把上一页没写完的尾块和下一页接着写的首块拼成一句再送模型，
    # 免得「under-」按半句硬译成别的意思。两块共用尾块那一份缓存。
    self_text = text
    role, link = _xl_role(fid, idx, bid)
    tail_text, head_text, xl = self_text, "", None
    if role == "tail":
        o_p, o_b = int(link.get("to_page") or 0), str(link.get("to_bid"))
        other = _xl_text_of(data, o_p, o_b)
        if other:
            head_text = other
            xl = {"mode": "tail", "page": o_p, "bid": o_b, "other": other[:140]}
    elif role == "head":
        o_p, o_b = int(link.get("from_page") or 0), str(link.get("from_bid"))
        other = _xl_text_of(data, o_p, o_b)
        if other:
            tail_text, head_text = other, self_text      # 上一页尾块在前，本块接着在后
            xl = {"mode": "head", "page": o_p, "bid": o_b, "other": other[-140:]}
    body_text = _xl_join(tail_text, head_text) if xl else self_text
    cfg = _tr_cfg()
    c_page, c_bid = (xl["page"], xl["bid"]) if (xl and xl["mode"] == "head") else (idx, bid)
    cp = None
    try:
        cp = tr_cache_path(fid, c_page, c_bid, cfg)
    except Exception:
        cp = None
    if cp and cp.exists() and not force:
        try:
            d = json.loads(cp.read_text(encoding="utf-8"))
            # 译文只有一份缓存，不分「手动翻的 / 自动翻的」：这块已经有译文就直接用，
            # 不再为了「是不是人工点的」重新翻一遍（想重译就点「重新翻译」，走 force）。
            # 这段命中的术语改过了：旧译文里的名字是旧的，按「没缓存」重译一次
            if _tr_stale(d, body_text, cfg):
                raise ValueError("term-stale")
            d["cached"] = True
            d["auto"] = False                 # 用户自己点了翻译：这条算「人工译过」
            d["names"] = _names_dedupe(d.get("names") or [])   # 旧缓存里可能有重复中文
            if xl:
                d["xl"] = xl
            try:
                cp.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:
                pass
            d["verified"] = is_block_verified(fid, idx, bid)   # 只读：翻译不改检查状态
            return jsonify(_stamp_in_glossary(d))
        except Exception:
            pass
    try:
        out = translate_block(body_text, cfg, tail=(tail_text if xl else None))
    except Exception as exc:
        return jsonify({"error": str(exc)}), 400
    out.update({"ok": True, "file": fid, "page": idx, "block": bid, "cached": False,
                "auto": False, "verified": is_block_verified(fid, idx, bid)})
    out["tk"] = _tr_tkey(body_text, cfg)      # 这块译文是按哪版术语翻的
    if xl:
        out["xl"] = xl
    if cp:
        try:
            cp.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
        _tr_prune(fid, idx, bid, cp)
    return jsonify(_stamp_in_glossary(out))


# ---------------------------------------------------- 「译文附英文原名」开关与已译缓存就地同步
TR_BI_LOCK = threading.Lock()


def _tr_bi_pre_rules():
    """术语库里所有双语条目预编译一次，整本书的段落共用，避免逐块重复编译正则。"""
    rules = []
    for e in (load_glossary().get("entries") or []):
        z = str(e.get("zh") or "").strip()
        vs = [str(v or "").strip() for v in (e.get("en") or []) if str(v or "").strip()]
        if not z or not vs:
            continue
        pats = []
        for v in vs:
            pt = gloss_flex_pattern(v)
            if not pt:
                continue
            try:
                pats.append(re.compile(pt, re.I))
            except Exception:
                pass
        if pats:
            rules.append((z, pats))
    rules.sort(key=lambda x: -len(x[0]))
    return rules


def _tr_bi_smap(d):
    """从缓存自带的 terms / names 整理「中文名 -> 英文写法小写集合」，用于精准去掉附注括号。"""
    smap = {}

    def _add(z, ens):
        z = str(z or "").strip()
        if not z:
            return
        vs = ens if isinstance(ens, (list, tuple)) else [ens]
        s = smap.setdefault(z, set())
        for v in vs:
            v = str(v or "").strip()
            if v:
                s.add(v.lower())

    for t in (d.get("terms") or []):
        if isinstance(t, dict):
            _add(t.get("zh"), t.get("en"))
    for n in (d.get("names") or []):
        if isinstance(n, dict):
            _add(n.get("zh"), n.get("en"))
    return smap


def _tr_bi_fmt(s, src_text, smap, blk_add_rules, auto_names, bilingual):
    """只改「中文（英文）」格式本身：不调翻译引擎、不改句子的其他部分。"""
    s = str(s or "")
    if not s:
        return s
    src_l = str(src_text or "").lower()
    if not bilingual:
        for z in sorted(smap.keys(), key=lambda x: -len(x)):
            allowed = smap[z]
            pat = re.compile(re.escape(z) + r"[（(]([^（）()\n]{1,160})[）)]")

            def _rep(m, allowed=allowed, z=z):
                inner = m.group(1).strip()
                il = inner.lower()
                if il in allowed:
                    return z
                if inner and il in src_l and re.search(r"[A-Za-z]", inner) and not re.search("[" + CJK + r"]", inner):
                    return z
                return m.group(0)

            s = pat.sub(_rep, s)
        return s
    holders = []

    def _put_tag(out, z, en_m):
        if not z or not en_m:
            return out
        tagged = "%s（%s）" % (z, en_m)
        pat = re.compile(r"(?<![（(])" + re.escape(z) + r"(?![（(])")
        holder = "\x01%d\x01" % len(holders)
        new_out, n = pat.subn(lambda _m: holder, out, count=1)
        if n:
            holders.append(tagged)
            return new_out
        return out

    for z, en_m in (blk_add_rules or []):
        s = _put_tag(s, z, en_m)
    for en, z in (auto_names or []):
        if en and en.lower() in src_l:
            s = _put_tag(s, z, en)
    for i, t in enumerate(holders):
        s = s.replace("\x01%d\x01" % i, t)
    return s


def _tr_bi_body_text(data, fid, pg, bid):
    """与 _tr_one 完全一致地拼出送模型的正文（跨页块用拼接后的整句算指纹）。"""
    pages = data.get("pages") or []
    if pg < 0 or pg >= len(pages):
        return ""
    blk = next((b for b in (pages[pg].get("blocks") or []) if str(b.get("id")) == str(bid)), None)
    text = str((blk or {}).get("content") or "").strip()
    if not text:
        return ""
    role, link = _xl_role(fid, pg, bid)
    tail_text, head_text, xl = text, "", False
    if role == "tail":
        other = _xl_text_of(data, int(link.get("to_page") or 0), str(link.get("to_bid")))
        if other:
            tail_text, head_text, xl = text, other, True
    elif role == "head":
        other = _xl_text_of(data, int(link.get("from_page") or 0), str(link.get("from_bid")))
        if other:
            tail_text, head_text, xl = other, text, True
    return _xl_join(tail_text, head_text) if xl else text


def _tr_bi_translated_count(fid):
    """当前文档已有译文的块数（按块去重，跨页共用缓存的不重复算）。"""
    if not fid:
        return 0
    seen = set()
    for f in _tr_cache_files(fid):
        try:
            j = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(j, dict) or j.get("no_tr") or not str(j.get("zh") or "").strip():
            continue
        seen.add((str(j.get("page")), str(j.get("block"))))
    return len(seen)


def _tr_bi_tk_for_file(f, body_text, cfg_base, d):
    """按缓存文件所属引擎计算指纹（_tr_tkey 公式保持不变，旧缓存指纹原样兼容）。"""
    m = re.match(r"^p\d+_.+_([^_]+)_v\d+\.json$", f.name)
    engtag = m.group(1) if m else str(d.get("engine") or cfg_base.get("engine") or "")
    cfg_f = dict(cfg_base)
    if engtag.startswith("hymt-"):
        cfg_f["engine"] = "hymt"
        cfg_f["hymt_model"] = engtag[5:]
    elif engtag:
        cfg_f["engine"] = engtag
    return _tr_tkey(body_text, cfg_f)


def _tr_bi_retag_all_tk(bilingual, old_bilingual=None):
    """切换 bilingual 设置时，把原本有效的译文缓存 tk 字段重登记为新开关对应的值。
    只改 tk 字段、不动 zh 译文内容：这样「暂不同步」的旧译文不会被误判过期而藏起来或重翻，
    其他文档的缓存也照常有效。原本就因改术语过期的缓存保持原 tk，术语重译提醒不受影响。"""
    cfg_base = _tr_cfg()
    cfg_prev = dict(cfg_base)
    cfg_base["bilingual"] = bool(bilingual)
    cfg_prev["bilingual"] = bool(bilingual if old_bilingual is None else old_bilingual)
    seen = set()
    try:
        items = load_index()
    except Exception:
        items = []
    for it in items:
        fid = str((it or {}).get("id") or "").strip()
        if not fid or fid in seen:
            continue
        seen.add(fid)
        try:
            data = _tr_result(fid) or {}
        except Exception:
            continue
        if not (data.get("pages") or []):
            continue
        body_cache = {}
        for f in _tr_cache_files(fid):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(d, dict) or d.get("no_tr") or not str(d.get("zh") or "").strip():
                continue
            try:
                pg = int(d.get("page"))
            except Exception:
                continue
            bkey = (pg, str(d.get("block")))
            if bkey not in body_cache:
                body_cache[bkey] = _tr_bi_body_text(data, fid, bkey[0], bkey[1])
            body_text = body_cache[bkey]
            if not body_text:
                continue
            try:
                if _tr_stale(d, body_text, cfg_prev):
                    continue          # 本来就是旧术语译文：保留原 tk，继续提示重译
                new_tk = _tr_bi_tk_for_file(f, body_text, cfg_base, d)
                if d.get("tk") != new_tk:
                    d["tk"] = new_tk
                    f.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:
                continue


def _tr_bi_apply_file(fid, bilingual):
    """把当前文档所有已翻译的缓存直接改成/去掉「（英文原名）」，并刷新术语指纹 tk。
    不调用任何翻译引擎：不花在线额度、不覆盖句子内容；返回更新的块数。"""
    data = _tr_result(fid) or {}
    pages = data.get("pages") or []
    if not pages:
        return 0
    gloss_pre = _tr_bi_pre_rules()
    cfg_base = _tr_cfg()
    cfg_base["bilingual"] = bool(bilingual)
    body_cache = {}
    ctx_cache = {}
    updated_keys = set()
    for f in _tr_cache_files(fid):
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(d, dict) or d.get("no_tr") or not str(d.get("zh") or "").strip():
            continue
        try:
            pg = int(d.get("page"))
        except Exception:
            continue
        bid = str(d.get("block"))
        bkey = (pg, bid)
        if bkey not in body_cache:
            body_cache[bkey] = _tr_bi_body_text(data, fid, pg, bid)
        body_text = body_cache[bkey]
        if not body_text:
            continue
        if bkey not in ctx_cache:
            add_rules = []
            for z, pats in gloss_pre:
                found = []
                for p in pats:
                    m = p.search(body_text)
                    if m:
                        found.append((m.start(), -len(m.group(0)), m.group(0)))
                if found:
                    found.sort()
                    # 用原文里实际出现的那个英文写法（大小写/连字符照原文，如 Xiapu 而不是词库别名 xia pu）
                    add_rules.append((z, found[0][2]))
            ctx_cache[bkey] = add_rules
        smap = _tr_bi_smap(d)
        auto_names = []
        for n in (d.get("names") or []):
            if isinstance(n, dict) and not n.get("in_glossary") and n.get("en") and n.get("zh"):
                auto_names.append((str(n.get("en")).strip(), str(n.get("zh")).strip()))
        nz = _tr_bi_fmt(d.get("zh"), body_text, smap, ctx_cache[bkey], auto_names, bilingual)
        d["zh"] = nz
        if isinstance(d.get("pairs"), list):
            for pr in d["pairs"]:
                if isinstance(pr, dict) and pr.get("zh"):
                    pr["zh"] = _tr_bi_fmt(pr.get("zh"), body_text, smap, ctx_cache[bkey], auto_names, bilingual)
        d["tk"] = _tr_bi_tk_for_file(f, body_text, cfg_base, d)
        try:
            f.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
            updated_keys.add(bkey)
        except Exception:
            continue
    return len(updated_keys)


@app.get("/api/translate/bilingual")
def api_tr_bilingual_get():
    s = load_settings()
    fid = str(request.args.get("file") or "")
    return jsonify({"ok": True,
                    "bilingual": bool(s.get("translate_bilingual", True)),
                    "translated": _tr_bi_translated_count(fid)})


@app.post("/api/translate/bilingual")
def api_tr_bilingual_post():
    body = request.get_json(force=True, silent=True) or {}
    if "bilingual" not in body:
        return jsonify({"error": "缺 bilingual"}), 400
    want = bool(body.get("bilingual"))
    fid = str(body.get("file") or "").strip()
    apply_file = bool(body.get("apply_file"))
    with TR_BI_LOCK:
        s = load_settings()
        changed = bool(s.get("translate_bilingual", True)) != want
        old_bi = bool(s.get("translate_bilingual", True))
        if changed:
            s["translate_bilingual"] = want
            save_settings(s)
        _tr_bi_retag_all_tk(want, old_bi)
        updated = 0
        if apply_file:
            if not fid:
                return jsonify({"error": "未选择当前文档，只改了全局设置"}), 400
            if not load_result(fid):
                return jsonify({"error": "该文档尚无解析结果"}), 404
            updated = _tr_bi_apply_file(fid, want)
    return jsonify({"ok": True, "bilingual": want, "changed": changed, "updated": updated,
                    "translated": _tr_bi_translated_count(fid), "settings": s})


# ---------------------------------------------------------------- 全文翻译（对照阅读）
_TR_RES_MEMO = {}


def _tr_result(fid):
    """译文相关的代码一页要问好几次 result.json：按 mtime 缓存一份，别每块都重读 19MB。"""
    p = result_path(fid)
    try:
        st = p.stat()
    except Exception:
        return None
    key = (int(st.st_mtime), st.st_size)
    hit = _TR_RES_MEMO.get(fid)
    if hit and hit[0] == key:
        return hit[1]
    data = load_result(fid)
    if data is None:
        return None
    if len(_TR_RES_MEMO) > 6:
        _TR_RES_MEMO.clear()
    _TR_RES_MEMO[fid] = (key, data)
    return data


def _tr_need(text):
    """这块要不要译：正文里得有可译的文字（只有数字、只有符号的不送模型，省额度）。"""
    if not text:
        return False
    if _tr_to_is_zh():
        return bool(re.search(r"[A-Za-z]", text))
    return bool(re.search(r"[A-Za-z\u3400-\u9fff]", text))


def _tr_cache_read(fid, idx, bid, cfg, text=None):
    """读一块的译文缓存。text 给了就顺手核对术语指纹：这段正文命中的术语改过，
    这份译文就是旧的，按「没译」处理（重译一次就带上新术语）。"""
    try:
        cp = tr_cache_path(fid, idx, bid, cfg)
    except Exception:
        return None
    if not cp or not cp.exists():
        return None
    try:
        d = json.loads(cp.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(d, dict) or d.get("no_tr"):
        return None
    if text is not None and _tr_stale(d, text, cfg):
        return None
    d.pop("auto", None)
    d.pop("cached", None)
    return d


def _tr_page_view(fid, idx, only_cached=True, force=False):
    """一页的译文。only_cached=True 只读本地缓存（不花额度）；False 把缺的块逐段翻掉。"""
    data = _tr_result(fid) or {}
    pages = data.get("pages") or []
    if idx < 0 or idx >= len(pages):
        return None
    cfg = _tr_cfg()
    engine_on = cfg.get("engine") not in ("", "off", None)
    out, skipped, errors, got = {}, [], [], 0
    xl_map = _tr_xl_map(fid)     # 跨页块的缓存在上一页尾块的坐标上，别按本块坐标找
    for b in pages[idx].get("blocks") or []:
        bid = str(b.get("id"))
        text = str(b.get("content") or "").strip()
        if not _tr_need(text):
            skipped.append(bid)
            continue
        slot = xl_map.get((idx, bid))
        pay = None if force else _tr_cache_read(fid, slot[0] if slot else idx,
                                                slot[1] if slot else bid, cfg,
                                                None if slot else text)
        if pay is None and not only_cached and engine_on:
            try:
                pay = _tr_one(fid, idx, bid, cfg, data=data)
                if pay.get("no_tr"):
                    pay = None
                else:
                    pay.pop("auto", None)
                    got += 1
            except Exception as exc:
                errors.append({"block": bid, "error": str(exc)[:200]})
                pay = None
        if pay:
            out[bid] = pay
    return {"file": fid, "page": idx, "blocks": out, "skipped": skipped,
            "errors": errors, "translated": got, "engine_on": engine_on,
            "total": len(pages[idx].get("blocks") or [])}


@app.get("/api/translate/page")
def api_translate_page():
    """这一页已经缓存的译文（只读，不调引擎）。"""
    fid = str(request.args.get("file") or "")
    try:
        idx = int(request.args.get("page") or 0)
    except Exception:
        idx = 0
    d = _tr_page_view(fid, idx, only_cached=True)
    if d is None:
        return jsonify({"error": "页不存在"}), 404
    return jsonify(d)


@app.post("/api/translate/page")
def api_translate_page_do():
    """把这一页缺的段落逐段翻掉（对照阅读窗滚到哪页就翻哪页）。"""
    body = request.get_json(force=True, silent=True) or {}
    fid = str(body.get("file") or "")
    try:
        idx = int(body.get("page"))
    except Exception:
        return jsonify({"error": "page 必须是整数"}), 400
    force = bool(body.get("force"))
    d = _tr_page_view(fid, idx, only_cached=False, force=force)
    if d is None:
        return jsonify({"error": "页不存在"}), 404
    if not d.get("engine_on"):
        return jsonify({"error": "翻译未开启：请到设置里选一个翻译引擎"}), 400
    return jsonify(d)


TRBOOK = {"jid": "", "fid": ""}


@app.post("/api/translate/book")
def api_translate_book():
    """强制整本翻完（花钱花时间，前端会先弹窗让人确认）。"""
    body = request.get_json(force=True, silent=True) or {}
    fid = str(body.get("file") or "")
    cfg = _tr_cfg()
    if cfg.get("engine") in ("", "off", None):
        return jsonify({"error": "翻译未开启：请到设置里选一个翻译引擎"}), 400
    data = _tr_result(fid)
    if not data or not (data.get("pages") or []):
        return jsonify({"error": "尚无结果"}), 404
    old = JOBS.get(TRBOOK.get("jid") or "")
    if old and old.get("state") == "run" and TRBOOK.get("fid") == fid:
        return jsonify({"ok": True, "job": TRBOOK["jid"], "pages": old.get("total") or 0,
                        "note": "这本书已经在整本翻了"})
    pages = data.get("pages") or []
    n = len(pages)
    jid = job_new("trbook", "全文翻译", n)
    TRBOOK["jid"], TRBOOK["fid"] = jid, fid

    def work():
        j = JOBS[jid]
        j["phase"] = "准备"
        try:
            for i in range(n):
                _job_check(j, "翻第 %d 页" % (i + 1))
                j["phase"] = "第 %d/%d 页" % (i + 1, n)
                try:
                    _tr_page_view(fid, i, only_cached=False)
                except Exception as exc:
                    print("[trbook] p%d %s" % (i + 1, exc), file=sys.stderr)
                j["done"] = i + 1
            j["state"] = "done"
            j["msg"] = "全本译完"
        except JobCancelled:
            j["state"] = "cancelled"
            j["msg"] = "已停止"
        except Exception as exc:
            j["state"] = "error"
            j["error"] = str(exc)[:300]
        finally:
            j["t1"] = time.time()

    threading.Thread(target=work, name="tr-book", daemon=True).start()
    return jsonify({"ok": True, "job": jid, "pages": n})


# ------------------------------------------------------------------ 噪声块治理
NOISE_LABELS = ["header", "footer", "number", "header_image", "footer_image", "seal", "aside_text"]


def load_noise(fid):
    n = _fjson(fid, "noise.json", {})
    return n if isinstance(n, dict) else {}


@app.get("/api/noise/<file_id>")
def api_noise_get(file_id):
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    noise = load_noise(file_id)
    pages = []
    for pi, pg in enumerate(data["pages"]):
        cnt = {lb: 0 for lb in NOISE_LABELS}
        marked = 0
        for b in pg.get("blocks") or []:
            lb = str(b.get("label") or "")
            if lb in cnt:
                cnt[lb] += 1
            if noise.get("%d:%s" % (pi, b.get("id"))):
                marked += 1
        pages.append({"page": pi, "labels": cnt, "marked": marked,
                      "blocks": len(pg.get("blocks") or [])})
    totals = {lb: sum(p["labels"][lb] for p in pages) for lb in NOISE_LABELS}
    return jsonify({"pages": pages, "totals": totals, "marked": len(noise),
                    "labels": NOISE_LABELS})


@app.get("/api/noise/<file_id>/list")
def api_noise_list(file_id):
    """已标噪声的区块明细（用于逐条取消）。"""
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    noise = load_noise(file_id)
    out = []
    for pi, pg in enumerate(data.get("pages") or []):
        for b in pg.get("blocks") or []:
            if noise.get("%d:%s" % (pi, b.get("id"))):
                out.append({"page": pi, "bid": b.get("id"),
                            "label": b.get("label") or "text",
                            "text": ((b.get("content") or "").strip())[:90]})
    out.sort(key=lambda x: (x["page"], str(x["bid"])))
    return jsonify({"items": out, "total": len(out)})


@app.post("/api/noise/<file_id>")
def api_noise_set(file_id):
    body = request.get_json(force=True, silent=True) or {}
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    bid = "" if body.get("bid") is None else str(body.get("bid"))
    if not bid:
        return jsonify({"error": "缺少 bid"}), 400
    _res_n = load_result(file_id)
    _np_n = len((_res_n or {}).get("pages") or [])
    if page < 0 or page >= _np_n:
        return jsonify({"error": "页码超出范围"}), 400
    on = bool(body.get("noise", True))
    noise = load_noise(file_id)
    before = dict(noise)
    k = "%d:%s" % (page, bid)
    if on:
        noise[k] = 1
    else:
        noise.pop(k, None)
    _wjson(file_id, "noise.json", noise)
    if noise != before:
        undo_push(file_id, "noise",
                  ("标为噪声 · 第 %d 页" if on else "取消噪声 · 第 %d 页") % (page + 1),
                  before={"noise": before}, after={"noise": dict(noise)})
    log_change(file_id, "noise", page, bid, "", "noise" if on else "ok",
               "标为噪声" if on else "取消噪声")
    return jsonify({"ok": True, "noise": on, "marked": len(noise)})


@app.post("/api/noise/<file_id>/bulk")
def api_noise_bulk(file_id):
    """按类别批量标记/取消噪声。
    page: 只处理该页（0 起）；缺省或 <0 = 全书。
    preview: true 时只算数、不落盘，用于「将影响 N 块」的确认框。"""
    body = request.get_json(force=True, silent=True) or {}
    labels = [str(x) for x in (body.get("labels") or NOISE_LABELS)]
    on = bool(body.get("noise", True))
    raw_page = body.get("page")
    if raw_page in (None, "", -1, "-1"):
        page = -1
    else:
        try:
            page = int(raw_page)
        except Exception:
            return jsonify({"error": "page 必须是整数"}), 400
    preview = bool(body.get("preview"))
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    before = load_noise(file_id)
    noise = {} if (not on and not preview) else dict(before)
    n = 0
    pages_hit = 0
    for pi, pg in enumerate(data["pages"]):
        if page >= 0 and pi != page:
            continue
        cnt = 0
        for b in pg.get("blocks") or []:
            if str(b.get("label")) in labels:
                k = "%d:%s" % (pi, b.get("id"))
                if on:
                    if preview or not noise.get(k):
                        cnt += 1
                        if not preview:
                            noise[k] = 1
                elif k in before:
                    cnt += 1
                    if not preview:
                        noise.pop(k, None)
        if cnt:
            pages_hit += 1
            n += cnt
    if preview:
        return jsonify({"ok": True, "preview": True, "changed": n, "pages_hit": pages_hit,
                        "marked": len(before), "scope": "page" if page >= 0 else "all", "page": page})
    _wjson(file_id, "noise.json", noise)
    if noise != before:
        undo_push(file_id, "noise",
                  "%s按类别%s噪声（%s）· %d 块" % ("" if page < 0 else "本页·",
                                              "标记" if on else "取消", "/".join(labels), n),
                  before={"noise": before}, after={"noise": dict(noise)})
    log_change(file_id, "noise", -1, "", "", "bulk %s %s page=%d" % ("add" if on else "del", labels, page),
               "按类别批量%s噪声" % ("标记" if on else "取消"))
    return jsonify({"ok": True, "changed": n, "marked": len(noise),
                    "scope": "page" if page >= 0 else "all", "page": page})


@app.post("/api/noise/<file_id>/zone")
def api_noise_zone(file_id):
    """按几何区域批量处理噪声：页眉（顶部 head%）整块落在带内、
    页脚（底部 foot%）整块落在带内。不依赖 OCR 的 label 分类，
    所以「书名页眉被识别成 paragraph_title」这类也能一起收走。"""
    body = request.get_json(force=True, silent=True) or {}
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    on = bool(body.get("noise", True))
    try:
        head = max(0.0, min(40.0, float(body.get("head") or 0))) / 100.0
        foot = max(0.0, min(40.0, float(body.get("foot") or 0))) / 100.0
    except Exception:
        head = foot = 0.0
    if head <= 0 and foot <= 0:
        return jsonify({"error": "请先把页眉或页脚的高度百分比填上"}), 400
    raw_page = body.get("page")
    if raw_page in (None, "", -1, "-1"):
        page = -1
    else:
        try:
            page = int(raw_page)
        except Exception:
            return jsonify({"error": "page 必须是整数"}), 400
    preview = bool(body.get("preview"))
    noise = load_noise(file_id)
    before = dict(noise)
    changed = 0
    detail = {}
    for pi, pg in enumerate(data.get("pages") or []):
        if page >= 0 and pi != page:
            continue
        ph = float(pg.get("height") or 0) or 1.0
        cnt = 0
        for b in pg.get("blocks") or []:
            bb = b.get("bbox") or []
            if len(bb) < 4:
                continue
            try:
                y1, y2 = float(bb[1]), float(bb[3])
                x1, x2 = float(bb[0]), float(bb[2])
            except Exception:
                continue
            if y1 > y2:
                y1, y2 = y2, y1
            # bbox 全 0 或退化（合成块、表格转换块）没有真实坐标，不参与区域判定，
            # 否则会被当成「顶部 0 像素」整片误标
            if (y2 - y1) < 3 or (x2 - x1) < 3:
                continue
            in_head = head > 0 and y2 <= ph * head
            in_foot = foot > 0 and y1 >= ph * (1.0 - foot)
            if not (in_head or in_foot):
                continue
            k = "%d:%s" % (pi, b.get("id"))
            if on:
                if not noise.get(k):
                    if not preview:
                        noise[k] = 1
                    changed += 1
                    cnt += 1
            else:
                if k in noise:
                    if not preview:
                        noise.pop(k, None)
                    changed += 1
                    cnt += 1
        if cnt:
            detail[str(pi)] = cnt
    if preview:
        return jsonify({"ok": True, "preview": True, "changed": changed,
                        "pages_hit": len(detail), "marked": len(before),
                        "scope": "page" if page >= 0 else "all", "page": page,
                        "head": head, "foot": foot})
    _wjson(file_id, "noise.json", noise)
    if noise != before:
        undo_push(file_id, "noise",
                  "%s按区域%s噪声（页眉 %g%% / 页脚 %g%%）· %d 块"
                  % ("" if page < 0 else "本页·", "标记" if on else "取消", head * 100, foot * 100, changed),
                  before={"noise": before}, after={"noise": dict(noise)})
    log_change(file_id, "noise", -1, "", "",
               "zone %s head=%g foot=%g page=%d" % ("add" if on else "del", head * 100, foot * 100, page),
               "按页眉/页脚区域%s噪声" % ("标记" if on else "取消"))
    return jsonify({"ok": True, "changed": changed, "marked": len(noise),
                    "pages": detail, "head": head, "foot": foot,
                    "scope": "page" if page >= 0 else "all", "page": page})


# ------------------------------------------------------------------ 星标内容
def stars_path(file_id):
    return resdir(file_id) / "stars.json"


def load_stars(fid):
    s = _fjson(fid, "stars.json", {})
    return s if isinstance(s, dict) else {}


def _star_seq(s):
    """按 (页, 块内顺序) 排序，PDF 与列表都照这个顺序。"""
    return sorted(s.items(), key=lambda kv: (int(kv[1].get("page") or 0),
                                             float(kv[1].get("y") if kv[1].get("y") is not None else 0),
                                             str(kv[1].get("bid"))))


def star_glossary_hits(text):
    """没译过的块：直接按术语库扫原文，命中就列出来。"""
    t = _norm_lat(text or "")
    out = []
    for e in load_glossary().get("entries") or []:
        for en in e.get("en") or []:
            nv = _norm_lat(en)
            if nv and nv in t:
                out.append("%s（%s）" % (e["zh"], en))
                break
    return out


def star_block_translation(fid, page, bid):
    """取这个块最新的译文缓存（不看当前引擎和术语指纹，谁先译过用谁）。
    手动点的、全文翻译/批量/导出顺手翻的都一样用：译文只有一份缓存，不分是「谁翻的」。
    （auto 只留在文件里做记录，不再决定面板显不显示这份译文。）"""
    d = resdir(fid) / "translate"
    if not d.exists():
        return {}
    pat = re.compile(r"^p%d_%s_.*_v\d+\.json$" % (int(page),
                                                 re.sub(r"[^0-9A-Za-z_-]+", "_", str(bid))[:24]))
    best, best_t = None, -1
    for f in d.iterdir():
        if not pat.match(f.name):
            continue
        try:
            j = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not (j.get("zh") or "").strip():
            continue
        mt = f.stat().st_mtime
        if mt > best_t:
            best, best_t = j, mt
    if not (best or {}).get("zh"):
        # 这条是「跨页同段」里下一页那半句：它的译文存在上一页尾块那份缓存里
        role, link = _xl_role(fid, page, bid)
        if role == "head":
            sub = star_block_translation(fid, int(link.get("from_page") or 0),
                                         str(link.get("from_bid")))
            pairs = sub.get("pairs") or []
            if pairs and any("seg" in p for p in pairs):
                keep = [p for p in pairs if int(p.get("seg") or 0) >= 1]
                if keep:
                    sub = dict(sub, pairs=keep,
                               zh="".join(p.get("zh") or "" for p in keep))
            return sub
        return best or {}
    return _xl_star_trim(best, page, bid)


def _xl_star_trim(j, page, bid):
    """跨页同段的整段译文在星标/导出里只用「属于这一块」的那部分，别把整段重复贴两遍。"""
    xl = (j or {}).get("xl") or {}
    pairs = j.get("pairs") or []
    if not xl or not pairs or not any("seg" in p for p in pairs):
        return j
    mine = 2 if xl.get("mode") == "head" else 0
    keep = [p for p in pairs if int(p.get("seg") or 0) in (mine, 1)]
    if not keep:
        return j
    return dict(j, pairs=keep, zh="".join(p.get("zh") or "" for p in keep))


def _cjk_stats(text):
    s = text or ""
    cjk = len(re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff]", s))
    lat = len(re.findall(r"[A-Za-z]", s))
    return cjk, lat


_TR_DIR_MEMO = {"at": 0.0, "to": "zh"}


def _tr_to_now():
    """当前目标语言（两秒内复用，免得逐块读设置文件）。"""
    import time as _t
    if _t.time() - _TR_DIR_MEMO["at"] > 2.0:
        try:
            _TR_DIR_MEMO["to"] = str(load_settings().get("tr_to") or "zh")
        except Exception:
            _TR_DIR_MEMO["to"] = "zh"
        _TR_DIR_MEMO["at"] = _t.time()
    return _TR_DIR_MEMO["to"]


def _tr_to_is_zh():
    return _tr_to_now() in ("zh", "zh-TW")


def needs_translation(text, cfg=None):
    """这块内容还要不要译：看「原文语言」和「目标语言」一样不一样。

    英文块 + 目标是中文 ⇒ 要译；中文块 + 目标还是中文 ⇒ 不用；中文块 + 目标是英文 ⇒ 要译；
    目标是繁体而原文是中文 ⇒ 也要过一遍（顺手转成繁体）。
    """
    cjk, lat = _cjk_stats(text)
    if not cjk and not lat:
        return False
    to = str((cfg or {}).get("to") or "") or _tr_to_now()
    fam = "zh" if cjk >= lat else "en"
    tgt = "zh" if to in ("zh", "zh-TW") else to
    if to == "zh-TW" and fam == "zh":
        return True
    return fam != tgt


def doc_lang_info(data):
    """整本书的语言倾向：CJK 字符占比 ≥ 0.6 视为中文材料，免翻译。"""
    cjk = lat = 0
    for pg in (data or {}).get("pages") or []:
        for b in pg.get("blocks") or []:
            c, l = _cjk_stats(b.get("content") or "")
            cjk += c
            lat += l
    total = cjk + lat
    ratio = (cjk / float(total)) if total else 0.0
    return {"zh": bool(total and ratio >= 0.6), "zh_ratio": round(ratio, 3),
            "cjk": cjk, "lat": lat}


def _term_key(s):
    """术语去重用的键：去空白、转小写，让「福建」「福建 」「FU-KIEN」算同一条。"""
    return re.sub(r"\s+", "", str(s or "")).lower()


def _tr_text_is_zh(text):
    cjk, lat = _cjk_stats(text)
    return cjk > 0 and cjk >= lat


def star_payload(fid, page, bid, text):
    """一条星标的可展示内容：② 原文 / ③ 译文 / ④ 术语·专名 / 状态标记。"""
    text = (text or "").strip()
    tr = star_block_translation(fid, page, bid)
    zh = (tr.get("zh") or "").strip()
    terms = ["%s（%s）" % (t.get("zh"), t.get("en")) for t in (tr.get("terms") or [])[:10]
             if t.get("zh") and t.get("en")]
    if not terms:
        terms = star_glossary_hits(text)[:10]
    seen_zh = set()
    uniq = []
    for s in terms:                                   # 同一条术语别重复列（富能仁（FRASER）/（MR. FRASER））
        head = _term_key(s.split("（")[0])
        if not head or head in seen_zh:
            continue
        seen_zh.add(head)
        uniq.append(s)
    terms = uniq
    gl = {_term_key(e.get("zh")) for e in (load_glossary().get("entries") or [])}
    if terms:                                         # 术语库里已有的，直接标「已入库」，别再给一颗「入库」钮
        terms = [s if _term_key(s.split("（")[0]) not in gl else s + " · 已入库"
                 for s in terms]
    names = []
    for nm in (tr.get("names") or [])[:8]:
        if not (nm.get("en") and nm.get("zh")):
            continue
        if _term_key(nm["zh"]) in seen_zh:            # 术语里已经有的专名不再重复
            continue
        seen_zh.add(_term_key(nm["zh"]))
        # 专名是否已入库，按当前术语库实时判断（译文记录里那个旧标记会过期，
        # 用户刚在检索/星标面板入库或取消入库时就不准了）
        names.append("%s（%s）%s" % (nm["zh"], nm["en"],
                                     " · 已入库" if _term_key(nm["zh"]) in gl else ""))
    # 已有的译文语言也要跟「目标语言」对得上，否则算没译（改了方向，旧中文译文不能当英文用）
    ok_lang = bool(zh) and (_tr_to_is_zh() or not _tr_text_is_zh(zh))
    return {"text": text, "trans": zh, "terms": terms, "names": names,
            "has_tr": ok_lang, "needs_tr": needs_translation(text),
            "engine": tr.get("engine_name") or ""}


def _star_block(file_id, page, bid):
    data = load_result(file_id) or {}
    pages = data.get("pages") or []
    if 0 <= page < len(pages):
        for b in pages[page].get("blocks") or []:
            if str(b.get("id")) == bid:
                return b
    return None


def _is_img_block(blk, text=""):
    """这条星标是不是「整幅图」：图片类版面标签，或本身没有可识别文字。"""
    lb = str((blk or {}).get("label") or "").lower()
    if any(w in lb for w in ("image", "figure", "chart", "seal", "picture", "photo")):
        return True
    return False


def _star_list_for_fid(file_id, name=""):
    """一本书的星标行（有效 + 回收站），每行带 fid / 出处书名 / 全书页数，方便跨文件清单共用。"""
    data = load_result(file_id)
    if not data:
        return None
    pages = data.get("pages") or []
    book = Path(name).stem if name else file_id
    stars = load_stars(file_id)
    ver = load_verified(file_id)
    trv = load_trv(file_id)
    lang = doc_lang_info(data)
    ver_sets = {p: set(vs or []) for p, vs in ver.items()}
    trv_sets = {p: set(vs or []) for p, vs in trv.items()}
    items, trash = [], []
    for k, v in _star_seq(stars):
        pi, bid = int(v.get("page") or 0), str(v.get("bid"))
        blk = _star_block(file_id, pi, bid)
        text = ((blk or {}).get("content") or v.get("text") or "")
        row = {"key": k, "fid": file_id, "fname": name, "book": book, "npages": len(pages),
               "page": pi, "bid": bid,
               "y": float(v.get("y") if v.get("y") is not None else (((blk or {}).get("bbox") or [0, 0])[1] or 0)),
               "label": (blk or {}).get("label") or v.get("label") or "text",
               "at": v.get("at") or "", "deleted_at": v.get("deleted_at") or "",
               "deleted": bool(v.get("deleted")),
               "gone": blk is None}
        row.update(star_payload(file_id, pi, bid, text))
        # 「检查过」只有一个来源：人工点过「检查」（verified.json，键是 bbox 整数串）。
        # 翻译过不再顺带算检查过 —— 两者完全独立，译没译由 has_tr 那个标在说。
        vkey = bbox_key((blk or {}).get("bbox") or [])
        row["vkey"] = vkey
        row["verified"] = bool(vkey) and vkey in ver_sets.get(str(pi), set())
        row["checked"] = bool(row["verified"])
        row["tv"] = bool(vkey) and vkey in trv_sets.get(str(pi), set())   # 译文核实过没有
        row["is_img"] = _is_img_block(blk, text)
        if row["is_img"]:
            row["page_img"] = "/api/page/%s/%d" % (file_id, pi)
        (trash if row["deleted"] else items).append(row)
    trash.sort(key=lambda x: x.get("deleted_at") or x.get("at") or "", reverse=True)
    items.sort(key=lambda x: (x.get("at") or "",), reverse=True)   # 默认：最新添加在前
    return data, lang, items, trash


@app.get("/api/stars/<file_id>/list")
def api_stars_list(file_id):
    # 带 folder 参数＝文件夹范围（folder='' 或 '__none__' 表示「未分类」）：汇总该文件夹所有已解析书的星标
    if "folder" in request.args:
        folder_raw = request.args.get("folder") or ""
        folder_id = "" if folder_raw in ("", "__none__") else folder_raw
        if folder_id and not any(str(x.get("id")) == folder_id for x in (load_folders() or [])):
            return jsonify({"error": "文件夹不存在"}), 404
        files = _folder_files(folder_id)
        all_items, all_trash, groups_meta = [], [], []
        for it in files:
            fid = it.get("id")
            fn = it.get("name") or fid
            got = _star_list_for_fid(fid, fn)
            if not got:
                continue
            data, _lang, its, trs = got
            groups_meta.append({"id": fid, "name": fn, "pages": len(data.get("pages") or []),
                                "count": len(its)})
            all_items.extend(its)
            all_trash.extend(trs)
        all_items.sort(key=lambda x: (x.get("at") or "",), reverse=True)
        all_trash.sort(key=lambda x: x.get("deleted_at") or x.get("at") or "", reverse=True)
        todo = sum(1 for x in all_items if x["needs_tr"] and not x["has_tr"])
        return jsonify({"items": all_items, "trash": all_trash,
                        "total": len(all_items), "trash_total": len(all_trash),
                        "todo": todo, "lang": {}, "scope": folder_raw,
                        "folder_id": folder_id, "file_count": len(files),
                        "files": groups_meta,
                        "checked": sum(1 for x in all_items if x["checked"]),
                        "translated": sum(1 for x in all_items if x["has_tr"]),
                        "trverified": sum(1 for x in all_items if x.get("tv")),
                        "can_export": bool(all_items) and not todo})

    name = ((get_item(file_id) or {}).get("name") or "")
    got = _star_list_for_fid(file_id, name)
    if not got:
        return jsonify({"error": "尚无结果"}), 404
    data, lang, items, trash = got
    todo = [x for x in items if x["needs_tr"] and not x["has_tr"]]
    return jsonify({"items": items, "trash": trash,
                    "total": len(items), "trash_total": len(trash),
                    "todo": len(todo), "lang": lang,
                    "checked": len([x for x in items if x["checked"]]),
                    "translated": len([x for x in items if x["has_tr"]]),
                    "trverified": len([x for x in items if x.get("tv")]),
                    "can_export": bool(items) and ((lang["zh"] and _tr_to_is_zh()) or not todo)})


@app.post("/api/star/<file_id>")
def api_star_set(file_id):
    body = request.get_json(force=True, silent=True) or {}
    try:
        page = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少 page"}), 400
    bid = "" if body.get("bid") is None else str(body.get("bid"))
    if not bid:
        return jsonify({"error": "缺少 bid"}), 400
    _res_s = load_result(file_id)
    _np_s = len((_res_s or {}).get("pages") or [])
    if page < 0 or page >= _np_s:
        return jsonify({"error": "页码超出范围"}), 400
    on = bool(body.get("star", True))
    stars = load_stars(file_id)
    key = "%d:%s" % (page, bid)
    if on:
        blk = _star_block(file_id, page, bid)
        old = stars.get(key) or {}
        stars[key] = {"page": page, "bid": bid,
                      "label": (blk or {}).get("label") or old.get("label") or "text",
                      "text": (blk or {}).get("content") or body.get("text") or old.get("text") or "",
                      "y": ((blk or {}).get("bbox") or [0, 0, 0, 0])[1],
                      "at": old.get("at") or time.strftime("%Y-%m-%d %H:%M:%S"),
                      "deleted": False}
        stars[key].pop("deleted_at", None)
    elif key in stars:
        stars[key]["deleted"] = True                  # 软删除：进回收站，可恢复
        stars[key]["deleted_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    _wjson(file_id, "stars.json", stars)
    active = sum(1 for v in stars.values() if not v.get("deleted"))
    return jsonify({"ok": True, "star": on, "key": key, "total": active,
                    "trash": len(stars) - active})


@app.post("/api/star/<file_id>/purge")
def api_star_purge(file_id):
    """回收站：彻底删掉某一条，或清空整个回收站。"""
    body = request.get_json(force=True, silent=True) or {}
    stars = load_stars(file_id)
    if body.get("all"):
        stars = {k: v for k, v in stars.items() if not v.get("deleted")}
    else:
        try:
            page = int(body.get("page"))
        except Exception:
            return jsonify({"error": "缺少 page"}), 400
        bid = "" if body.get("bid") is None else str(body.get("bid"))
        if not bid:
            return jsonify({"error": "缺少 bid"}), 400
        if page < 0:
            return jsonify({"error": "页码不能为负"}), 400
        key = "%d:%s" % (page, bid)
        if key in stars and stars[key].get("deleted"):
            stars.pop(key)
    _wjson(file_id, "stars.json", stars)
    active = sum(1 for v in stars.values() if not v.get("deleted"))
    return jsonify({"ok": True, "total": active, "trash": len(stars) - active})


# ------------------------------------------------ 多关键词检索页：命中的块 → 同款 PDF
def load_kwview(fid):
    """哪些块在这个人手上「看过了」（看过=逐条核过原文与译文，才允许常规导出）。"""
    return _fjson(fid, "kwview.json", {})


def kw_parse(raw):
    """关键词：逗号、顿号、句号、分号、斜杠、换行当分隔符；空格不当分隔符（留在词内，按柔性空格匹配）。"""
    out = []
    for s in re.split(r"[，,、。;；|/\r\n]+", raw or ""):
        s = s.strip()
        if s and s not in out:
            out.append(s)
    return out[:20]


def _kw_norm(s):
    """把空格、连字符、破折号、间隔号统一成一个空格，好让「fuh kien」匹配到「Fuh-kien」。"""
    return re.sub(r"[\s\-–—_·]+", " ", (s or "").lower())


@app.get("/api/kw/search/<file_id>")
def api_kw_search(file_id):
    """整本书按多个关键词检索：任一命中就列出（不区分大小写，噪声块不算）。"""
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    kws = kw_parse(request.args.get("kw") or "")
    if not kws:
        return jsonify({"file": file_id, "kws": [], "items": [], "total": 0})
    low = [_kw_norm(k) for k in kws]
    items = _kw_scan(file_id, kws, low)
    return jsonify({"file": file_id, "kws": kws, "items": items, "total": len(items)})


@app.post("/api/kw/view")
def api_kw_view():
    """标记「看过 / 取消看过」，按块持久化，刷新页面也记得。"""
    body = request.get_json(force=True, silent=True) or {}
    fid = str(body.get("file") or "")
    keys = [str(k) for k in (body.get("keys") or []) if str(k)]
    if not fid:
        return jsonify({"error": "缺 file"}), 400
    if not keys:
        return jsonify({"error": "缺 keys"}), 400
    on = bool(body.get("viewed", True))
    view = load_kwview(fid)
    for k in keys:
        if on:
            view[k] = {"viewed": True, "at": time.strftime("%Y-%m-%d %H:%M:%S")}
        else:
            view.pop(k, None)
    _wjson(fid, "kwview.json", view)
    return jsonify({"ok": True,
                    "viewed": sum(1 for v in view.values() if v.get("viewed"))})


def build_kw_pdf(file_id, keys, kw="", plain=False):
    """检索命中清单排成 PDF：版式与「导出星标 PDF」完全一致（①截图 ②原文 ③译文 ④术语 ⑤来源）。
    plain=True：只要「原文 + 识别文本」，不出译文栏，也不检查翻译是否做完。"""
    import star_pdf                                   # 懒加载，避免拖慢启动
    data = load_result(file_id)
    if not data:
        raise RuntimeError("尚无解析结果")
    pages = data.get("pages") or []
    lang = doc_lang_info(data)
    item = get_item(file_id)
    fname = Path(item["name"]).stem if item else file_id
    imgs, engine = {}, ""
    items, todo = [], []
    for key in keys:
        try:
            pi_s, bid = str(key).split(":", 1)
            pi = int(pi_s)
        except Exception:
            continue
        if pi < 0 or pi >= len(pages):
            continue
        pg = pages[pi]
        blk = None
        for b in pg.get("blocks") or []:
            if str(b.get("id")) == bid:
                blk = b
                break
        text = ((blk or {}).get("content") or "").strip()
        if not text:
            continue
        pl = star_payload(file_id, pi, bid, text)
        if pl["needs_tr"] and not pl["has_tr"] and (not lang["zh"] or not _tr_to_is_zh()) and not plain:
            todo.append("第 %d 页「%s」" % (pi + 1, (blk or {}).get("label") or "text"))
        if not engine and pl.get("engine"):
            engine = pl["engine"]
        crop = None
        bb = (blk or {}).get("bbox")
        if bb and len(bb) == 4:
            try:
                if pi not in imgs:
                    imgs[pi] = _render_page(file_id, pi, 1.6)
                im = imgs[pi]
                f = im.width / float(pg.get("width") or im.width)
                pad = 3
                x0, y0, x1, y1 = [float(x) for x in bb]
                crop = im.crop((max(0, int(x0 * f) - pad), max(0, int(y0 * f) - pad),
                                min(im.width, int(x1 * f) + pad), min(im.height, int(y1 * f) + pad)))
            except Exception:
                crop = None
        items.append({"page": pi, "bid": bid,
                      "label": blk.get("label") if blk else "text",
                      "crop": crop, "text": text,
                      "trans": "" if plain else pl["trans"],
                      "no_tr": True if plain else (not pl["needs_tr"]),   # 这一条本身是中文：不出 ③ 译文栏
                      "terms": [t.replace(" · 已入库", "") for t in pl["terms"][:8]],
                      "names": [n.replace(" · 已入库", "") for n in pl["names"][:6]]})
    if not items:
        raise RuntimeError("检索到的内容都不在当前结果里了（可能重新解析过）")
    if todo:
        raise RuntimeError("还有 %d 条没翻译（%s%s）。先用「没看过·机翻并导出」翻完，或逐条译好再导出。"
                           % (len(todo), "、".join(todo[:3]), "…" if len(todo) > 3 else ""))
    dest = resdir(file_id) / ("kw_plain.pdf" if plain else "kw.pdf")
    star_pdf.build_pdf(items, fname, len(pages), "" if lang["zh"] else engine, str(dest),
                       no_tr=True if plain else lang["zh"],
                       title="关键词检索原文汇编" if plain else "关键词检索汇编", count_word="命中",
                       extra=(" · 关键词：%s" % " ".join(kw_parse(kw))) if kw else "")
    return dest


@app.get("/api/kw/export/<file_id>")
def api_kw_export(file_id):
    keys = [s for s in (request.args.get("keys") or "").split(",") if s]
    if not keys:
        return jsonify({"error": "没有命中内容可导出"}), 400
    plain = (request.args.get("plain") or "") in ("1", "true", "yes")
    try:
        p = build_kw_pdf(file_id, keys, request.args.get("kw") or "", plain=plain)
    except Exception as exc:
        return jsonify({"error": "检索 PDF 生成失败：" + str(exc)}), 400
    item = get_item(file_id)
    name = Path(item["name"] if item else file_id).stem
    return send_file(str(p), mimetype="application/pdf", as_attachment=True,
                     download_name=("%s_检索原文.pdf" if plain else "%s_检索.pdf") % name)


# ------------------------------------------ 文件夹级多关键词检索（多文件一次导出）
def _kw_tr_map(fid):
    """本文件「块 → 最新译文」：手动点翻的、全文翻译/批量顺手翻的都算（译文只有一份缓存）。
    检索要能搜到中文译文，光扫识别原文是搜不到「哈钦」这种译名的。"""
    d = resdir(fid) / "translate"
    if not d.is_dir():
        return {}
    best = {}
    try:
        files = [f for f in d.iterdir()
                 if f.name.startswith("p") and re.search(r"_v\d+\.json$", f.name)]
    except Exception:
        return {}
    for f in files:
        try:
            j = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        zh = (j.get("zh") or "").strip()
        if not zh:
            continue
        try:
            key = "%d:%s" % (int(j.get("page") or 0), str(j.get("block") or ""))
        except Exception:
            continue
        mt = f.stat().st_mtime
        if key not in best or mt > best[key][0]:
            best[key] = (mt, zh)
    return {k: v[1] for k, v in best.items()}


def _kw_scan(fid, kws, low):
    """单本文件按关键词扫块，返回 items（不含文件信息，调用方自己补）。
    识别原文命中、人工译文命中都算（译文命中会标 via=trans）。"""
    data = load_result(fid) or {}
    noise = load_noise(fid)
    view = load_kwview(fid)
    stars = load_stars(fid)
    trv = load_trv(fid)
    trmap = _kw_tr_map(fid)
    out = []
    for pi, pg in enumerate(data.get("pages") or []):
        for blk in pg.get("blocks") or []:
            bid = str(blk.get("id"))
            if noise.get("%d:%s" % (pi, bid)):
                continue
            text = (blk.get("content") or "").strip()
            if not text:
                continue
            key = "%d:%s" % (pi, bid)
            tl = _kw_norm(text)
            hit = [kws[i] for i, k in enumerate(low) if k in tl]
            zh = trmap.get(key) or ""
            tr_hit = [kws[i] for i, k in enumerate(low) if k in _kw_norm(zh)] if zh else []
            if not hit and not tr_hit:
                continue
            pl = star_payload(fid, pi, bid, text)
            stored = bool((view.get(key) or {}).get("viewed"))
            auto_seen = False            # 有译文不再顺带算「检查过」：检查只看人工标过没有
            st_row = stars.get(key) or {}
            row = {"key": key, "page": pi, "bid": bid,
                   "label": blk.get("label") or "text",
                   "viewed": stored, "auto_seen": auto_seen, "hit": hit,
                   "tr_hit": tr_hit,
                   "via": "both" if (hit and tr_hit) else ("trans" if tr_hit else "text"),
                   "starred": bool(st_row) and not st_row.get("deleted"),
                   "tv": bbox_key(blk.get("bbox") or []) in set(trv.get(str(pi)) or [])}
            row.update(pl)
            out.append(row)
    return out


def _folder_files(folder):
    """某个文件夹下的文件（不含归档）。folder='' 表示未分类。"""
    out = []
    for it in load_index():
        if (it.get("folder") or "") != (folder or ""):
            continue
        if it.get("archived"):
            continue
        out.append(it)
    return out


def _file_parsed(fid):
    try:
        return bool((load_result(fid) or {}).get("pages"))
    except Exception:
        return False


@app.get("/api/kw/folder_search")
def api_kw_folder_search():
    """一个文件夹里的所有文件一起检索：任一关键词命中就列出来。
    有文件还没识别时返回 409 + 名单，前端据此提示「需要识别」。"""
    folder = request.args.get("folder") or ""
    files = _folder_files(folder)
    if not files:
        return jsonify({"error": "这个文件夹里还没有文件"}), 400
    unparsed = [{"id": it["id"], "name": it["name"]}
                for it in files if not _file_parsed(it["id"])]
    if unparsed:
        return jsonify({"error": "还有 %d 个文件没识别，识别完才能检索" % len(unparsed),
                        "unparsed": unparsed, "file_count": len(files)}), 409
    kws = kw_parse(request.args.get("kw") or "")
    low = [_kw_norm(k) for k in kws]
    groups, total, seen, todo = [], 0, 0, 0
    for it in files:
        data = load_result(it["id"]) or {}
        items = _kw_scan(it["id"], kws, low) if kws else []
        for x in items:
            x["fid"] = it["id"]
            x["file"] = it["name"]
            x["book"] = Path(it["name"]).stem
        seen += sum(1 for x in items if x.get("viewed"))
        todo += sum(1 for x in items if x.get("needs_tr") and not x.get("has_tr"))
        groups.append({"id": it["id"], "name": it["name"],
                       "pages": len(data.get("pages") or []),
                       "count": len(items), "items": items})
        total += len(items)
    return jsonify({"folder": folder, "kws": kws, "files": groups, "total": total,
                    "file_count": len(files), "viewed": seen, "todo_tr": todo})


# ---- 后台任务（导出类统一走它，前端拿进度条） ----
JOBS = {}
JOB_KEEP = 60


def job_new(kind, title, total=0):
    jid = uuid.uuid4().hex[:12]
    JOBS[jid] = {"id": jid, "kind": kind, "title": title, "state": "run",
                 "phase": "准备", "done": 0, "total": total, "msg": "",
                 "path": "", "name": "", "error": "", "t0": time.time(), "t1": 0,
                 "cancel": False}
    if len(JOBS) > JOB_KEEP:
        for k in sorted(JOBS, key=lambda x: JOBS[x]["t0"])[:len(JOBS) - JOB_KEEP]:
            JOBS.pop(k, None)
    _prune_kwjob()
    return jid


def _prune_kwjob(keep=8, hours=6):
    """后台任务目录会堆一堆几 MB～几十 MB 的 PDF：留最近 8 个、6 小时内的，其余清掉。"""
    try:
        d = RESULTS / "_kwjob"
        if not d.is_dir():
            return
        files = sorted(d.glob("*.pdf"), key=lambda p: p.stat().st_mtime, reverse=True)
        cut = time.time() - hours * 3600
        for i, p in enumerate(files):
            try:
                if i >= keep or p.stat().st_mtime < cut:
                    p.unlink()
            except Exception:
                pass
    except Exception:
        pass


@app.get("/api/job/<jid>")
def api_job(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify({"error": "任务不存在或已过期"}), 404
    d = {k: j[k] for k in ("id", "kind", "title", "state", "phase", "done", "total",
                           "msg", "error", "name")}
    d["elapsed"] = round((j["t1"] or time.time()) - j["t0"], 1)
    return jsonify(d)


@app.get("/api/job/<jid>/file")
def api_job_file(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify({"error": "任务不存在或已过期"}), 404
    p = Path(j["path"]) if j.get("path") else None
    if j["state"] != "done" or not p or not p.exists():
        return jsonify({"error": "文件还没准备好（%s）" % (j.get("phase") or "")}), 409
    return send_file(str(p), as_attachment=True, download_name=j["name"] or p.name)


class JobCancelled(Exception):
    """用户在进度条上点了「取消导出」：worker 里每到一条就检查一次，直接脱身。"""


def _job_check(j, where=""):
    if j.get("cancel"):
        raise JobCancelled("用户取消" + ("（%s）" % where if where else ""))


@app.post("/api/job/<jid>/cancel")
def api_job_abort(jid):
    """取消一个后台导出任务：置标志位，worker 在下一条之后停手并删掉半成品 PDF。"""
    j = JOBS.get(jid)
    if not j:
        return jsonify({"error": "任务不存在或已过期"}), 404
    if j["state"] in ("done", "error", "cancelled"):
        return jsonify({"ok": True, "state": j["state"], "note": "已经结束了"})
    j["cancel"] = True
    j["msg"] = "正在停止…"
    return jsonify({"ok": True, "state": j["state"]})


def _tr_one(fid, idx, bid, cfg, data=None, force=False, auto=True, extra=None):
    """翻一块并写缓存。auto 只是记一笔「这次是批量/全文顺手翻的」，不影响以后到处直接读这份译文：
    同一块只有一份缓存，手动点的和顺手翻的一视同仁（想重译就 force）。
    data 可由调用方传入（整页/整本翻时不必每块都重读一遍 result.json）；
    force=True 不认旧缓存（术语改了要重译时用）；extra 里的字段会并进译文对象。"""
    data = data if data is not None else (load_result(fid) or {})
    pages = data.get("pages") or []
    if idx < 0 or idx >= len(pages):
        raise RuntimeError("页码越界")
    blk = next((b for b in (pages[idx].get("blocks") or [])
                if str(b.get("id")) == bid), None)
    if not blk:
        raise RuntimeError("找不到该块")
    text = str(blk.get("content") or "").strip()
    if not text:
        return {"no_tr": True}
    if _tr_to_is_zh() and not re.search(r"[A-Za-z]", text):
        return {"no_tr": True}
    if not _tr_to_is_zh() and not re.search(r"[A-Za-z\u3400-\u9fff]", text):
        return {"no_tr": True}
    # 跨页同段：和 /api/translate 同一套规矩（拼整句送模型、共用尾块缓存）
    role, link = _xl_role(fid, idx, bid)
    tail_text, head_text, xl = text, "", None
    if role == "tail":
        o_p, o_b = int(link.get("to_page") or 0), str(link.get("to_bid"))
        other = _xl_text_of(data, o_p, o_b)
        if other:
            head_text = other
            xl = {"mode": "tail", "page": o_p, "bid": o_b, "other": other[:140]}
    elif role == "head":
        o_p, o_b = int(link.get("from_page") or 0), str(link.get("from_bid"))
        other = _xl_text_of(data, o_p, o_b)
        if other:
            tail_text, head_text = other, text      # 上一页尾块在前，本块接着在后
            xl = {"mode": "head", "page": o_p, "bid": o_b, "other": other[-140:]}
    body_text = _xl_join(tail_text, head_text) if xl else text
    c_page, c_bid = (xl["page"], xl["bid"]) if (xl and xl["mode"] == "head") else (idx, bid)
    cp = None
    try:
        cp = tr_cache_path(fid, c_page, c_bid, cfg)
    except Exception:
        cp = None
    if cp and cp.exists() and not force:
        try:
            d = json.loads(cp.read_text(encoding="utf-8"))
            if xl:
                d["xl"] = xl
            return d
        except Exception:
            pass
    out = translate_block(body_text, cfg, tail=(tail_text if xl else None))
    out.update({"ok": True, "file": fid, "page": idx, "block": bid, "cached": False,
                "auto": bool(auto)})
    if extra:
        out.update(extra)
    out["tk"] = _tr_tkey(body_text, cfg)      # 这块译文是按哪版术语翻的
    if xl:
        out["xl"] = xl
    if cp:
        try:
            cp.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
        _tr_prune(fid, idx, bid, cp)
    return out


def _build_multi_kw_items(keys, plain=False, on_progress=None):
    """keys = [(fid, key)]，按顺序拼成 star_pdf 的 items（带每条的出处书名）。
    plain=True：只要「原文截图 + 识别文本」，不出译文栏。
    on_progress(i, total)：每处理完一条回调一次（裁图很慢，前端靠它显示真实进度）。"""
    items = []
    page_cache, img_cache = {}, {}
    total = len(keys)
    for idx, (fid, key) in enumerate(keys, 1):
        if on_progress:
            try:
                on_progress(idx, total)
            except Exception as _e:
                if type(_e).__name__ == "JobCancelled":
                    raise              # 用户点了「取消导出」：别被这里的兜底吞掉
                pass
        try:
            pi_s, bid = str(key).split(":", 1)
            pi = int(pi_s)
        except Exception:
            continue
        if fid not in page_cache:
            page_cache[fid] = (load_result(fid) or {}).get("pages") or []
        pages = page_cache[fid]
        if pi < 0 or pi >= len(pages):
            continue
        pg = pages[pi]
        blk = next((b for b in pg.get("blocks") or [] if str(b.get("id")) == bid), None)
        text = ((blk or {}).get("content") or "").strip()
        if not text:
            continue
        pl = star_payload(fid, pi, bid, text)
        crop = None
        bb = (blk or {}).get("bbox")
        if bb and len(bb) == 4:
            try:
                ck = (fid, pi)
                if ck not in img_cache:
                    img_cache[ck] = _render_page(fid, pi, 1.6)
                im = img_cache[ck]
                f = im.width / float(pg.get("width") or im.width)
                pad = 3
                x0, y0, x1, y1 = [float(x) for x in bb]
                crop = im.crop((max(0, int(x0 * f) - pad), max(0, int(y0 * f) - pad),
                                min(im.width, int(x1 * f) + pad),
                                min(im.height, int(y1 * f) + pad)))
            except Exception:
                crop = None
        it = get_item(fid)
        items.append({"page": pi, "bid": bid,
                      "book": Path(it["name"]).stem if it else fid,
                      "label": blk.get("label") if blk else "text",
                      "crop": crop, "text": text,
                      "engine": pl.get("engine") or "",
                      "trans": "" if plain else pl["trans"],
                      "no_tr": True if plain else (not pl["needs_tr"]),
                      "terms": [t.replace(" · 已入库", "") for t in pl["terms"][:8]],
                      "names": [n.replace(" · 已入库", "") for n in pl["names"][:6]]})
    return items


def _kw_need_translate(pairs):
    """挑出「有英文、还没译文」的条目：[(fid, key)]"""
    need = []
    for fid, key in pairs:
        try:
            pi = int(str(key).split(":", 1)[0])
            bid = str(key).split(":", 1)[1]
        except Exception:
            continue
        text = ""
        for b in ((load_result(fid) or {}).get("pages") or [])[pi:pi + 1]:
            for blk in b.get("blocks") or []:
                if str(blk.get("id")) == bid:
                    text = (blk.get("content") or "").strip()
        if not text or not needs_translation(text):
            continue
        if star_block_translation(fid, pi, bid).get("zh"):
            continue
        need.append((fid, key))
    return need


def _kw_export_worker(jid, pairs, kws, translate_missing, plain, out_name,
                      file_name, total_pages, no_tr, title, extra=""):
    """检索结果 → PDF 的后台任务：翻译 / 裁图 / 排版 三步都往 j 里写细进度，
    前端进度条就是靠 done/total 一格格走的。"""
    j = JOBS[jid]
    try:
        cfg = _tr_cfg()
        # ① 需要翻译的先整批翻（不译就没有 ③ 栏）
        if translate_missing and not plain:
            need = _kw_need_translate(pairs)
            j["phase"] = "逐条翻译"
            j["total"] = len(need)
            j["done"] = 0
            j["msg"] = "需要翻 %d 条" % len(need)
            failed = 0
            for i, (fid, key) in enumerate(need, 1):
                _job_check(j, "翻译")          # 点了取消：下一条之前就停
                pi = int(str(key).split(":", 1)[0])
                bid = str(key).split(":", 1)[1]
                try:
                    _tr_one(fid, pi, bid, cfg)
                except Exception:
                    failed += 1
                j["done"] = i
                j["msg"] = "已译 %d / %d%s" % (i, len(need),
                                               "（失败 %d）" % failed if failed else "")
            if failed:
                j["msg"] = "翻译完成 %d 条，失败 %d 条（引擎忙或额度不足）" % (len(need) - failed, failed)
        # ② 逐条裁原文截图（最慢的一步，一条一格）
        j["phase"] = "整理原文截图"
        j["total"] = len(pairs)
        j["done"] = 0
        j["msg"] = "共 %d 条" % len(pairs)

        def _on_item(i, n):
            _job_check(j, "截图")              # 慢步骤：每条都看一眼要不要停
            j["done"] = i
            j["total"] = n
            j["msg"] = "第 %d / %d 条" % (i, n)

        items = _build_multi_kw_items(pairs, plain=plain, on_progress=_on_item)
        if not items:
            raise RuntimeError("检索到的内容都不在了（可能重新解析过）")
        # ③ 排版成 PDF（一页一格）
        j["phase"] = "排版 PDF"
        j["total"] = len(items)
        j["done"] = 0
        j["msg"] = "第 0 / %d 页" % len(items)

        def _on_page(n, tot):
            _job_check(j, "排版")              # 每排一页也看一眼
            if tot == 0:                      # star_pdf 表示「条目都排完了，正在合并文件」
                j["phase"] = "打包 PDF"
                j["total"] = 0
                j["done"] = 0
                j["msg"] = "正在合并成 PDF 文件…"
                return
            j["done"] = n
            j["total"] = tot
            j["msg"] = "第 %d / %d 页" % (n, tot)

        import star_pdf
        outdir = RESULTS / "_kwjob"
        outdir.mkdir(parents=True, exist_ok=True)
        dest = outdir / ("%s.pdf" % jid)
        engine = next((x.get("engine") for x in items if x.get("engine")), "")
        star_pdf.build_pdf(items, file_name, total_pages, engine, str(dest),
                           no_tr=no_tr, title=title, count_word="命中",
                           extra=extra, on_progress=_on_page)
        j["path"] = str(dest)
        j["name"] = out_name
        j["done"] = j["total"]
        j["state"] = "done"
        j["phase"] = "完成"
    except JobCancelled:
        j["state"] = "cancelled"
        j["phase"] = "已取消"
        j["msg"] = "已取消导出（没生成文件）"
        j["total"] = 0
        j["done"] = 0
        try:
            half = RESULTS / "_kwjob" / ("%s.pdf" % jid)
            if half.exists():
                half.unlink()
        except Exception:
            pass
    except Exception as exc:
        j["state"] = "error"
        j["error"] = str(exc)
        j["phase"] = "失败"
    finally:
        j["t1"] = time.time()


def _folder_kw_worker(jid, folder_name, kws, keys, translate_missing, plain=False):
    _kw_export_worker(jid, list(keys), kws, translate_missing, plain,
                      ("%s_检索原文.pdf" if plain else "%s_检索汇编.pdf") % (folder_name or "未分类"),
                      folder_name or "未分类", 0, True if plain else False,
                      "文件夹关键词检索原文汇编" if plain else "文件夹关键词检索汇编",
                      extra=(" · 关键词：%s" % " ".join(kws)) if kws else "")


@app.post("/api/kw/export_job")
def api_kw_export_job():
    """单本书的检索导出（带细进度）：body {file, keys[], kw, plain, translate}"""
    body = request.get_json(force=True, silent=True) or {}
    fid = str(body.get("file") or "")
    keys = [str(k) for k in (body.get("keys") or []) if str(k)]
    if not fid or not keys:
        return jsonify({"error": "没有命中内容可导出"}), 400
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无解析结果"}), 400
    plain = bool(body.get("plain"))
    lang = doc_lang_info(data)
    item = get_item(fid)
    stem = Path(item["name"]).stem if item else fid
    jid = job_new("kwexport", "检索导出", len(keys))
    kws = kw_parse(body.get("kw") or "")
    threading.Thread(target=_kw_export_worker,
                     args=(jid, [(fid, k) for k in keys], kws,
                           bool(body.get("translate")), plain,
                           ("%s_检索原文.pdf" if plain else "%s_检索.pdf") % stem,
                           stem, len(data.get("pages") or []),
                           True if plain else lang["zh"],
                           "关键词检索原文汇编" if plain else "关键词检索汇编",
                           (" · 关键词：%s" % " ".join(kws)) if kws else ""),
                     daemon=True).start()
    return jsonify({"ok": True, "job": jid, "count": len(keys)})


@app.post("/api/kw/folder_export")
def api_kw_folder_export():
    body = request.get_json(force=True, silent=True) or {}
    folder = str(body.get("folder") or "")
    keys = []
    for pair in (body.get("keys") or []):
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            keys.append((str(pair[0]), str(pair[1])))
    if not keys:
        return jsonify({"error": "没有命中内容可导出"}), 400
    files = {it["id"]: it for it in _folder_files(folder)}
    bad = [fid for fid, _ in keys if fid not in files]
    if bad:
        return jsonify({"error": "有 %d 个待导出内容不在这个文件夹里了" % len(bad)}), 400
    fname = ""
    if folder:
        fo = next((x for x in (load_folders() or []) if str(x.get("id")) == folder), None)
        fname = (fo or {}).get("name") or folder
    jid = job_new("kwfolder", "文件夹检索导出", len(keys))
    kws = kw_parse(body.get("kw") or "")
    plain = bool(body.get("plain"))
    t = threading.Thread(target=_folder_kw_worker,
                         args=(jid, fname, kws, keys, bool(body.get("translate")), plain),
                         daemon=True)
    t.start()
    return jsonify({"ok": True, "job": jid, "count": len(keys)})


def build_star_pdf(file_id, keys=None, plain=False):
    """把星标内容排成 PDF（① 截图 / ② 原文 / ③ 译文 + ④ 术语 + ⑤ 来源）。
    keys = 只排这几条（清单里勾选导出用）；None / 空 = 全部星标。
    plain=True = 只排「① 原文截图 + ② 识别文字」两栏，不排译文、也不因为没有译文拦人
    （跟多关键词检索的「导出原文+识别文字 PDF（无译文）」一个口径）。"""
    import star_pdf                                   # 懒加载，避免拖慢启动
    data = load_result(file_id)
    if not data:
        raise RuntimeError("尚无解析结果")
    stars = {k: v for k, v in load_stars(file_id).items() if not v.get("deleted")}
    if not stars:
        raise RuntimeError("还没有星标内容")
    if keys:
        keep = {str(k) for k in keys}
        stars = {k: v for k, v in stars.items() if str(k) in keep}
        if not stars:
            raise RuntimeError("勾选的条目已经不在星标里了，刷新一下清单再勾")
    pages = data.get("pages") or []
    lang = doc_lang_info(data)
    item = get_item(file_id)
    fname = Path(item["name"]).stem if item else file_id
    imgs, engine = {}, ""
    items, todo = [], []
    for key, v in _star_seq(stars):
        pi = int(v.get("page") or 0)
        bid = str(v.get("bid"))
        if pi < 0 or pi >= len(pages):
            continue
        pg = pages[pi]
        blk = None
        for b in pg.get("blocks") or []:
            if str(b.get("id")) == bid:
                blk = b
                break
        text = (v.get("text") or (blk or {}).get("content") or "").strip()
        if blk is not None:
            text = ((blk.get("content") or "").strip()) or text
        pl = star_payload(file_id, pi, bid, text)
        if (not plain) and pl["needs_tr"] and not pl["has_tr"] and (not lang["zh"] or not _tr_to_is_zh()):
            todo.append("第 %d 页「%s」" % (pi + 1, (v.get("label") or "text")))
        if not engine and pl.get("engine"):
            engine = pl["engine"]
        terms = [t.replace(" · 已入库", "") for t in pl["terms"][:8]]   # PDF 里不印「已入库」，只印术语
        names = [n.replace(" · 已入库", "") for n in pl["names"][:6]]
        if _is_img_block(blk, text):
            # 图片类星标：导出整页原图，不排 ② 原文 / ③ 译文
            try:
                if pi not in imgs:
                    imgs[pi] = _render_page(file_id, pi, 1.6)
                items.append({"page": pi, "bid": bid,
                              "label": blk.get("label") if blk else v.get("label"),
                              "full_page": imgs[pi], "text": text,
                              "trans": "", "no_tr": True,
                              "terms": [], "names": []})
            except Exception:
                pass
            continue
        # ① 原页截图：按块 bbox 裁，四周留一点余量
        crop = None
        bb = (blk or {}).get("bbox")
        if bb and len(bb) == 4:
            try:
                if pi not in imgs:
                    imgs[pi] = _render_page(file_id, pi, 1.6)
                im = imgs[pi]
                f = im.width / float(pg.get("width") or im.width)
                pad = 3
                x0, y0, x1, y1 = [float(x) for x in bb]
                crop = im.crop((max(0, int(x0 * f) - pad), max(0, int(y0 * f) - pad),
                                min(im.width, int(x1 * f) + pad), min(im.height, int(y1 * f) + pad)))
            except Exception:
                crop = None
        items.append({"page": pi, "bid": bid,
                      "label": blk.get("label") if blk else v.get("label"),
                      "crop": crop, "text": text,
                      "trans": "" if plain else pl["trans"],
                      "no_tr": True if plain else (not pl["needs_tr"]),   # 中文条目 / 无译文版：不出 ③ 译文栏
                      "terms": terms, "names": names})
    if not items:
        raise RuntimeError("星标内容都不在当前结果里了（可能重新解析过）")
    if todo:
        raise RuntimeError("还有 %d 条星标没翻译（%s%s）。先把它们译完、看过一遍再导出，免得漏内容。"
                           % (len(todo), "、".join(todo[:3]), "…" if len(todo) > 3 else ""))
    dest = resdir(file_id) / "stars.pdf"
    star_pdf.build_pdf(items, fname, len(pages), "" if lang["zh"] else engine, str(dest),
                       no_tr=lang["zh"])
    return dest


def _build_star_items(pairs, plain=False, on_progress=None):
    """把 [(fid, key)] 按给定顺序拼成 star_pdf items（跨文件星标导出用，支持整页图片星标）。
    返回 (items, todo_list)：todo_list 是还没翻译的非中文星标说明。"""
    items, todo = [], []
    page_cache, img_cache = {}, {}
    total = len(pairs)
    for idx, (fid, key) in enumerate(pairs, 1):
        if on_progress:
            try:
                on_progress(idx, total)
            except Exception as _e:
                if type(_e).__name__ == "JobCancelled":
                    raise
        try:
            pi_s, bid = str(key).split(":", 1)
            pi = int(pi_s)
        except Exception:
            continue
        if pi < 0:
            continue
        if fid not in page_cache:
            page_cache[fid] = (load_result(fid) or {}).get("pages") or []
        pages = page_cache[fid]
        if pi >= len(pages):
            continue
        pg = pages[pi]
        blk = next((b for b in pg.get("blocks") or [] if str(b.get("id")) == bid), None)
        if blk is None:
            continue
        text = ((blk.get("content") or "").strip())
        if not text and not _is_img_block(blk, text):
            continue
        pl = star_payload(fid, pi, bid, text)
        if (not plain) and pl["needs_tr"] and not pl["has_tr"]:
            todo.append("《%s》第 %d 页" % ((get_item(fid) or {}).get("name", fid)[:20], pi + 1))
        it = get_item(fid)
        book = Path(it["name"]).stem if it else fid
        terms = [t.replace(" · 已入库", "") for t in pl["terms"][:8]]
        names = [n.replace(" · 已入库", "") for n in pl["names"][:6]]
        ck = (fid, pi)
        if _is_img_block(blk, text):
            try:
                if ck not in img_cache:
                    img_cache[ck] = _render_page(fid, pi, 1.6)
                items.append({"page": pi, "bid": bid, "book": book,
                              "label": blk.get("label") or "image",
                              "full_page": img_cache[ck], "text": text,
                              "trans": "", "no_tr": True, "engine": pl.get("engine") or "",
                              "terms": [], "names": []})
            except Exception as _e:
                if type(_e).__name__ == "JobCancelled":
                    raise
            continue
        crop = None
        bb = blk.get("bbox")
        if bb and len(bb) == 4:
            try:
                if ck not in img_cache:
                    img_cache[ck] = _render_page(fid, pi, 1.6)
                # 只缓存最近几页，避免几百条星标把内存吃满
                if len(img_cache) > 6:
                    for old_ck in list(img_cache.keys())[:-6]:
                        img_cache.pop(old_ck, None)
                im = img_cache[ck]
                f = im.width / float(pg.get("width") or im.width)
                pad = 3
                x0, y0, x1, y1 = [float(x) for x in bb]
                crop = im.crop((max(0, int(x0 * f) - pad), max(0, int(y0 * f) - pad),
                                min(im.width, int(x1 * f) + pad), min(im.height, int(y1 * f) + pad)))
            except Exception:
                crop = None
        items.append({"page": pi, "bid": bid, "book": book,
                      "label": blk.get("label") or "text",
                      "crop": crop, "text": text,
                      "engine": pl.get("engine") or "",
                      "trans": "" if plain else pl["trans"],
                      "no_tr": True if plain else (not pl["needs_tr"]),
                      "terms": terms, "names": names})
    return items, todo


def _star_export_worker(jid, pairs, translate_missing, plain, scope_stem, single_pages, multi):
    """星标 PDF 后台导出任务：补译（可选）→ 裁图 → 排版，全程可取消、前端进度条逐格走。"""
    j = JOBS[jid]
    try:
        cfg = _tr_cfg()
        if translate_missing and not plain:
            need = _kw_need_translate(pairs)
            j["phase"] = "逐条翻译"
            j["total"] = len(need)
            j["done"] = 0
            j["msg"] = "需要翻 %d 条" % len(need) if need else "都已译过"
            failed = 0
            for i, (fid, key) in enumerate(need, 1):
                _job_check(j, "翻译")
                pi = int(str(key).split(":", 1)[0])
                bid = str(key).split(":", 1)[1]
                try:
                    _tr_one(fid, pi, bid, cfg)
                except Exception:
                    failed += 1
                j["done"] = i
                j["msg"] = "已译 %d / %d%s" % (i, len(need), "（失败 %d）" % failed if failed else "")

        j["phase"] = "整理原文截图"
        j["total"] = len(pairs)
        j["done"] = 0
        j["msg"] = "共 %d 条" % len(pairs)

        def _on_item(i, n):
            _job_check(j, "截图")
            j["done"] = i
            j["total"] = n
            j["msg"] = "第 %d / %d 条" % (i, n)

        items, todo = _build_star_items(pairs, plain=plain, on_progress=_on_item)
        if not items:
            raise RuntimeError("这些星标已经不在原书里（可能重新解析过或取消星标）")
        if not plain and todo:
            raise RuntimeError("还有 %d 条星标没翻译（%s%s）——先补齐译文或改用「自动翻译导出」。"
                               % (len(todo), "、".join(todo[:3]), "…" if len(todo) > 3 else ""))

        j["phase"] = "排版 PDF"
        j["total"] = len(items)
        j["done"] = 0
        j["msg"] = "第 0 / %d 页" % len(items)

        def _on_page(n, tot):
            _job_check(j, "排版")
            if tot == 0:
                j["phase"] = "打包 PDF"
                j["total"] = 0
                j["done"] = 0
                j["msg"] = "正在合并成 PDF 文件…"
                return
            j["done"] = n
            j["total"] = tot
            j["msg"] = "第 %d / %d 页" % (n, tot)

        import star_pdf
        outdir = RESULTS / "_kwjob"
        outdir.mkdir(parents=True, exist_ok=True)
        dest = outdir / ("%s.pdf" % jid)
        engine = next((x.get("engine") for x in items if x.get("engine")), "")
        all_no_tr = all(bool(x.get("no_tr")) for x in items)
        star_pdf.build_pdf(items, scope_stem, single_pages, engine, str(dest),
                           no_tr=True if plain else all_no_tr,
                           title="星标原文汇编" if plain else "星标内容汇编",
                           count_word="星标",
                           extra=" · 多本文件星标" if multi else "",
                           on_progress=_on_page)
        j["path"] = str(dest)
        j["name"] = "%s_星标%s.pdf" % (scope_stem, "_无译文" if plain else "")
        j["done"] = j["total"]
        j["state"] = "done"
        j["phase"] = "完成"
    except JobCancelled:
        j["state"] = "cancelled"
        j["phase"] = "已取消"
        j["msg"] = "已取消导出（没生成文件）"
        j["total"] = 0
        j["done"] = 0
        try:
            half = RESULTS / "_kwjob" / ("%s.pdf" % jid)
            if half.exists():
                half.unlink()
        except Exception:
            pass
    except Exception as exc:
        j["state"] = "error"
        j["error"] = str(exc)
        j["phase"] = "失败"
    finally:
        j["t1"] = time.time()


@app.post("/api/star/export_job")
def api_star_export_job():
    """星标导出（当前文件或文件夹多本都行）：body {pairs:[[fid, key],...], scope_name?, plain, translate}"""
    body = request.get_json(force=True, silent=True) or {}
    pairs = []
    for pr in (body.get("pairs") or []):
        if isinstance(pr, (list, tuple)) and len(pr) == 2:
            fid, key = str(pr[0]), str(pr[1])
            if not _FID_RE.match(fid or "") or ":" not in key:
                continue
            try:
                pi = int(key.split(":", 1)[0])
            except Exception:
                continue
            if pi < 0:
                continue
            pairs.append((fid, key))
    seen_pr = set()
    pairs = [p for p in pairs if not (p in seen_pr or seen_pr.add(p))]
    if not pairs:
        return jsonify({"error": "没有可导出的星标条目"}), 400
    valid_fids = {fid for fid, _ in pairs}
    for fid in valid_fids:
        if not get_item(fid):
            return jsonify({"error": "有文件已经不在文件列表里了，请刷新清单"}), 400
    plain = bool(body.get("plain"))
    translate = bool(body.get("translate"))
    fids_sorted = sorted(valid_fids)
    scope_stem = str(body.get("scope_name") or "").strip()[:60]
    if not scope_stem:
        scope_stem = Path((get_item(fids_sorted[0]) or {}).get("name") or fids_sorted[0]).stem
    scope_stem = re.sub(r'[\\/:*?"<>|]', "_", scope_stem) or "星标"
    multi = len(fids_sorted) > 1
    single_pages = 0
    if not multi:
        single_pages = len(((load_result(fids_sorted[0]) or {}).get("pages") or []))
    jid = job_new("starexport", "星标导出", len(pairs))
    t = threading.Thread(target=_star_export_worker,
                         args=(jid, pairs, translate, plain, scope_stem, single_pages, multi),
                         daemon=True)
    t.start()
    return jsonify({"ok": True, "job": jid, "count": len(pairs)})


def filtered_markdown(fid, data=None, noise=None):
    """导出用：把标记为噪声的块从页 markdown 里摘掉。"""
    data = data or load_result(fid)
    if not data:
        return ""
    noise = noise if noise is not None else load_noise(fid)
    if not noise:
        return "\n\n".join(p.get("markdown") or "" for p in data["pages"])
    out = []
    for pi, pg in enumerate(data["pages"]):
        md = pg.get("markdown") or ""
        blocks = pg.get("blocks") or []
        for b in blocks:
            if noise.get("%d:%s" % (pi, b.get("id"))):
                md2 = replace_block_text_in_md(md, blocks, b.get("id"), "")
                if md2 is not None:
                    md = md2
        out.append(md)
    return "\n\n".join(out)


# ------------------------------------------------ 带图片的 Markdown（md + images 打包）
ASSET_IMG_RE = re.compile(r'/api/asset/[^/]+/(imgs/[^"\']+)')
IMG_DIV_RE = re.compile(r'<div[^>]*>\s*<img[^>]*src="(?:\./)?(?:/api/asset/[^/]+/)?imgs/([^"\']+)"[^>]*>\s*</div>', re.I)
IMG_TAG_RE = re.compile(r'<img[^>]*src="(?:\./)?(?:/api/asset/[^/]+/)?imgs/([^"\']+)"[^>]*>', re.I)


def _img_px(path):
    try:
        from PIL import Image
        with Image.open(str(path)) as im:
            return im.size
    except Exception:
        return (0, 0)


_FONT_CACHE = {}


def label_font(size):
    """找一个能显示中文的字体：优先 models/fonts 里自备的（可自行放入思源黑体等开源字体），
    其次 Windows / macOS / Linux 的常见系统中文字体，最后退回 PIL 默认字体。"""
    size = int(size)
    from PIL import ImageFont
    if size in _FONT_CACHE:
        return _FONT_CACHE[size]
    cands = []
    try:
        for p in sorted((ROOT / "models" / "fonts").glob("*")):
            if p.suffix.lower() in (".ttf", ".ttc", ".otf"):
                cands.append(str(p))
    except Exception:
        pass
    cands += [
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "/System/Library/Fonts/PingFang.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    ]
    for c in cands:
        try:
            f = ImageFont.truetype(c, size)
            _FONT_CACHE[size] = f
            return f
        except Exception:
            continue
    f = ImageFont.load_default()
    _FONT_CACHE[size] = f
    return f


def markdown_bundle(fid, minpx=0):
    """生成「带图片的 Markdown」，返回 (md 文本, [(zip 内文件名, 磁盘路径)])。

    OCR 生成的正文里图片本来就是 <div><img src="imgs/xxx.jpg"></div> 这种 HTML 块，
    这里把它就地换成 Markdown 的 ![图片](imgs/xxx.jpg)，并把 imgs/ 一起打进 zip，
    所以图片仍在原来的位置、路径也对得上，Typora / VSCode / Obsidian 都能直接显示。

    · 噪声块照旧剔除（和纯 Markdown 下载一致），其图片也从正文里删掉
    · minpx>0 时会跳过更小的装饰图（默认 0 = 全部保留，要过滤可传 ?minpx=100）
    """
    data = load_result(fid)
    if not data:
        return "", []
    noise = load_noise(fid)
    imgs_dir = resdir(fid) / "imgs"
    keep, files, seen = set(), [], set()
    for pi, pg in enumerate(data["pages"]):
        for b in pg.get("blocks") or []:
            m = ASSET_IMG_RE.search(b.get("html") or "")
            if not m:
                continue
            fn = Path(m.group(1)).name
            if noise.get("%d:%s" % (pi, b.get("id"))):
                continue
            fp = imgs_dir / fn
            if not fp.exists():
                continue
            w, h = _img_px(fp)
            if minpx and min(w, h) < minpx:
                continue
            keep.add(fn)
            if fn not in seen:
                seen.add(fn)
                files.append((fn, fp))
    out = []
    for pi, pg in enumerate(data["pages"]):
        md = pg.get("markdown") or ""
        blocks = pg.get("blocks") or []
        if noise:
            for b in blocks:
                if noise.get("%d:%s" % (pi, b.get("id"))):
                    md2 = replace_block_text_in_md(md, blocks, b.get("id"), "")
                    if md2 is not None:
                        md = md2
        md = IMG_DIV_RE.sub(lambda m: ("\n\n![图片](imgs/%s)\n\n" % m.group(1)) if m.group(1) in keep else "", md)
        md = IMG_TAG_RE.sub(lambda m: ("![图片](imgs/%s)" % m.group(1)) if m.group(1) in keep else "", md)
        if md.strip():
            out.append(md)
    return "\n\n".join(out), files


# -------------------------------------------------------- 标点 / 空格批量清理
CJK = "\u4e00-\u9fff\u3400-\u4dbf"
HALF2FULL = {",": "，", ";": "；", ":": "：", "?": "？", "!": "！",
             "(": "（", ")": "）", "[": "【", "]": "】"}


def clean_text(s, ops):
    """返回 (新文本, 改动处数)。只处理中文邻接，避免动到数字与英文。"""
    if not s:
        return s, 0
    n = 0
    cur = s
    if "spaces" in ops:
        # 竖排断行导致的汉字间空格
        new = re.sub(r"(?<=[%s，。；：、）”】」』])\s+(?=[%s（“【「『])" % (CJK, CJK), "", cur)
        n += len(cur) - len(new)
        cur = new
        new = re.sub(r"[ \t]+\n", "\n", cur)
        new = re.sub(r"\n{3,}", "\n\n", new)
        n += abs(len(cur) - len(new))
        cur = new
    if "punct" in ops:
        for h, f in HALF2FULL.items():
            esc_h = re.escape(h)
            cur2 = re.sub("(?<=[%s])%s" % (CJK, esc_h), f, cur)
            cur2 = re.sub("%s(?=[%s])" % (esc_h, CJK), f, cur2)
            if cur2 != cur:
                n += 1
            cur = cur2
    if "trail" in ops:
        lines = [ln.strip() for ln in cur.split("\n")]
        new = "\n".join(lines)
        if new != cur:
            n += 1
        cur = new
    return cur, n


@app.post("/api/cleanup/<file_id>")
def api_cleanup(file_id):
    body = request.get_json(force=True, silent=True) or {}
    ops = [o for o in (body.get("ops") or ["spaces", "punct", "trail"])]
    apply_ = bool(body.get("apply"))
    page = body.get("page")
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if page in (None, "", "all"):
        targets = list(range(len(data["pages"])))
    else:
        try:
            pi = int(page)
        except Exception:
            return jsonify({"error": "page 必须是整数"}), 400
        if pi < 0 or pi >= len(data["pages"]):
            return jsonify({"error": "页码超出范围"}), 400
        targets = [pi]
    ops = [o for o in ops if o in ("spaces", "punct", "trail")]
    samples, total = [], 0
    changes = {}
    for pi in targets:
        pg = data["pages"][pi]
        md, nc = clean_text(pg.get("markdown") or "", ops)
        blk_changes = 0
        new_blocks = []
        for b in pg.get("blocks") or []:
            c = b.get("content") or ""
            nc2, k2 = clean_text(c, ops)
            if nc2 != c:
                blk_changes += 1
                if len(samples) < 12:
                    samples.append({"page": pi, "bid": b.get("id"),
                                    "before": c[:120], "after": nc2[:120]})
            b2 = dict(b)
            if nc2 != c:
                b2["content"] = nc2
                b2["html"] = render_html(nc2, file_id)
            new_blocks.append(b2)
        if md != (pg.get("markdown") or "") or blk_changes:
            changes[pi] = {"markdown": md, "blocks": new_blocks}
            total += blk_changes
    if not apply_:
        return jsonify({"ok": True, "preview": True, "pages": len(changes),
                        "blocks": total, "samples": samples})
    if not changes:
        return jsonify({"ok": True, "applied": 0, "pages": 0, "blocks": 0})
    bak = {}
    for pi in changes:
        bak[str(pi)] = {"blocks": data["pages"][pi]["blocks"],
                        "markdown": data["pages"][pi].get("markdown") or ""}
    _wjson(file_id, "cleanbak.json", bak)
    snap_before = res_snap(data, list(changes.keys()))
    for pi, ch in changes.items():
        data["pages"][pi]["blocks"] = ch["blocks"]
        data["pages"][pi]["markdown"] = ch["markdown"]
        data["pages"][pi]["edited"] = True
    data["markdown"] = "\n\n".join(p["markdown"] for p in data["pages"])
    write_result(file_id, data)
    REVIEW_CACHE.pop(file_id, None)
    log_change(file_id, "cleanup", -1, "", "", ";".join(ops),
               "批量清理：%d 页 / %d 块" % (len(changes), total))
    undo_push(file_id, "cleanup",
              "批量清理（%s）· %d 页 / %d 块" % ("/".join(ops), len(changes), total),
              before={"res": snap_before}, after={"res": res_snap(data, list(changes.keys()))})
    return jsonify({"ok": True, "applied": total, "pages": len(changes), "blocks": total})


# ------------------------------------------------------------ 表格结构可视校对
def grid_to_md(rows):
    rows = [[(c or "").replace("|", "\\|").strip() for c in r] for r in (rows or [])]
    rows = [r for r in rows if any(r)]
    if not rows:
        return ""
    w = max(len(r) for r in rows)
    rows = [r + [""] * (w - len(r)) for r in rows]
    lines = ["| " + " | ".join(rows[0]) + " |",
             "|" + "|".join([" --- "] * w) + "|"]
    for r in rows[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n".join(lines)


def replace_table_in_md(md, k, new_md):
    """把一页 markdown 里第 k 个（0 起）表格替换成 new_md；支持 HTML 表与 md 管道表。"""
    if not md or k < 0:
        return None
    if "<table" in md.lower():
        spans = [(m.start(), m.end()) for m in re.finditer(r"<table[\s\S]*?</table>", md, re.I)]
        if k < len(spans):
            s, e = spans[k]
            return md[:s] + new_md + md[e:]
        return None
    lines = md.splitlines()
    spans, i = [], 0
    while i < len(lines):
        if lines[i].strip().startswith("|"):
            s = i
            while i < len(lines) and lines[i].strip().startswith("|"):
                i += 1
            spans.append((s, i))
        else:
            i += 1
    if k >= len(spans):
        return None
    s, e = spans[k]
    return "\n".join(lines[:s] + new_md.splitlines() + lines[e:])


@app.get("/api/table/<file_id>/<int:page>/<block_id>")
def api_table_get(file_id, page, block_id):
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if page < 0 or page >= len(data.get("pages") or []):
        return jsonify({"error": "页码超出范围"}), 400
    pg = data["pages"][page]
    b = next((x for x in pg["blocks"] if str(x.get("id")) == str(block_id)), None)
    if b is None:
        return jsonify({"error": "没找到该表格"}), 404
    grid, merges = table_grid(b.get("content") or "")
    grid = [["" if c is None else c for c in row] for row in grid]
    return jsonify({"grid": grid, "merges": merges, "label": b.get("label"),
                    "content": b.get("content")})


@app.post("/api/table/<file_id>/<int:page>/<block_id>")
def api_table_set(file_id, page, block_id):
    body = request.get_json(force=True, silent=True) or {}
    rows = body.get("grid")
    if not rows:
        return jsonify({"error": "表格为空"}), 400
    if (not isinstance(rows, list) or not all(isinstance(r, list) and r for r in rows)):
        return jsonify({"error": "表格格式不正确（应为二维数组）"}), 400
    data = load_result(file_id)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if page < 0 or page >= len(data.get("pages") or []):
        return jsonify({"error": "页码超出范围"}), 400
    snap_before = res_snap(data, [page])
    pg = data["pages"][page]
    b = next((x for x in pg["blocks"] if str(x.get("id")) == str(block_id)), None)
    if b is None:
        return jsonify({"error": "没找到该表格"}), 404
    md_txt = grid_to_md(rows)
    old = b.get("content") or ""
    snap = copy.deepcopy(pg["blocks"])
    b["content"] = md_txt
    b["html"] = render_html(md_txt, file_id)
    md2 = replace_block_text_in_md(pg.get("markdown") or "", snap, b.get("id"), md_txt)
    if md2 is None:
        # 表格块的 content 常是 HTML/md 混合，直接用「页内第 k 个表格」定位替换
        tb_ids = [str(x.get("id")) for x in pg["blocks"] if "table" in str(x.get("label") or "").lower()]
        try:
            k = tb_ids.index(str(b.get("id")))
        except ValueError:
            k = -1
        md2 = replace_table_in_md(pg.get("markdown") or "", k, md_txt) if k >= 0 else None
    if md2 is not None:
        pg["markdown"] = md2
    pg["edited"] = True
    data["markdown"] = "\n\n".join(x["markdown"] for x in data["pages"])
    write_result(file_id, data)
    REVIEW_CACHE.pop(file_id, None)
    log_change(file_id, "table", page, block_id, old, md_txt, "表格结构编辑")
    undo_push(file_id, "table", "表格结构编辑 · 第 %d 页" % (page + 1),
              before={"res": snap_before}, after={"res": res_snap(data, [page])})
    return jsonify({"ok": True, "content": md_txt, "html": render_html(md_txt, file_id),
                    "md_synced": md2 is not None})


# ============================================================== 单页重识别（重跑一页）
PAGEJOBS = {}


def _pj(fid, idx):
    return PAGEJOBS.setdefault((fid, int(idx)), {"status": "idle", "percent": 0, "msg": ""})


def _reparse_page_online(fid, idx, settings, out, inp, st):
    """在线后端的单页重识别：把切出来的一页送官方 API，落盘格式与本地完全一致。
    返回 (page_dict, markdown)。纯在线机器（无 N 卡 / 纯 CPU）靠这条也能重识一页。"""
    ost = online_status(settings)
    if not ost["token_set"]:
        raise RuntimeError("在线识别还没填 Access Token：设置 → 识别 → 在线识别")
    model = ost["model"]
    st.update(percent=20, msg="在线识别中（%s）…" % model)
    client = _online_client(settings)
    try:
        res = client.parse_document(file_path=inp, model=model,
                                   options=_online_options(model, settings))
        got = list(getattr(res, "pages", []) or [])
        if not got:
            raise RuntimeError("在线接口没有返回页面结果（模型 %s）" % model)
        online_bump(len(got), model)
        data, md = _online_page_dict(got[0], idx, fid, settings)
        rf = 0
        if settings.get("collapse_repeats", True):
            raw = md
            md, rf = collapse_repeats(md)
            if rf:
                (out / ("page_%d.raw.md" % idx)).write_text(raw, encoding="utf-8")
        (out / ("page_%d.json" % idx)).write_text(
            json.dumps({"res": data}, ensure_ascii=False), encoding="utf-8")
        (out / ("page_%d.md" % idx)).write_text(md, encoding="utf-8")
        st.update(percent=70, msg="写出本页结果…")
        return ({"index": idx, "width": data.get("width") or 0,
                 "height": data.get("height") or 0,
                 "blocks": build_blocks(data, md, fid), "boxes": _online_boxes(data),
                 "markdown": md, "repeat_fixed": rf}, md)
    finally:
        try:
            client.close()
        except Exception:
            pass


def reparse_page_worker(fid, idx):
    st = _pj(fid, idx)
    tmp = None
    try:
        item = get_item(fid)
        if item is None:
            raise RuntimeError("文件不存在")
        data = load_result(fid)
        if not data:
            raise RuntimeError("该文件还没有解析结果")
        settings = load_settings()
        st.update(status="running", percent=5, msg="准备模型…")
        out = resdir(fid)
        src = item["path"]
        if src.lower().endswith(".pdf"):
            st.update(percent=10, msg="切出第 %d 页…" % (idx + 1))
            tmpdir = out / "_repage"
            tmpdir.mkdir(parents=True, exist_ok=True)
            tmp = tmpdir / ("p%d.pdf" % idx)
            pdf_chunk(src, idx, idx + 1, tmp)
            inp = str(tmp)
        else:
            inp = src
        online = (settings.get("ocr_backend") or "local") == "online"
        got = None
        page_md = ""
        if online:
            got, page_md = _reparse_page_online(fid, idx, settings, out, inp, st)
            pl = None
        else:
            _local_device_guard(settings)
            st.update(percent=20, msg="模型识别中（1 页约 5-30 秒）…")
            pl = get_pipeline(settings)
        for res in (pl.predict_iter(inp, use_queues=False, max_pixels=_max_pixels(settings))
                    if pl is not None else []):
            d = {}
            try:
                d = res.json.get("res", res.json)
            except Exception:
                d = {}
            if isinstance(d, dict) and d.get("error"):
                raise RuntimeError(str(d.get("error"))[:400])
            st.update(percent=70, msg="写出本页结果…")
            try:
                res.save_to_markdown(save_path=str(out / ("page_%d.md" % idx)))
                page_md = (out / ("page_%d.md" % idx)).read_text(encoding="utf-8")
            except Exception:
                page_md = (getattr(res, "markdown", None) or {}).get("markdown_texts", "")
                (out / ("page_%d.md" % idx)).write_text(page_md, encoding="utf-8")
            rf = 0
            if settings.get("collapse_repeats", True):
                raw = page_md
                page_md, rf = collapse_repeats(page_md)
                if rf:
                    (out / ("page_%d.raw.md" % idx)).write_text(raw, encoding="utf-8")
                    (out / ("page_%d.md" % idx)).write_text(page_md, encoding="utf-8")
            try:
                res.save_to_json(save_path=str(out / ("page_%d.json" % idx)))
            except Exception:
                pass
            boxes = []
            ld = d.get("layout_det_res") or {}
            if isinstance(ld, dict):
                for b in ld.get("boxes", []):
                    boxes.append({"label": b.get("label", ""),
                                  "coordinate": b.get("coordinate", [0, 0, 0, 0]),
                                  "score": round(float(b.get("score", 0)), 4),
                                  "order": b.get("order")})
            got = {"index": idx, "width": d.get("width") or 0, "height": d.get("height") or 0,
                   "blocks": build_blocks(d, page_md, fid), "boxes": boxes,
                   "markdown": page_md, "repeat_fixed": rf}
            break
        if got is None:
            raise RuntimeError("模型没有返回这一页的结果")
        st.update(percent=90, msg="写回结果…")
        snap_before = page_snap(data["pages"][idx])
        ver_before = copy.deepcopy(load_verified(fid))
        data["pages"][idx] = got
        data["markdown"] = "\n\n".join(p["markdown"] for p in data["pages"])
        write_result(fid, data)
        # 该页旧的「已确认」记录基于旧 bbox，整体失效
        ver = load_verified(fid)
        if str(idx) in ver:
            ver.pop(str(idx), None)
            save_verified(fid, ver)
        REVIEW_CACHE.pop(fid, None)
        log_change(fid, "reparse", idx, "", "", page_md[:400], "单页重识别")
        undo_push(fid, "reparse", "单页重识别 · 第 %d 页" % (idx + 1),
                  before={"res": {str(idx): snap_before}, "verified": ver_before},
                  after={"res": {str(idx): page_snap(got)},
                         "verified": copy.deepcopy(load_verified(fid))})
        _rf = got.get("repeat_fixed") or 0
        st.update(status="done", percent=100,
                  msg="第 %d 页已重新识别（%d 块%s%s）" % (
                      idx + 1, len(got["blocks"]),
                      "，折叠重复字 %d 处" % _rf if _rf else "",
                      " · 在线" if online else ""))
    except Exception as exc:
        traceback.print_exc()
        st.update(status="error", percent=100, msg=str(exc)[:300])
    finally:
        if tmp is not None:
            try:
                tmp.unlink()
            except Exception:
                pass


@app.post("/api/page_reparse")
def api_page_reparse():
    body = request.get_json(force=True, silent=True) or {}
    fid = body.get("id", "")
    try:
        idx = int(body.get("page"))
    except Exception:
        return jsonify({"error": "缺少页码"}), 400
    data = load_result(fid)
    if not data:
        return jsonify({"error": "尚无结果"}), 404
    if idx < 0 or idx >= len(data["pages"]):
        return jsonify({"error": "页码超出范围"}), 400
    st = _pj(fid, idx)
    if st.get("status") == "running":
        return jsonify({"ok": True, "status": "running", "msg": st.get("msg")})
    st.update(status="running", percent=1, msg="排队启动…")
    threading.Thread(target=reparse_page_worker, args=(fid, idx), daemon=True).start()
    return jsonify({"ok": True, "status": "running"})


@app.get("/api/page_reparse/<file_id>/<int:idx>")
def api_page_reparse_status(file_id, idx):
    st = PAGEJOBS.get((file_id, idx))
    if not st:
        return jsonify({"status": "idle", "percent": 0, "msg": ""})
    return jsonify(st)


# ================================================================= 图片汇集与导出
IMG_LABELS = ("image", "chart", "figure", "seal", "header_image", "footer_image",
              "figure_title", "table_image")


def _img_src(html):
    m = re.search(r'src="([^"]+)"', html or "")
    return m.group(1) if m else ""


def _img_local_path(fid, src):
    """把 /api/asset/<fid>/imgs/x.jpg 还原成本地路径。"""
    if not src:
        return None
    m = re.search(r"/api/asset/[^/]+/(.+)$", src)
    rel = m.group(1) if m else src.lstrip("/")
    p = resdir(fid) / rel
    return p if p.exists() else None


def image_items(fid):
    data = load_result(fid)
    if not data:
        return []
    marks = _fjson(fid, "images.json", {})
    rots = _fjson(fid, "imgrot.json", {})
    stars = load_stars(fid)
    items = []
    for pi, pg in enumerate(data["pages"]):
        for b in pg.get("blocks") or []:
            src = _img_src(b.get("html"))
            if not src:
                continue
            if not src.startswith("/api/asset/"):
                continue
            k = "%d:%s" % (pi, b.get("id"))
            st_row = stars.get(k) or {}
            items.append({"page": pi, "bid": str(b.get("id")), "label": b.get("label"),
                          "src": src, "bbox": b.get("bbox"),
                          "keep": marks.get(k, 1), "key": k,
                          "starred": bool(st_row) and not st_row.get("deleted"),
                          "rot": int(rots.get(k) or 0) % 360})
    return items


@app.post("/api/imgrot/<file_id>")
def api_imgrot_set(file_id):
    """图片汇集里把一张图转正：存下来，之后缩略图、点开的大图、导出的 PDF 都按转正后的方向走。"""
    body = request.get_json(force=True, silent=True) or {}
    try:
        _ip = int(body.get("page"))
    except Exception:
        return jsonify({"error": "page 必须是整数"}), 400
    if _ip < 0 or body.get("bid") is None or str(body.get("bid")) == "":
        return jsonify({"error": "page / bid 参数无效"}), 400
    k = "%s:%s" % (_ip, body.get("bid"))
    try:
        deg = int(body.get("deg") or 0) % 360
    except Exception:
        deg = 0
    rots = _fjson(file_id, "imgrot.json", {})
    if deg:
        rots[k] = deg
    else:
        rots.pop(k, None)
    _wjson(file_id, "imgrot.json", rots)
    return jsonify({"ok": True, "key": k, "deg": deg})


@app.get("/api/images/<file_id>")
def api_images(file_id):
    items = image_items(file_id)
    keep_n = sum(1 for x in items if x.get("keep"))
    return jsonify({"items": items, "total": len(items), "keep": keep_n,
                    "drop": len(items) - keep_n})


@app.post("/api/images/<file_id>")
def api_images_set(file_id):
    body = request.get_json(force=True, silent=True) or {}
    try:
        _ip = int(body.get("page"))
    except Exception:
        return jsonify({"error": "page 必须是整数"}), 400
    if _ip < 0 or body.get("bid") is None or str(body.get("bid")) == "":
        return jsonify({"error": "page / bid 参数无效"}), 400
    k = "%s:%s" % (_ip, body.get("bid"))
    marks = _fjson(file_id, "images.json", {})
    before = dict(marks)
    if body.get("keep"):
        marks.pop(k, None)
    else:
        marks[k] = 0
    _wjson(file_id, "images.json", marks)
    if marks != before:
        undo_push(file_id, "image",
                  ("图片标为需要" if body.get("keep") else "图片标为不要")
                  + " · 第 %s 页" % (_ip + 1),
                  before={"images": before}, after={"images": dict(marks)})
    return jsonify({"ok": True, "keep": bool(body.get("keep")), "dropped": len(marks)})


@app.post("/api/images/<file_id>/bulk")
def api_images_bulk(file_id):
    body = request.get_json(force=True, silent=True) or {}
    keep = bool(body.get("keep", True))
    page = body.get("page")
    if page not in (None, ""):
        try:
            page = int(page)
            if page < 0:
                raise ValueError("neg")
        except Exception:
            return jsonify({"error": "page 必须是非负整数"}), 400
    marks = _fjson(file_id, "images.json", {})
    before = dict(marks)
    n = 0
    for it in image_items(file_id):
        if page not in (None, "") and int(it["page"]) != int(page):
            continue
        if keep:
            marks.pop(it["key"], None)
        else:
            marks[it["key"]] = 0
        n += 1
    _wjson(file_id, "images.json", marks)
    if marks != before:
        undo_push(file_id, "image",
                  ("本页图片全部「需要」" if keep else "本页图片全部「不要」")
                  + (" · 第 %d 页" % (int(page) + 1) if page not in (None, "") else " · 全书")
                  + "（%d 张）" % n,
                  before={"images": before}, after={"images": dict(marks)})
    return jsonify({"ok": True, "changed": n, "dropped": len(marks)})


def _rot_pt(x, y, w, h, ang):
    """原图像素坐标 -> 顺时针旋转 ang 度后的像素坐标（只支持 0/90/180/270）。"""
    ang = ang % 360
    if ang == 90:
        return (h - 1 - y, x)
    if ang == 180:
        return (w - 1 - x, h - 1 - y)
    if ang == 270:
        return (y, w - 1 - x)
    return (x, y)


@app.get("/api/images/export/<file_id>")
def api_images_export(file_id):
    """把「需要」的图片导出为一个 PDF：每页一张「整页原图」，红框标出图片位置，页脚标注原书页码。"""
    from PIL import Image, ImageDraw, ImageFont
    try:
        minpx = max(0, int(request.args.get("minpx") or 0))
    except Exception:
        minpx = 0
    items = [x for x in image_items(file_id) if x.get("keep")]

    def _side(x):
        bb = (x.get("bbox") or [])[:4]
        if len(bb) < 4:
            return None
        try:
            return min(abs(float(bb[2]) - float(bb[0])), abs(float(bb[3]) - float(bb[1])))
        except Exception:
            return None

    if minpx > 0:
        items = [x for x in items if (_side(x) is None or _side(x) >= minpx)]
    if not items:
        return jsonify({"error": "没有勾选要导出的图片"}), 400
    data = load_result(file_id) or {}
    meta_pages = data.get("pages") or []
    # dpi=0（默认）＝ 原图：直接按该页内嵌扫描图的原生像素渲染，既不缩也不放大；
    # dpi=150/200 才会缩像素（给「要小文件」的场合用）
    try:
        dpi = int(request.args.get("dpi") or 0)
    except Exception:
        dpi = 0
    dpi = 0 if dpi <= 0 else max(96, min(600, dpi))
    try:
        quality = int(request.args.get("q") or 95)
    except Exception:
        quality = 95
    quality = max(70, min(100, quality))
    src_item = get_item(file_id)
    doc = None
    try:
        import pypdfium2 as pdfium
    except Exception:
        pdfium = None
    if pdfium is not None and src_item and src_item.get("ext") == ".pdf":
        try:
            with _PDF_RENDER_LOCK:
                doc = pdfium.PdfDocument(src_item["path"])
        except Exception as exc:
            print("[export] open failed %s: %s" % (file_id, exc), file=sys.stderr)
            doc = None
    out_dpi = 150
    pages = []
    skipped = 0
    try:
        for n, it in enumerate(items, start=1):
            pi = int(it["page"])
            im = None
            if doc is not None:
                try:
                    if pi >= len(doc):
                        skipped += 1
                        continue
                    pg = doc[pi]
                    wpt, hpt = pg.get_size()
                    nat = 1.0
                    try:
                        # 取页内像素面积最大的那张图（＝整页扫描图），用它在页面上的
                        # 实际显示宽度换算「原生像素/点」比，保证不少一个像素、也不放大
                        best = 0
                        for o in pg.get_objects():
                            if o.type != 3:
                                continue
                            bw, bh = o.get_px_size()
                            l, b, rr, t = o.get_bounds()
                            dw = abs(rr - l)
                            dh = abs(t - b)
                            if dw < 1 or dh < 1:
                                continue
                            if bw * bh > best:
                                best = bw * bh
                                nat = min(bw / dw, bh / dh)
                    except Exception:
                        nat = 1.0
                    sc = nat if dpi <= 0 else min(nat, dpi / 72.0)
                    if not (0.2 < sc < 12):
                        sc = max(0.5, min(sc, 6.0))
                    im = pg.render(scale=sc).to_pil().convert("RGB")
                    if n == 1:
                        out_dpi = 72.0 * sc
                except Exception as exc:
                    print("[export] render failed %s#%s: %s" % (file_id, pi, exc), file=sys.stderr)
            if im is None:
                src = ensure_page_png(file_id, pi)
                if src is None or not src.exists():
                    skipped += 1
                    continue
                try:
                    im = Image.open(str(src))
                    im.load()
                    im = im.convert("RGB")
                except Exception:
                    skipped += 1
                    continue
            meta = meta_pages[pi] if pi < len(meta_pages) else {}
            pw = float(meta.get("width") or im.width)
            ph = float(meta.get("height") or im.height)
            kx, ky = im.width / max(1.0, pw), im.height / max(1.0, ph)
            # 图片汇集里给这张图「转正」过，导出的这一页就跟着转正（红框一起转，位置不变）
            ang = int(it.get("rot") or 0) % 360
            if ang not in (0, 90, 180, 270):
                ang = 0
            sw, sh = im.width, im.height
            if ang:
                im = im.rotate(-ang, expand=True)
            W = im.width
            unit = W / 1240.0                        # 以 1240 宽为基准，字号/线宽随画幅等比放大
            FOOT = int(max(120.0, 300.0 * unit))     # 页脚留白在图像下方，绝不压正文
            H = im.height + FOOT
            canvas = Image.new("RGB", (W, H), "white")
            canvas.paste(im, (0, 0))
            ox, oy, r = 0, 0, 1.0
            f_big = max(14, int(34 * unit))
            f_small = max(11, int(26 * unit))
            try:
                font = label_font(f_big)
                small = label_font(f_small)
            except Exception:
                try:
                    font = label_font(20)
                    small = label_font(16)
                except Exception:
                    font = small = ImageFont.load_default()
            lw = max(2, int(7 * unit))
            d = ImageDraw.Draw(canvas)
            bb = it.get("bbox") or []
            if len(bb) >= 4:
                try:
                    x1, y1, x2, y2 = [float(v) for v in bb[:4]]
                    p1 = _rot_pt(x1 * kx * r, y1 * ky * r, sw, sh, ang)
                    p2 = _rot_pt(x2 * kx * r, y2 * ky * r, sw, sh, ang)
                    rx1, ry1 = min(p1[0], p2[0]), min(p1[1], p2[1])
                    rx2, ry2 = max(p1[0], p2[0]), max(p1[1], p2[1])
                    rect = [ox + rx1, oy + ry1, ox + rx2, oy + ry2]
                    ov = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
                    ImageDraw.Draw(ov).rectangle(rect, fill=(220, 38, 38, 46),
                                                 outline=(220, 38, 38, 255), width=lw)
                    canvas = Image.alpha_composite(canvas.convert("RGBA"), ov).convert("RGB")
                    d = ImageDraw.Draw(canvas)
                    # 红框太小（小图/印章）时，在右下空白处补一张放大图，方便看清是什么
                    rw, rh = (rx2 - rx1), (ry2 - ry1)
                    if rw < 130 * unit or rh < 130 * unit:
                        cp = _img_local_path(file_id, it.get("src") or "")
                        if cp is not None and Path(cp).exists():
                            try:
                                zoom = Image.open(str(cp)).convert("RGB")
                                if ang:
                                    zoom = zoom.rotate(-ang, expand=True)
                                box_px = 220.0 * unit
                                zs = min(box_px / zoom.width, box_px / zoom.height, 6.0)
                                zoom = zoom.resize((max(1, int(zoom.width * zs)),
                                                    max(1, int(zoom.height * zs))), Image.LANCZOS)
                                pad = max(4, int(6 * unit))
                                zx = W - int(60 * unit) - zoom.width
                                zy = oy + im.height + int(18 * unit)
                                if zy + zoom.height + f_small + 20 > H - pad:
                                    zy = max(oy + im.height - zoom.height - int(18 * unit), 10)
                                canvas.paste(zoom, (zx, zy))
                                d.rectangle([zx - pad, zy - pad, zx + zoom.width + pad, zy + zoom.height + pad],
                                            outline=(220, 38, 38), width=max(2, int(4 * unit)))
                                d.text((zx - pad, zy + zoom.height + int(10 * unit)), "红框位置放大",
                                       fill=(220, 38, 38), font=small)
                            except Exception:
                                pass
                except Exception:
                    pass
            d.text((int(60 * unit), im.height + int(FOOT * 0.42)), "原书第 %d 页" % (pi + 1),
                   fill=(20, 20, 20), font=font)
            d.text((int(60 * unit), im.height + int(FOOT * 0.72)),
                   "图片 %d / %d · %s · 红框为图片位置" % (n, len(items), it.get("label") or ""),
                   fill=(110, 110, 110), font=small)
            d.line([(int(60 * unit), im.height + int(FOOT * 0.16)),
                    (W - int(60 * unit), im.height + int(FOOT * 0.16))],
                   fill=(210, 210, 210), width=max(1, int(2 * unit)))
            pages.append(canvas)
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:
                pass
    if not pages:
        return jsonify({"error": "图片文件都读不出来"}), 400
    item = get_item(file_id)
    stem = Path(item["name"] if item else file_id).stem
    dest = resdir(file_id) / ("%s_图片集.pdf" % stem)
    pages[0].save(str(dest), "PDF", save_all=True, append_images=pages[1:],
                  resolution=round(float(out_dpi or 150), 2), quality=quality)
    return send_file(str(dest), as_attachment=True, download_name="%s_图片集.pdf" % stem)


# ================================================================ 校对进度 / 断点续做
@app.get("/api/progress/<file_id>")
def api_progress_get(file_id):
    p = resdir(file_id) / "progress.json"
    st = {}
    try:
        if p.exists():
            st = json.loads(p.read_text(encoding="utf-8")) or {}
    except Exception:
        st = {}
    items = review_items(file_id, request.args.get("conf"))
    low = len(items)
    ver = sum(1 for x in items if x["verified"])
    return jsonify({"state": st, "low": low, "verified": ver,
                    "pending": low - ver,
                    "percent": round(ver * 100.0 / low, 1) if low else 100.0})


@app.post("/api/progress/<file_id>")
def api_progress_set(file_id):
    body = request.get_json(force=True, silent=True) or {}
    if not result_path(file_id).exists():
        return jsonify({"error": "尚无解析结果"}), 404
    st = {"filter": body.get("filter") or "pending", "q": body.get("q") or "",
          "page": body.get("page"), "cur": body.get("cur"),
          "updated": time.strftime("%Y-%m-%d %H:%M")}
    rd = resdir(file_id)
    rd.mkdir(parents=True, exist_ok=True)
    (rd / "progress.json").write_text(
        json.dumps(st, ensure_ascii=False), encoding="utf-8")
    return jsonify({"ok": True})


def open_browser(port):
    time.sleep(2.5)
    try:
        import webbrowser
        webbrowser.open("http://127.0.0.1:%d" % port)
    except Exception:
        pass


if __name__ == "__main__":
    import logging
    import atexit
    atexit.register(_hymt_kill)      # 关掉 webui 时顺手把本地翻译模型进程收掉，别留僵尸

    class _HidePolling(logging.Filter):
        """The UI polls /api/status every second; hide only those lines."""
        def filter(self, record):
            return "/api/status/" not in record.getMessage()

    logging.getLogger("werkzeug").addFilter(_HidePolling())
    port = pick_port(int(os.environ.get("PADDLEOCR_WEBUI_PORT", "7860")))
    if "--no-browser" not in sys.argv:
        threading.Thread(target=open_browser, args=(port,), daemon=True).start()
    cfg = device_autocorrect(load_settings())
    try:
        migrate_result_dirs()          # 老结果目录改成「文档名-id」，资源管理器里认得出
    except Exception as exc:
        print("[results] migrate failed:", exc)
    ensure_worker()
    threading.Thread(target=lambda: (_sleep_boot(2.0), _tr_verify_all()), daemon=True).start()
    threading.Thread(target=lambda: (_sleep_boot(4.0), _tr_migrate_all()), daemon=True).start()
    if cfg.get("allow_lan"):
        try:
            lan_port = int(cfg.get("lan_port") or 7861)
            if lan_port == port:
                lan_port = port + 1
            start_lan(lan_port)
            print(" LAN: " + ", ".join(lan_urls(lan_port)))
        except Exception as exc:
            print(" LAN start failed:", exc)
    print("=" * 60)
    print(" PaddleOCR-VL-1.8 WebUI  v%s" % app_version())
    print(" http://127.0.0.1:%d" % port)
    print(" root  : %s" % ROOT)
    try:
        import paddle
        print(" paddle: %s  cuda build: %s"
              % (paddle.__version__, bool(paddle.is_compiled_with_cuda())))
    except Exception:
        print(" paddle: (import failed)")
    print(" device: %s" % (cfg.get("device") or "gpu:0"))
    # 排「PDX 重复初始化」这个雷：趁 paddlex 还干净，把它的 initialize 改成幂等。
    # 首次 import paddlex 要几秒（它会扫一遍 repo），所以放后台线程，不挡开服。
    # 万一来不及（用户开服即点解析），_online_client 里还会同步补一次。
    threading.Thread(target=_pdx_idempotent, daemon=True).start()
    _dups = _dup_paddlex_dirs()
    if len(_dups) > 1:
        print(" [!] 找到 %d 份 paddlex，在线识别会报 PDX already initialized：" % len(_dups))
        for _d in _dups:
            print("      " + _d)
    if not _cuda_build():
        nv = _nvidia_gpu_name()
        if nv:
            print(" [!] 显卡 %s 在，但装的是 CPU 版飞桨：双击 install.bat 重装即可用上显卡" % nv)
        else:
            print(" [i] 这台机器没有 NVIDIA 显卡：本地识别会很慢，建议用「在线」引擎")
    print("=" * 60)
    app.run(host="127.0.0.1", port=port, threaded=True, debug=False)
