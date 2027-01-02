# -*- coding: utf-8 -*-
"""把「星标内容」排成 PDF：一条星标 = 三栏对照 + 下面一行术语 / 来源。

版式（每条）：
    ① 原文截图    | ② 识别原文      | ③ 译文
    ------------------------------------------------------
    ④ 术语 / 名词（跨前两栏）        | ⑤ 来源、页码

页面 A4 横向（842 × 595）。长块不截断：先把三栏文字按可用高度切成若干段，每段一屏，
续段标「（续）」，截图只出现在第一段。
"""
import io
import os
import time

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (BaseDocTemplate, Frame, Image, KeepTogether,
                                PageTemplate, Paragraph, Spacer, Table, TableStyle)

PAGE = landscape(A4)                      # 842 × 595
MARGIN_X = 16 * mm
MARGIN_Y = 14 * mm
CONTENT_W = PAGE[0] - 2 * MARGIN_X        # ≈ 751

SHOT_W = 232.0                            # ① 截图列
COL_W = (CONTENT_W - SHOT_W) / 2.0        # ②③ 两列等宽 ≈ 259.6

TEXT_H = 340.0                            # 单屏正文可用高度（含标题行/术语行后仍不溢出）
SHOT_MAX_H = TEXT_H - 10                  # 截图最高可达正文高度，竖长块也能看清
FRAME_H = PAGE[1] - 2 * MARGIN_Y - 5 * mm # 整幅可用高度（整页图片条目用）

C_TXT = colors.HexColor("#1f2328")
C_DIM = colors.HexColor("#6b7280")
C_LINE = colors.HexColor("#d7dce2")
C_BAND = colors.HexColor("#f4f6f8")
C_STAR = colors.HexColor("#b45309")

# 版面标签中文：给人看的 PDF 里别出现 vision_footnote 这种内部名
LABEL_ZH = {
    "doc_title": "标题", "paragraph_title": "段落标题", "text": "正文",
    "abstract": "摘要", "content": "正文", "table": "表格",
    "table_title": "表标题", "table_caption": "表标题", "table_footnote": "表注",
    "footnote": "脚注", "vision_footnote": "脚注", "reference": "参考文献",
    "header": "页眉", "footer": "页脚", "number": "页码",
    "image": "图片", "figure": "插图", "figure_title": "图标题",
    "formula": "公式", "equation": "公式", "seal": "印章",
    "aside_text": "旁注", "chart": "图表", "list": "列表",
}


def _lbl(x):
    x = str(x or "text")
    return LABEL_ZH.get(x, x)

FONT = "MSYH"
FONT_B = "MSYHBD"
_fonts_ready = False


def _fonts():
    global _fonts_ready, FONT_B
    if _fonts_ready:
        return
    wins = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
    try:
        pdfmetrics.registerFont(TTFont(FONT, os.path.join(wins, "msyh.ttc"), subfontIndex=0))
    except Exception:
        pdfmetrics.registerFont(TTFont(FONT, os.path.join(wins, "simhei.ttf")))
    try:
        pdfmetrics.registerFont(TTFont(FONT_B, os.path.join(wins, "msyhbd.ttc"), subfontIndex=0))
    except Exception:
        FONT_B = FONT
    _fonts_ready = True


def _styles():
    return {
        "title": ParagraphStyle("t", fontName=FONT_B, fontSize=16.5, leading=21, textColor=C_TXT),
        "sub": ParagraphStyle("s", fontName=FONT, fontSize=9, leading=13, textColor=C_DIM),
        "coltitle": ParagraphStyle("ct", fontName=FONT_B, fontSize=8.2, leading=11, textColor=C_DIM),
        "body": ParagraphStyle("b", fontName=FONT, fontSize=8.6, leading=12.4,
                               textColor=C_TXT, alignment=TA_LEFT),
        "bodycjk": ParagraphStyle("bc", fontName=FONT, fontSize=9.1, leading=13.2,
                                  textColor=C_TXT),
        "small": ParagraphStyle("sm", fontName=FONT, fontSize=8.2, leading=11.8, textColor=C_TXT),
        "dim": ParagraphStyle("d", fontName=FONT, fontSize=8.2, leading=11.8, textColor=C_DIM),
        "itemno": ParagraphStyle("in", fontName=FONT_B, fontSize=10.5, leading=14, textColor=C_STAR),
        "cont": ParagraphStyle("cn", fontName=FONT, fontSize=7.8, leading=10.5, textColor=C_DIM),
    }


def _esc(s):
    return (str(s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def _h(par, width):
    """量一段文字在给定宽度下的高度（pt）。"""
    w, h = par.wrap(width, 10000)
    return h


def _fit(text, style, width, height):
    """把文字按可用高度切成若干段，尽量在空格/标点处断开，保证不截断内容。"""
    text = str(text or "")
    if not text:
        return [""]
    par = Paragraph(_esc(text), style)
    if _h(par, width) <= height:
        return [text]
    out, rest = [], text
    while rest:
        if _h(Paragraph(_esc(rest), style), width) <= height:
            out.append(rest)
            break
        lo, hi = 1, len(rest)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if _h(Paragraph(_esc(rest[:mid]), style), width) <= height:
                lo = mid
            else:
                hi = mid - 1
        cut = max(1, lo)
        best = max(rest.rfind(" ", 0, cut), rest.rfind("。", 0, cut), rest.rfind("，", 0, cut),
                   rest.rfind(". ", 0, cut), rest.rfind("; ", 0, cut))
        if best > cut * 0.55:
            cut = best + 1
        out.append(rest[:cut].rstrip())
        rest = rest[cut:].lstrip()
    return out or [text]


def _shot(img):
    """① 原页截图：等比缩放，高不超过 SHOT_MAX_H。"""
    if img is None:
        return Paragraph('<font color="#9aa3ad">（该页没有原图）</font>', _styles()["small"])
    w = SHOT_W - 12
    h = w * img.height / float(img.width)
    if h > SHOT_MAX_H:
        w = SHOT_MAX_H * img.width / float(img.height)
        h = SHOT_MAX_H
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    buf.seek(0)
    return Image(buf, width=w, height=h)


def _full(img, max_w, max_h):
    """整页图片条目：铺满正文宽，太高就按可用高度缩。"""
    w = max_w
    h = w * img.height / float(img.width)
    if h > max_h:
        h = max_h
        w = h * img.width / float(img.height)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    buf.seek(0)
    return Image(buf, width=w, height=h)


def _clip_list(arr, limit):
    """术语/专名过多时截断，避免把下面那行撑破。"""
    arr = [str(x) for x in arr if str(x).strip()]
    if len(arr) <= limit:
        return arr
    return arr[:limit] + ["…（共 %d 项）" % len(arr)]


def _cell(title, par, dst):
    """单元格 = 小标题 + 正文（同格内两行，方便跨页切分）。"""
    return [Paragraph(title, dst["coltitle"]), par]


def build_pdf(items, file_name, total_pages=0, engine_name="", out_path=None, no_tr=False,
              title="星标内容汇编", count_word="星标", extra="", on_progress=None):
    """items: [{page, bid, label, crop(PIL.Image|None), text, trans, terms, names, no_tr?}]

    no_tr=True：整本都是中文材料（只影响副标题）。
    每条还能带自己的 no_tr：那条本身是中文，就只排 ① 截图 + ② 识别原文，不出 ③ 译文栏，
    ② 因此占 ①②③ 原本两栏的宽度；其余条目照旧三栏。这样中英混排的书里，
    中文条目不会白占一个空译文栏。
    on_progress(n, total)：每排完一条回调一次，前端进度条据此一格一格走。
    """
    _fonts()
    dst = _styles()
    story = []

    story.append(Paragraph(title, dst["title"]))
    sub = "来源文件：《%s》" % _esc(file_name)
    if total_pages:
        sub += " · 全书 %d 页" % total_pages
    sub += " · 共 %d 条%s · 导出时间 %s" % (len(items), count_word, time.strftime("%Y-%m-%d %H:%M"))
    if extra:
        sub += extra
    if no_tr:
        sub += " · 中文材料（无译文栏）"
    elif engine_name:
        sub += " · 译文引擎：%s" % _esc(engine_name)
    story.append(Paragraph(sub, dst["sub"]))
    story.append(Spacer(1, 8))

    for n, it in enumerate(items, 1):
        if on_progress:
            try:
                on_progress(n, len(items))
            except Exception as _e:
                if type(_e).__name__ == "JobCancelled":
                    raise          # 用户点了「取消导出」：一路抛上去，别被吞掉
                pass
        fp_img = it.get("full_page")
        if fp_img is not None:
            # 图片条目：整页原图铺开，不出 ② 识别原文 / ③ 译文 两栏
            head_txt = "第 %d 页 · %s · 整页原图" % (it["page"] + 1, _esc(_lbl(it.get("label"))))
            head = Table(
                [[Paragraph("★ %d" % n, dst["itemno"]),
                  Paragraph(head_txt, dst["dim"])]],
                colWidths=[40, CONTENT_W - 40],
                style=TableStyle([
                    ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                    ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
                    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ]))
            pic = _full(fp_img, CONTENT_W - 2, FRAME_H - 78)
            srcinfo = "《%s》· 第 %d 页" % (_esc(it.get("book") or file_name), it["page"] + 1)
            if total_pages:
                srcinfo += "（共 %d 页）" % total_pages
            srcinfo += " · 块 #%s" % _esc(it.get("bid") or "")
            srcp = Paragraph('<font color="#6b7280">⑤ 来源 · 页码</font><br/>' + srcinfo, dst["small"])
            story.append(KeepTogether([head, Spacer(1, 4), pic, Spacer(1, 4), srcp]))
            story.append(Spacer(1, 10))
            continue
        item_no_tr = bool(it.get("no_tr", no_tr))      # 这一条自己要不要译文栏
        W2 = (CONTENT_W - SHOT_W) if item_no_tr else COL_W      # ② 栏宽
        if item_no_tr:
            tr_raw, tr_chunks = "", []
        else:
            tr_raw = (it.get("trans") or "").strip()
            if tr_raw:
                tr_chunks = _fit(tr_raw, dst["bodycjk"], COL_W - 12, TEXT_H)
            else:
                tr_chunks = ['<font color="#9aa3ad">（这条还没译过：在结果里点块上的「翻译」即可）</font>']
        # 原文分段要按「这一轮实际能给多宽」来切：
        # 有译文的轮次只给一栏宽；译文用完之后，原文独占 ②③ 两栏，切得宽、屏数更省。
        src_chunks, rest = [], str(it.get("text") or "")
        k = 0
        while rest.strip() and k < 60:
            wide = (k >= len(tr_chunks))
            avail = (W2 - 12) if item_no_tr else ((W2 * 2 - 12) if wide else (W2 - 12))
            ch = _fit(rest, dst["body"], avail, TEXT_H)[0]
            if not ch:
                break
            src_chunks.append(ch)
            rest = rest[len(ch):].lstrip()
            k += 1
        if not src_chunks:
            src_chunks = [""]
        rounds = max(len(src_chunks), len(tr_chunks))

        terms, names = it.get("terms") or [], it.get("names") or []
        lines = []
        if terms:
            lines.append("术语：" + "、".join(_clip_list(terms, 8)))
        if names:
            lines.append("专名：" + "、".join(_clip_list(names, 6)))
        terms_body = "<br/>".join(_esc(x) for x in lines) if lines else \
            '<font color="#9aa3ad">（本块没有术语或专名命中）</font>'
        terms_txt = '<font color="#6b7280">④ 术语 / 专名</font><br/>' + terms_body
        srcinfo = "《%s》· 第 %d 页" % (_esc(it.get("book") or file_name), it["page"] + 1)
        if total_pages:
            srcinfo += "（共 %d 页）" % total_pages
        srcinfo += " · 块 #%s" % _esc(it.get("bid") or "")
        src_txt = '<font color="#6b7280">⑤ 来源 · 页码</font><br/>' + srcinfo

        for k in range(rounds):
            first, last = (k == 0), (k == rounds - 1)
            head_txt = "第 %d 页 · %s" % (it["page"] + 1, _esc(_lbl(it.get("label"))))
            if not first:
                head_txt += ' · <font color="#9aa3ad">续 %d / %d</font>' % (k + 1, rounds)
            head = Table(
                [[Paragraph("★ %d" % n, dst["itemno"]),
                  Paragraph(head_txt, dst["dim"])]],
                colWidths=[40, CONTENT_W - 40],
                style=TableStyle([
                    ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                    ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
                    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ]))

            src_par = Paragraph(_esc(src_chunks[k] if k < len(src_chunks) else ""), dst["body"])
            tr_one = (tr_chunks[k] if k < len(tr_chunks) else "").strip()
            # 没译过时的提示语本身是 HTML，不能再转义
            tr_par = Paragraph(tr_one if not tr_raw else _esc(tr_one), dst["bodycjk"])
            shot = _shot(it.get("crop")) if first else None
            # 这一轮没有译文：首次保留 ① 截图，续屏让原文独占整幅（①②③ 全跨）
            span_tr = (not tr_one)
            full = span_tr and not first
            if item_no_tr:
                rows = [
                    [Paragraph("① 原文截图", dst["coltitle"]),
                     Paragraph("② 识别原文", dst["coltitle"])],
                    [shot if shot is not None else Paragraph("", dst["small"]), src_par],
                ]
            elif full:
                rows = [
                    [Paragraph("② 识别原文", dst["coltitle"]), "", ""],
                    [src_par, "", ""],
                ]
            else:
                rows = [
                    [Paragraph("① 原文截图", dst["coltitle"]),
                     Paragraph("② 识别原文", dst["coltitle"]),
                     Paragraph("" if span_tr else "③ 译文", dst["coltitle"])],
                    [shot if shot is not None else Paragraph("", dst["small"]), src_par,
                     "" if span_tr else tr_par],
                ]
            style = [
                ("BOX", (0, 0), (-1, -1), 0.5, C_LINE),
                ("LINEBELOW", (0, 0), (-1, 0), 0.5, C_LINE),
                ("LINEAFTER", (0, 0), (0, -1), 0.5, C_LINE),
                ("BACKGROUND", (0, 0), (-1, 0), C_BAND),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("LEFTPADDING", (0, 0), (-1, -1), 6), ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
            ]
            if item_no_tr:
                pass                                   # 两栏：① 与 ② 之间那条竖线已在基础样式里
            elif full:
                style += [("SPAN", (0, 0), (2, 0)), ("SPAN", (0, 1), (2, 1))]
            elif span_tr:
                style += [("SPAN", (1, 0), (2, 0)), ("SPAN", (1, 1), (2, 1))]
            else:
                style += [("LINEAFTER", (1, 0), (1, -1), 0.5, C_LINE)]
            if last and item_no_tr:
                # 中文材料：④ 术语、⑤ 来源各占一整行（别挤在 232pt 的窄格里）
                rows.append([Paragraph(terms_txt, dst["small"]), ""])
                rows.append([Paragraph(src_txt, dst["small"]), ""])
                style += [
                    ("SPAN", (0, 2), (1, 2)),
                    ("SPAN", (0, 3), (1, 3)),
                    ("LINEBELOW", (0, 1), (-1, 1), 0.5, C_LINE),
                    ("BACKGROUND", (0, 2), (-1, 2), C_BAND),
                    ("BACKGROUND", (0, 3), (-1, 3), C_BAND),
                    ("LEFTPADDING", (0, 2), (-1, -1), 6),
                ]
            elif last:
                rows.append([Paragraph(terms_txt, dst["small"]), "",
                             Paragraph(src_txt, dst["small"])])
                style += [
                    ("SPAN", (0, 2), (1, 2)),
                    ("LINEBELOW", (0, 1), (-1, 1), 0.5, C_LINE),
                    ("BACKGROUND", (0, 2), (-1, 2), C_BAND),
                    ("LEFTPADDING", (0, 2), (-1, 2), 6),
                ]
            # 用普通 Table + KeepTogether：整块要么整页放下，要么整块挪到下一页，
            # 绝不让 reportlab 把行切开（切开会截掉文字）。
            widths = [SHOT_W, W2] if item_no_tr else [SHOT_W, COL_W, COL_W]
            tbl = Table(rows, colWidths=widths, style=TableStyle(style))
            story.append(KeepTogether([head, tbl]))
            story.append(Spacer(1, 8))

        story.append(Spacer(1, 4))

    def _footer(canv, doc):
        canv.saveState()
        canv.setFont(FONT, 7.6)
        canv.setFillColor(C_DIM)
        maxw = CONTENT_W - 46                     # 右边要留给「第 N 页」
        left = "%s · %s" % (title, file_name)
        if canv.stringWidth(left, FONT, 7.6) > maxw:   # 长文件名按宽度截，不切半截字
            while left and canv.stringWidth(left + "…", FONT, 7.6) > maxw:
                left = left[:-1]
            left += "…"
        canv.drawString(MARGIN_X, 7.5 * mm, left)
        canv.drawRightString(PAGE[0] - MARGIN_X, 7.5 * mm, "第 %d 页" % doc.page)
        canv.restoreState()

    if out_path is None:
        out_path = io.BytesIO()
    doc = BaseDocTemplate(str(out_path) if isinstance(out_path, str) else out_path,
                          pagesize=PAGE,
                          leftMargin=MARGIN_X, rightMargin=MARGIN_X,
                          topMargin=MARGIN_Y, bottomMargin=MARGIN_Y + 5 * mm,
                          title="星标内容 · %s" % file_name, author="PaddleOCR-VL 工作台")
    frame = Frame(MARGIN_X, MARGIN_Y + 5 * mm, CONTENT_W,
                  PAGE[1] - 2 * MARGIN_Y - 5 * mm, id="f", showBoundary=0)
    doc.addPageTemplates([PageTemplate(id="p", frames=[frame], onPage=_footer)])
    doc.build(story)
    if on_progress:
        try:
            on_progress(0, 0)          # 哨兵：写完了，交给前端显示「打包中」
        except Exception:
            pass
    return out_path
