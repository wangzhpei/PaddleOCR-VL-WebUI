"""网络探测：决定这次安装 / 首次识别从哪些源下载，并把结果写成 net.env。

背景：安装时要下载四类东西，国内外的最优源并不一样。

  1. pip 依赖（约 5 GB）        中国：清华 / 阿里镜像   海外：pypi.org
  2. PaddlePaddle 轮子（约 1 GB） 只有官方索引（北京 CDN） 没有 PyPI 替代（GPU 版）
  3. OCR 权重（约 2 GB）        bos / modelscope / aistudio / huggingface 四选一
  4. Python 安装包、llama-server 等  单独给链接，脚本不代下

本脚本对每个候选源做两次 HTTPS 请求取最快一次，选出可达且最快的那个，
写成 net.env（键名即环境变量名），install.bat / env.bat / app.py 都读它。

用法（都由 install.bat 调用，也可以自己跑）：

    python net_detect.py               只打印探测结果
    python net_detect.py --write       探测并写入 net.env
    python net_detect.py --write --force cn       强制走国内源
    python net_detect.py --write --force intl     强制走海外源
    python net_detect.py --json        机器可读输出

返回码：0 正常（含"全部不可达但已给默认值"），2 参数错误。
"""
from __future__ import annotations

import argparse
import concurrent.futures
import http.client
import json
import os
import socket
import ssl
import sys
import time
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NET_ENV = ROOT / "net.env"

# pip 索引候选：先国内镜像，再官方
PIP_CANDIDATES = [
    ("cn", "pip 清华镜像", "https://pypi.tuna.tsinghua.edu.cn/simple/"),
    ("cn", "pip 阿里镜像", "https://mirrors.aliyun.com/pypi/simple/"),
    ("intl", "pip 官方 PyPI", "https://pypi.org/simple/"),
]

# 权重源候选：别名必须和 paddlex 里的 hoster alias 一致
MODEL_CANDIDATES = [
    ("bos", "百度 BOS（直连 tar）", "https://paddle-model-ecology.bj.bcebos.com"),
    ("modelscope", "ModelScope 魔搭", "https://modelscope.cn"),
    ("aistudio", "百度 AI Studio", "https://aistudio.baidu.com"),
    ("huggingface", "HuggingFace", "https://huggingface.co"),
]

# 只用于提示，不参与选择
EXTRA_PROBES = [
    ("python.org 安装包（海外）", "https://www.python.org/ftp/python/3.11.9/"),
    ("华为云 Python 镜像（国内）", "https://mirrors.huaweicloud.com/python/3.11.9/"),
    ("GitHub（llama-server 发布页）", "https://github.com/"),
]

PADDLE_VERSION = "3.2.1"
# pip 装 GPU 版走的是这个索引页；真正下大文件的是 bcebos CDN，两个都要通
PADDLE_INDEX_URL = "https://www.paddlepaddle.org.cn/packages/stable/cu126/paddlepaddle-gpu/"
PADDLE_WHEEL_URL = (
    "https://paddle-whl.cdn.bcebos.com/stable/cu126/paddlepaddle-gpu/"
    "paddlepaddle_gpu-%s-cp311-cp311-win_amd64.whl" % PADDLE_VERSION
)

TIMEOUT = 5.0
UA = "PaddleOCR-VL-WebUI-net-detect"


def _probe(url: str, timeout: float = TIMEOUT, attempts: int = 2) -> dict:
    """HEAD 请求，取两次里最快的一次。返回 {ok, ms, code, note}。"""
    u = urllib.parse.urlsplit(url)
    host = u.hostname or ""
    port = u.port or (443 if u.scheme == "https" else 80)
    path = u.path or "/"
    best_ms = None
    last = ""
    for _ in range(attempts):
        t0 = time.perf_counter()
        try:
            if u.scheme == "https":
                ctx = ssl.create_default_context()
                conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=ctx)
            else:
                conn = http.client.HTTPConnection(host, port, timeout=timeout)
            conn.request("HEAD", path, headers={"User-Agent": UA})
            resp = conn.getresponse()
            resp.read(64)
            code = resp.status
            conn.close()
            ms = (time.perf_counter() - t0) * 1000
            # 405/403 也说明网络通，只是不让 HEAD
            ok = code < 400 or code in (403, 405)
            if best_ms is None or ms < best_ms:
                best_ms = ms
            if ok:
                return {"ok": True, "ms": round(ms), "code": code, "note": ""}
        except Exception as exc:  # 超时、DNS、TLS 都归到不可达
            best_ms = best_ms or (time.perf_counter() - t0) * 1000
            last = "%s" % (exc.__class__.__name__,)
    return {"ok": False, "ms": None if best_ms is None else round(best_ms), "code": 0, "note": last}


def _run_all(jobs: list) -> dict:
    """并发探测，jobs = [(key, label, url)]，返回 {key: result}。"""
    out = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        fut = {pool.submit(_probe, url): (key, label) for key, label, url in jobs}
        for f in concurrent.futures.as_completed(fut):
            key, _label = fut[f]
            try:
                out[key] = f.result()
            except Exception as exc:
                out[key] = {"ok": False, "ms": None, "code": 0, "note": str(exc)[:40]}
    return out


def detect(force: str = "") -> dict:
    """probe → 选择。force: "" / "cn" / "intl"。"""
    jobs = []
    for i, (_region, label, url) in enumerate(PIP_CANDIDATES):
        jobs.append(("pip%d" % i, label, url))
    for i, (_alias, label, url) in enumerate(MODEL_CANDIDATES):
        jobs.append(("model%d" % i, label, url))
    jobs.append(("paddleidx", "Paddle 索引页", PADDLE_INDEX_URL))
    jobs.append(("paddlewhl", "Paddle 轮子文件", PADDLE_WHEEL_URL))
    for i, (label, url) in enumerate(EXTRA_PROBES):
        jobs.append(("extra%d" % i, label, url))
    res = _run_all(jobs)

    # ---- pip 索引
    pip_rows = []
    for i, (region, label, url) in enumerate(PIP_CANDIDATES):
        r = dict(res.get("pip%d" % i, {}))
        r.update(region=region, label=label, url=url)
        pip_rows.append(r)

    def pick(rows, want=""):
        pool = [r for r in rows if r.get("ok") and (not want or r["region"] == want)]
        if not pool:  # 指定区域不可达就退回全部可达的
            pool = [r for r in rows if r.get("ok")]
        return min(pool, key=lambda r: r["ms"]) if pool else None

    pip = pick(pip_rows, force)
    if pip is None:  # 全不可达：按经验给默认（就地标记，保持同一对象）
        pip = pip_rows[0] if force != "intl" else pip_rows[-1]
        pip["ok"] = False
        pip["note"] = pip.get("note") or "全部不可达，先用默认"

    # ---- 权重源
    model_rows = []
    priority = {"bos": 0, "modelscope": 1, "aistudio": 2, "huggingface": 3}
    for i, (alias, label, url) in enumerate(MODEL_CANDIDATES):
        r = dict(res.get("model%d" % i, {}))
        r.update(alias=alias, label=label, url=url)
        model_rows.append(r)

    cn_hosters = ("bos", "modelscope", "aistudio")
    pool = [r for r in model_rows if r.get("ok")]
    if force == "cn":
        pool = [r for r in pool if r["alias"] in cn_hosters] or pool
    elif force == "intl":
        pool = [r for r in pool if r["alias"] == "huggingface"] or pool

    if pool:
        # 先看延迟，延迟接近（差 200 ms 内）时按 priority 取更省事的
        fastest = min(pool, key=lambda r: r["ms"])
        near = [r for r in pool if r["ms"] <= fastest["ms"] + 200]
        model = min(near, key=lambda r: priority.get(r["alias"], 9))
    else:
        model = model_rows[0]
        model["ok"] = False
        model["note"] = model.get("note") or "全部不可达，先用默认"

    # ---- Paddle 轮子：索引页（pip 用）+ CDN 上的真实 whl 文件
    idx = dict(res.get("paddleidx", {}))
    whl = dict(res.get("paddlewhl", {}))
    paddle_ok = bool(idx.get("ok")) and bool(whl.get("ok"))
    paddle = {
        "ok": paddle_ok,
        "ms": max([x for x in (idx.get("ms"), whl.get("ms")) if x] or [0]) or None,
        "index": idx,
        "wheel": whl,
    }
    # 索引页可达但 CDN 慢到离谱，也算能用，只是提醒
    extras = []
    for i, (label, url) in enumerate(EXTRA_PROBES):
        r = dict(res.get("extra%d" % i, {}))
        r.update(label=label, url=url)
        extras.append(r)

    profile = "mixed"
    if pip.get("region") == "cn" and model.get("alias") in cn_hosters:
        profile = "cn"
    elif pip.get("region") == "intl" and model.get("alias") == "huggingface":
        profile = "intl"

    return {
        "profile": profile,
        "forced": force,
        "pip": pip,
        "pip_rows": pip_rows,
        "model": model,
        "model_rows": model_rows,
        "paddle": paddle,
        "extras": extras,
        "at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def _fmt_ms(ms):
    return "   ---  " if ms is None else "%6d ms" % ms


def report(d: dict) -> None:
    print()
    print("=" * 74)
    print(" 网络探测：每个源请求两次取最快一次，超时 %.0f 秒" % TIMEOUT)
    print("=" * 74)
    print(" pip 依赖索引")
    for r in d["pip_rows"]:
        mark = "  <== 选中" if r is d["pip"] else ""
        state = "可达" if r.get("ok") else ("超时/不可达" + ("（%s）" % r.get("note") if r.get("note") else ""))
        print("   %-16s %s  %-12s%s" % (r["label"], _fmt_ms(r.get("ms")), state, mark))
    print(" 识别权重源")
    for r in d["model_rows"]:
        mark = "  <== 选中" if r is d["model"] else ""
        state = "可达" if r.get("ok") else "超时/不可达"
        print("   %-26s %s  %-12s%s" % (r["label"], _fmt_ms(r.get("ms")), state, mark))
    print(" PaddlePaddle %s（GPU 版只有官方索引，PyPI 上是 CPU 版）" % PADDLE_VERSION)
    p = d["paddle"]
    idx, whl = p.get("index", {}), p.get("wheel", {})
    print("   %-26s %s  %-12s" % ("索引页 paddlepaddle.org.cn", _fmt_ms(idx.get("ms")), "可达" if idx.get("ok") else "不可达"))
    print("   %-26s %s  %-12s" % ("轮子文件 bcebos CDN", _fmt_ms(whl.get("ms")), "可达" if whl.get("ok") else "不可达"))
    if not p.get("ok"):
        print("   [!] 取不到 GPU 轮子：将退回 PyPI 的 CPU 版（能跑，但识别很慢）")
    print(" 其它（只提示，不代下）")
    for r in d["extras"]:
        state = "可达" if r.get("ok") else "超时/不可达"
        print("   %-30s %s  %s" % (r["label"], _fmt_ms(r.get("ms")), state))
    print("-" * 74)
    print(" 结论：%s   pip=%-28s 权重=%s" % (
        {"cn": "国内网络", "intl": "海外网络", "mixed": "混合/加速网络"}.get(d["profile"], d["profile"]),
        d["pip"]["url"],
        d["model"]["alias"],
    ))
    if d.get("forced"):
        print(" 注意：本次是强制 --force %s 的结果，不是自动判断" % d["forced"])
    print("=" * 74)


def write_env(d: dict, path: Path = NET_ENV) -> None:
    lines = [
        "# Generated by net_detect.py: which mirrors answered fastest on this machine.",
        "# To switch mirrors: rerun install.bat, or delete this file and reinstall.",
        "PROFILE=%s" % d["profile"],
        "PIP_INDEX=%s" % d["pip"]["url"],
        "PADDLE_PDX_MODEL_SOURCE=%s" % d["model"]["alias"],
        "PADDLE_FALLBACK=%s" % ("0" if d["paddle"].get("ok") else "1"),
        "DETECTED_AT=%s" % d["at"],
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(" 已写入 %s" % path)


def read_env(root: Path = ROOT) -> dict:
    """读 net.env（大小写不敏感），找不到返回空 dict。"""
    p = Path(root) / "net.env"
    out = {}
    try:
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip().upper()] = v.strip()
    except Exception:
        return {}
    return out


def main() -> int:
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--write", action="store_true", help="把结果写入 net.env")
    ap.add_argument("--out", default=str(NET_ENV), help="net.env 写到别处（dry run 用）")
    ap.add_argument("--force", default="", choices=["", "cn", "intl"], help="强制国内 / 海外源")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    ap.add_argument("--quiet", action="store_true", help="只打结论")
    args = ap.parse_args()

    d = detect(args.force)
    if args.json:
        print(json.dumps(d, ensure_ascii=False, indent=2))
    elif args.quiet:
        print(" 网络：%s  pip=%s  权重=%s" % (d["profile"], d["pip"]["url"], d["model"]["alias"]))
    else:
        report(d)
    if args.write:
        write_env(d, Path(args.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
