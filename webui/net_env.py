"""读取项目根目录的 net.env（由 net_detect.py 生成），给 app.py 用。

net.env 记录这台机器装依赖、下权重时走哪个源最快。缺失或读不出时退回
原来的默认值，不影响启动。
"""
from __future__ import annotations

from pathlib import Path

DEFAULT_MODEL_SOURCE = "BOS"


def read(root) -> dict:
    """把 net.env 读成 {KEY: VALUE}（键大写）。找不到返回 {}。"""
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


def model_source(root, default: str = DEFAULT_MODEL_SOURCE) -> str:
    """权重源别名：bos / modelscope / aistudio / huggingface。"""
    val = read(root).get("PADDLE_PDX_MODEL_SOURCE") or default
    return val
