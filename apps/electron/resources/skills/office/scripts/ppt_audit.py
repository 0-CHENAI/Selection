"""
ppt_audit — Deterministic, zero-LLM PPTX aesthetic, density & anti-AI-slop auditor
plus Contact-Sheet Montage builder for Selection's offline Python runtime.

Usage:
  python -s ppt_audit.py <deck.pptx> [--images img1.png img2.png ...] [--images-dir <dir>]
                                     [--montage out/montage.png] [--cols 4] [--json]
"""

from __future__ import annotations

import argparse
import json
import math
import posixpath
import re
import sys
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from lxml import etree
from PIL import Image, ImageDraw, ImageFont

EMU_PER_INCH = 914400.0
NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
}

_CJK_RE = re.compile(r"[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]")
_WORD_RE = re.compile(r"[A-Za-z0-9]+(?:[./%-][A-Za-z0-9]+)*")
_NUM_BADGE_RE = re.compile(r"^0[1-9]$")
_RAW_MATH_RE = re.compile(
    r"(?:\b[a-zA-Z]_[a-zA-Z0-9,{}\[\]]{1,6}(?:\^[a-zA-Z0-9{}]+)?|"
    r"[a-zA-Z0-9]\^\([^)]+\)|"
    r"Σ\([^)]+\)|"
    r"\\frac\{|\\sum_|\\sqrt\{)"
)


@dataclass
class ShapeBox:
    kind: str  # "shape", "textbox", "picture", "table", "chart", "group"
    name: str
    x: float
    y: float
    w: float
    h: float
    has_fill: bool
    has_border: bool
    prst_geom: str
    text: str
    paragraphs: list[str]
    font_sizes: list[float]
    is_cust_geom: bool = False
    algn: str = "l"
    z_index: int = 0

    @property
    def right(self) -> float:
        return self.x + self.w

    @property
    def bottom(self) -> float:
        return self.y + self.h

    @property
    def cx(self) -> float:
        return self.x + self.w / 2.0

    @property
    def cy(self) -> float:
        return self.y + self.h / 2.0

    @property
    def area(self) -> float:
        return max(0.0, self.w * self.h)


def _estimate_ink_box(s: ShapeBox) -> tuple[float, float, float, float]:
    """Estimate tight rendered glyph bounds (x0, y0, x1, y1 in inches), stripping CJK cushion & leading."""
    avg_pt = sum(s.font_sizes) / len(s.font_sizes) if s.font_sizes else 11.5
    max_w_pt = 0.0
    for line in s.paragraphs:
        w_pt = 0.0
        for ch in line:
            if _CJK_RE.match(ch):
                w_pt += avg_pt * 1.02
            elif ch.isupper():
                w_pt += avg_pt * 0.64
            elif ch == " ":
                w_pt += avg_pt * 0.30
            else:
                w_pt += avg_pt * 0.54
        if w_pt > max_w_pt:
            max_w_pt = w_pt
    ink_w = min(s.w, max(0.14, max_w_pt / 72.0 + 0.03))
    if s.algn == "r":
        x0, x1 = s.right - ink_w, s.right
    elif s.algn == "ctr":
        x0, x1 = s.cx - ink_w / 2.0, s.cx + ink_w / 2.0
    else:
        x0, x1 = s.x, s.x + ink_w
    if len(s.paragraphs) == 1:
        # Single-line DrawingML text boxes carry extra leading + descender padding (~30-38% on large numerals)
        top_trim = min(0.10, s.h * 0.14)
        bot_ratio = 0.36 if avg_pt >= 20.0 else 0.25
        bot_trim = s.h * bot_ratio
    else:
        top_trim = min(0.06, s.h * 0.10)
        bot_trim = min(0.12, s.h * 0.16)
    y0 = s.y + top_trim
    y1 = max(y0 + 0.04, s.bottom - bot_trim)
    return (x0, y0, x1, y1)


def _count_effective_units(text: str) -> int:
    """Count CJK characters + Latin/numeric words as a unified information-density proxy."""
    cjk = len(_CJK_RE.findall(text))
    words = len(_WORD_RE.findall(text))
    return cjk + words


def _estimate_text_height_in(paragraphs: list[str], width_in: float, font_pt: float) -> float:
    if not paragraphs:
        return 0.0
    usable_pt = max(24.0, width_in * 72.0 - 10.0)
    total_lines = 0
    for para in paragraphs:
        if not para.strip():
            total_lines += 1
            continue
        cur = 0.0
        p_lines = 1
        for ch in para:
            if _CJK_RE.match(ch):
                cw = font_pt * 1.03
            elif ch.isupper():
                cw = font_pt * 0.64
            elif ch == " ":
                cw = font_pt * 0.30
            else:
                cw = font_pt * 0.54
            if cur + cw > usable_pt and cur > 0:
                p_lines += 1
                cur = cw
            else:
                cur += cw
        total_lines += p_lines
    return (total_lines * font_pt * 1.24) / 72.0


def _overlap_area(a: ShapeBox, b: ShapeBox) -> float:
    ix = max(0.0, min(a.right, b.right) - max(a.x, b.x))
    iy = max(0.0, min(a.bottom, b.bottom) - max(a.y, b.y))
    return ix * iy


def _resolve_slide_parts(zf: zipfile.ZipFile) -> tuple[list[str], float, float]:
    slide_w, slide_h = 13.333, 7.5
    names = set(zf.namelist())
    if "ppt/presentation.xml" not in names:
        slides = sorted(
            [n for n in names if re.match(r"^ppt/slides/slide\d+\.xml$", n)],
            key=lambda s: int(re.search(r"slide(\d+)\.xml$", s).group(1)),
        )
        return slides, slide_w, slide_h

    pres_root = etree.fromstring(zf.read("ppt/presentation.xml"))
    sld_sz = pres_root.find("p:sldSz", NS)
    if sld_sz is not None:
        cx = sld_sz.get("cx")
        cy = sld_sz.get("cy")
        if cx and cy:
            slide_w = int(cx) / EMU_PER_INCH
            slide_h = int(cy) / EMU_PER_INCH

    rel_map: dict[str, str] = {}
    rels_path = "ppt/_rels/presentation.xml.rels"
    if rels_path in names:
        rels_root = etree.fromstring(zf.read(rels_path))
        for rel in rels_root.findall("rel:Relationship", NS):
            rid = rel.get("Id")
            target = rel.get("Target", "")
            if rid and target:
                norm = target.lstrip("/")
                if not norm.startswith("ppt/"):
                    norm = f"ppt/{norm}"
                rel_map[rid] = norm

    ordered: list[str] = []
    sld_id_lst = pres_root.find("p:sldIdLst", NS)
    if sld_id_lst is not None:
        for sld_id in sld_id_lst.findall("p:sldId", NS):
            rid = sld_id.get(f"{{{NS['r']}}}id")
            if rid and rid in rel_map and rel_map[rid] in names:
                ordered.append(rel_map[rid])

    if not ordered:
        ordered = sorted(
            [n for n in names if re.match(r"^ppt/slides/slide\d+\.xml$", n)],
            key=lambda s: int(re.search(r"slide(\d+)\.xml$", s).group(1)),
        )
    return ordered, slide_w, slide_h


def _parse_xfrm(elem: etree._Element) -> tuple[float, float, float, float] | None:
    xfrm = elem.find("p:spPr/a:xfrm", NS)
    if xfrm is None:
        xfrm = elem.find("p:xfrm", NS)
    if xfrm is None:
        xfrm = elem.find("p:grpSpPr/a:xfrm", NS)
    if xfrm is None:
        return None
    off = xfrm.find("a:off", NS)
    ext = xfrm.find("a:ext", NS)
    if off is None or ext is None:
        return None
    try:
        x = int(off.get("x", "0")) / EMU_PER_INCH
        y = int(off.get("y", "0")) / EMU_PER_INCH
        w = int(ext.get("cx", "0")) / EMU_PER_INCH
        h = int(ext.get("cy", "0")) / EMU_PER_INCH
        return (x, y, w, h)
    except ValueError:
        return None


def _extract_text_and_sizes(elem: etree._Element) -> tuple[str, list[str], list[float]]:
    paragraphs: list[str] = []
    sizes: list[float] = []
    tx_body = elem.find("p:txBody", NS)
    if tx_body is None:
        # Tables store text inside a:tc/a:txBody
        tx_bodies = elem.findall(".//a:txBody", NS)
    else:
        tx_bodies = [tx_body]

    for tb in tx_bodies:
        for p in tb.findall("a:p", NS):
            parts: list[str] = []
            for child in p:
                local = etree.QName(child).localname
                if local == "br":
                    line = "".join(parts).strip()
                    if line:
                        paragraphs.append(line)
                    parts = []
                elif local == "r":
                    t_el = child.find("a:t", NS)
                    if t_el is not None and t_el.text:
                        parts.append(t_el.text)
                    rpr = child.find("a:rPr", NS)
                    if rpr is not None and rpr.get("sz"):
                        try:
                            sizes.append(int(rpr.get("sz")) / 100.0)
                        except ValueError:
                            pass
            line = "".join(parts).strip()
            if line:
                paragraphs.append(line)
    return "\n".join(paragraphs), paragraphs, sizes


def _parse_slide_shapes(xml_bytes: bytes) -> list[ShapeBox]:
    root = etree.fromstring(xml_bytes)
    sp_tree = root.find("p:cSld/p:spTree", NS)
    if sp_tree is None:
        return []

    shapes: list[ShapeBox] = []
    z_counter = [0]

    def _walk(container: etree._Element, tx: float = 0.0, ty: float = 0.0, sx: float = 1.0, sy: float = 1.0) -> None:
        for child in container:
            tag = etree.QName(child).localname
            if tag not in ("sp", "pic", "graphicFrame", "grpSp"):
                continue
            if tag == "grpSp":
                g_xfrm = child.find("p:grpSpPr/a:xfrm", NS)
                sub_tx, sub_ty, sub_sx, sub_sy = tx, ty, sx, sy
                if g_xfrm is not None:
                    off = g_xfrm.find("a:off", NS)
                    ext = g_xfrm.find("a:ext", NS)
                    ch_off = g_xfrm.find("a:chOff", NS)
                    ch_ext = g_xfrm.find("a:chExt", NS)
                    if off is not None and ext is not None and ch_off is not None and ch_ext is not None:
                        try:
                            ox = int(off.get("x", "0")) / EMU_PER_INCH
                            oy = int(off.get("y", "0")) / EMU_PER_INCH
                            ex = int(ext.get("cx", "0")) / EMU_PER_INCH
                            ey = int(ext.get("cy", "0")) / EMU_PER_INCH
                            cox = int(ch_off.get("x", "0")) / EMU_PER_INCH
                            coy = int(ch_off.get("y", "0")) / EMU_PER_INCH
                            cex = int(ch_ext.get("cx", "0")) / EMU_PER_INCH
                            cey = int(ch_ext.get("cy", "0")) / EMU_PER_INCH
                            if cex > 1e-4 and cey > 1e-4 and ex > 1e-4 and ey > 1e-4:
                                rsx = ex / cex
                                rsy = ey / cey
                                sub_sx = sx * rsx
                                sub_sy = sy * rsy
                                sub_tx = tx + sx * (ox - cox * rsx)
                                sub_ty = ty + sy * (oy - coy * rsy)
                        except ValueError:
                            pass
                _walk(child, sub_tx, sub_ty, sub_sx, sub_sy)
                continue

            box = _parse_xfrm(child)
            if box is None:
                continue
            rx, ry, rw, rh = box
            x = tx + rx * sx
            y = ty + ry * sy
            w = rw * sx
            h = rh * sy
            if w <= 0.001 or h <= 0.001:
                continue

            z_idx = z_counter[0]
            z_counter[0] += 1
            cnv_pr = child.find(".//p:cNvPr", NS)
            name = cnv_pr.get("name", "") if cnv_pr is not None else ""
            text, paragraphs, sizes = _extract_text_and_sizes(child)

            if tag == "pic":
                shapes.append(ShapeBox("picture", name, x, y, w, h, True, False, "pic", "", [], [], False, "l", z_idx))
            elif tag == "graphicFrame":
                is_table = child.find(".//a:tbl", NS) is not None
                is_chart = child.find(".//c:chart", NS) is not None
                kind = "table" if is_table else ("chart" if is_chart else "graphic")
                shapes.append(ShapeBox(kind, name, x, y, w, h, True, False, kind, text, paragraphs, sizes, False, "l", z_idx))
            else:
                sp_pr = child.find("p:spPr", NS)
                nv_sp = child.find("p:nvSpPr/p:cNvSpPr", NS)
                is_tx_box = nv_sp is not None and nv_sp.get("txBox") in ("1", "true")
                has_fill = False
                has_border = False
                prst = ""
                is_cust_geom = False
                if sp_pr is not None:
                    if sp_pr.find("a:solidFill", NS) is not None or sp_pr.find("a:gradFill", NS) is not None or sp_pr.find("a:blipFill", NS) is not None:
                        has_fill = True
                    ln = sp_pr.find("a:ln", NS)
                    if ln is not None and ln.find("a:noFill", NS) is None and (ln.find("a:solidFill", NS) is not None or ln.get("w")):
                        has_border = True
                    geom = sp_pr.find("a:prstGeom", NS)
                    if geom is not None:
                        prst = geom.get("prst", "")
                    elif sp_pr.find("a:custGeom", NS) is not None:
                        is_cust_geom = True
                ppr = child.find("p:txBody/a:p/a:pPr", NS)
                algn = ppr.get("algn", "l") if ppr is not None else "l"
                kind = "textbox" if (is_tx_box and not has_fill and not has_border) else "shape"
                shapes.append(ShapeBox(kind, name, x, y, w, h, has_fill, has_border, prst, text, paragraphs, sizes, is_cust_geom, algn, z_idx))

    _walk(sp_tree)
    return shapes


def _major_layout_boxes(shapes: list[ShapeBox], slide_w: float, slide_h: float) -> tuple[list[ShapeBox], dict[str, int]]:
    """Extract major structural content elements (excluding backdrops, headers, footers, hairlines)."""
    boxes: list[ShapeBox] = []
    counts = {"cards": 0, "tables": 0, "visuals": 0, "text_blocks": 0}

    for s in shapes:
        # Ignore full-bleed backgrounds, headers, footers, and tiny hairlines/icons
        if s.w >= slide_w * 0.85 and s.h >= slide_h * 0.85:
            continue
        if s.y + s.h <= 1.25 or s.y >= slide_h - 0.65:
            continue
        if s.w < 0.75 or s.h < 0.45:
            continue

        if s.kind == "table":
            counts["tables"] += 1
            boxes.append(s)
        elif s.kind in ("picture", "chart"):
            counts["visuals"] += 1
            boxes.append(s)
        elif s.kind == "shape" and (s.has_fill or s.has_border) and s.w >= 1.2 and s.h >= 0.7:
            counts["cards"] += 1
            boxes.append(s)
        elif s.text and s.w >= 1.5 and s.h >= 0.6:
            counts["text_blocks"] += 1
            boxes.append(s)
    return boxes, counts


def _box_iou(a: ShapeBox, b: ShapeBox) -> float:
    inter = _overlap_area(a, b)
    if inter <= 0:
        return 0.0
    union = a.area + b.area - inter
    return inter / max(1e-6, union)


def _structural_layout_similarity(boxes_a: list[ShapeBox], boxes_b: list[ShapeBox]) -> float:
    """Compute greedy one-to-one matched bounding-box similarity between two slides' content elements.

    Unlike a flat union occupancy mask, this distinguishes 4 horizontal bands from 2 vertical columns
    or sidebar+chart layouts even when all slides fill the canvas well.
    """
    if not boxes_a or not boxes_b:
        return 0.0
    # Prefer structural containers/visuals over child textboxes when containers are present
    def _filter_primary(bxs: list[ShapeBox]) -> list[ShapeBox]:
        struct = [b for b in bxs if b.kind in ("shape", "table", "picture", "chart")]
        if len(struct) >= 2:
            # Drop nested sub-blocks that sit completely inside a larger container
            outer = []
            for b in struct:
                contained = any(
                    o is not b and o.area > b.area * 1.4 and _overlap_area(b, o) >= b.area * 0.85
                    for o in struct
                )
                if not contained:
                    outer.append(b)
            return outer or struct
        return bxs

    pa = _filter_primary(boxes_a)
    pb = _filter_primary(boxes_b)
    if not pa or not pb:
        return 0.0

    # Require comparable structural count
    count_ratio = min(len(pa), len(pb)) / max(len(pa), len(pb))
    if count_ratio < 0.65:
        return count_ratio * 0.5

    pairs: list[tuple[float, int, int]] = []
    for i, a in enumerate(pa):
        for j, b in enumerate(pb):
            # Penalize matching completely different element families (e.g. chart vs card)
            kind_mult = 1.0 if (a.kind == b.kind or {a.kind, b.kind} <= {"picture", "chart"}) else 0.45
            pairs.append((_box_iou(a, b) * kind_mult, i, j))
    pairs.sort(reverse=True)

    used_a: set[int] = set()
    used_b: set[int] = set()
    total_sim = 0.0
    for sim, i, j in pairs:
        if i in used_a or j in used_b:
            continue
        used_a.add(i)
        used_b.add(j)
        total_sim += sim
    return total_sim / max(len(pa), len(pb))


def _is_equal_card_row(shapes: list[ShapeBox], slide_w: float, slide_h: float) -> list[ShapeBox]:
    """Return card shapes forming a >=3 equal-width side-by-side row in the content band."""
    cards = [
        s
        for s in shapes
        if s.kind == "shape"
        and (s.has_fill or s.has_border)
        and 1.6 <= s.w <= slide_w * 0.38
        and 1.4 <= s.h <= slide_h * 0.72
        and 1.1 <= s.y <= slide_h * 0.62
    ]
    if len(cards) < 3:
        return []
    # Group cards sharing similar y and similar width
    for base in cards:
        row = [
            c
            for c in cards
            if abs(c.y - base.y) <= 0.30
            and abs(c.w - base.w) / max(base.w, 0.1) <= 0.14
            and abs(c.h - base.h) / max(base.h, 0.1) <= 0.22
        ]
        if len(row) >= 3:
            # Verify they are horizontally distributed (not stacked on same x)
            xs = sorted(c.x for c in row)
            if xs[-1] - xs[0] >= slide_w * 0.40:
                return row
    return []


def _analyze_png(png_path: Path) -> dict[str, Any]:
    with Image.open(png_path) as im:
        rgb_im = im.convert("RGB")
        # Downsample for fast pixel stats
        small = rgb_im.resize((320, 180), Image.Resampling.BILINEAR)
        arr = np.asarray(small, dtype=np.int16)

    # Estimate dominant background from top/bottom/side edges
    border = np.concatenate([arr[0, :, :], arr[-1, :, :], arr[:, 0, :], arr[:, -1, :]], axis=0)
    bg_rgb = np.median(border, axis=0)
    lum = float(0.299 * bg_rgb[0] + 0.587 * bg_rgb[1] + 0.114 * bg_rgb[2])

    diff = np.max(np.abs(arr - bg_rgb[None, None, :]), axis=2)
    ink_cov = float(np.mean(diff > 18))

    # Bottom content band (62% to 89% height, excluding footer line at very bottom)
    bot_band = diff[int(180 * 0.62) : int(180 * 0.89), int(320 * 0.06) : int(320 * 0.94)]
    bot_empty = float(np.mean(bot_band <= 18))

    return {
        "path": str(png_path),
        "bg_luminance": round(lum, 1),
        "is_dark": lum < 95.0,
        "ink_coverage": round(ink_cov, 3),
        "bottom_third_empty": round(bot_empty, 3),
    }


def build_montage(image_paths: list[Path], out_path: Path, cols: int = 4) -> Path:
    """Create a labeled contact-sheet grid of all rendered slide PNGs."""
    imgs: list[tuple[int, Image.Image]] = []
    for idx, p in enumerate(image_paths, 1):
        with Image.open(p) as im:
            imgs.append((idx, im.convert("RGB")))

    if not imgs:
        raise ValueError("No images provided for montage")

    cols = max(1, min(cols, len(imgs)))
    rows = math.ceil(len(imgs) / cols)
    thumb_w = 520
    aspect = imgs[0][1].height / max(1, imgs[0][1].width)
    thumb_h = max(180, int(round(thumb_w * aspect)))
    pad = 24
    label_h = 30

    canvas_w = pad + cols * (thumb_w + pad)
    canvas_h = pad + rows * (thumb_h + label_h + pad)
    sheet = Image.new("RGB", (canvas_w, canvas_h), (24, 29, 39))
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.load_default()

    for i, (slide_num, im) in enumerate(imgs):
        r = i // cols
        c = i % cols
        x = pad + c * (thumb_w + pad)
        y = pad + r * (thumb_h + label_h + pad)
        resized = im.resize((thumb_w, thumb_h), Image.Resampling.LANCZOS)
        # Subtle 1px frame
        draw.rectangle([x - 1, y - 1, x + thumb_w, y + thumb_h], outline=(78, 89, 108), width=1)
        sheet.paste(resized, (x, y))
        draw.text((x + 2, y + thumb_h + 7), f"Slide {slide_num:02d}", fill=(210, 218, 230), font=font)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, format="PNG", optimize=True)
    return out_path


def _extract_template_logo_boxes(
    zf: zipfile.ZipFile,
    slide_part: str,
    slide_xml: bytes,
    slide_w: float,
    slide_h: float,
    cache: dict[str, list[ShapeBox]],
) -> list[ShapeBox]:
    """Return non-backdrop fixed <p:pic> logo boxes inherited from a slide's SlideLayout and SlideMaster."""
    sroot = etree.fromstring(slide_xml)
    if sroot.get("showMasterSp", "1") == "0":
        return []
    names = set(zf.namelist())

    def _rels_target(part: str, rel_suffix: str) -> str | None:
        d, b = posixpath.split(part)
        rp = f"{d}/_rels/{b}.rels" if d else f"_rels/{b}.rels"
        if rp not in names:
            return None
        rroot = etree.fromstring(zf.read(rp))
        for rel in rroot.findall("rel:Relationship", NS):
            if (rel.get("Type") or "").endswith(rel_suffix):
                tgt = rel.get("Target", "")
                cand = tgt.lstrip("/") if tgt.startswith("/") else posixpath.normpath(posixpath.join(d, tgt))
                if cand in names:
                    return cand
        return None

    def _logo_pics(part: str) -> list[ShapeBox]:
        if part in cache:
            return cache[part]
        out: list[ShapeBox] = []
        for s in _parse_slide_shapes(zf.read(part)):
            if s.kind != "picture":
                continue
            # Ignore full-bleed background images; keep logos/emblems (<= 22% slide area)
            if s.area > slide_w * slide_h * 0.22:
                continue
            if s.w >= 0.18 and s.h >= 0.12:
                out.append(s)
        cache[part] = out
        return out

    logos: list[ShapeBox] = []
    layout_part = _rels_target(slide_part, "/slideLayout")
    if layout_part:
        logos.extend(_logo_pics(layout_part))
        lroot = etree.fromstring(zf.read(layout_part))
        if lroot.get("showMasterSp", "1") != "0":
            master_part = _rels_target(layout_part, "/slideMaster")
            if master_part:
                logos.extend(_logo_pics(master_part))
    return logos


def audit_deck(
    pptx_path: Path,
    image_paths: list[Path] | None = None,
    montage_path: Path | None = None,
    cols: int = 4,
) -> dict[str, Any]:
    issues: list[dict[str, Any]] = []
    slide_reports: list[dict[str, Any]] = []

    with zipfile.ZipFile(pptx_path, "r") as zf:
        slide_parts, slide_w, slide_h = _resolve_slide_parts(zf)
        logo_cache: dict[str, list[ShapeBox]] = {}
        parsed_slides = []
        for idx, part in enumerate(slide_parts):
            sbytes = zf.read(part)
            parsed_slides.append(
                (
                    idx + 1,
                    part,
                    _parse_slide_shapes(sbytes),
                    _extract_template_logo_boxes(zf, part, sbytes, slide_w, slide_h, logo_cache),
                )
            )

    total_slides = len(parsed_slides)
    prev_content_sig: tuple[int, list[ShapeBox], dict[str, int]] | None = None
    equal_card_slides: list[int] = []
    sandwich_slides: list[int] = []
    numbered_list_slides: list[int] = []
    visual_slides = 0
    content_slides = 0
    dark_slides = 0

    for slide_num, part, shapes, template_logos in parsed_slides:
        all_text = "\n".join(s.text for s in shapes if s.text)
        eff_units = _count_effective_units(all_text)
        all_sizes = [sz for s in shapes for sz in s.font_sizes]
        max_font = max(all_sizes) if all_sizes else 0.0
        min_font = min(all_sizes) if all_sizes else 0.0

        # Identify cover / section divider / closing thesis slides (calibrated for SVG-Native pt scale)
        is_cover_or_divider = (
            slide_num == 1
            or (max_font >= 33.0 and eff_units <= 80)
            or (slide_num == total_slides and eff_units <= 75 and max_font >= 28.0)
        )
        if not is_cover_or_divider:
            content_slides += 1

        # Count real non-backdrop visuals / structured exhibits (supports both OOXML objects and SVG-Native vector graphics)
        has_table = any(s.kind == "table" for s in shapes)
        has_chart = any(s.kind == "chart" for s in shapes)
        non_backdrop_pics = [
            s
            for s in shapes
            if s.kind == "picture" and not (s.w >= slide_w * 0.85 and s.h >= slide_h * 0.85)
        ]
        has_major_pic = any(s.w >= 2.2 and s.h >= 1.5 for s in non_backdrop_pics)
        has_formula_exhibits = sum(1 for s in non_backdrop_pics if s.w >= 1.4 and s.h >= 0.35) >= 2
        has_diagram_nodes = (
            sum(
                1
                for s in shapes
                if s.kind == "shape"
                and (s.has_fill or s.has_border)
                and s.prst_geom in ("ellipse", "chevron", "rightArrow", "roundRect")
                and 0.18 <= s.w <= 3.5
                and s.y >= 1.1
            )
            >= 4
        )
        # SVG-Native vector bar charts / stacked strips (excludes large text cards)
        svg_bars = [
            s
            for s in shapes
            if s.kind == "shape"
            and s.has_fill
            and not s.text
            and s.y >= 1.1
            and s.bottom <= slide_h - 0.55
            and not (s.w >= slide_w * 0.85 and s.h >= slide_h * 0.85)
            and (
                (0.14 <= s.h <= 0.65 and s.w >= 0.25)
                or (0.14 <= s.w <= 0.70 and s.h >= 0.35)
            )
        ]
        has_svg_bars = len(svg_bars) >= 3
        # SVG-Native curves, diagonal arrows/connectors, polygons, or scatter/dot-plot markers
        svg_curves = [
            s
            for s in shapes
            if s.kind == "shape"
            and s.is_cust_geom
            and s.w >= 0.14
            and s.h >= 0.14
            and s.y >= 1.1
            and s.bottom <= slide_h - 0.55
        ]
        svg_markers = [
            s
            for s in shapes
            if s.kind == "shape"
            and (s.has_fill or s.has_border)
            and not s.text
            and 0.05 <= s.w <= 0.45
            and 0.05 <= s.h <= 0.45
            and s.y >= 1.1
            and s.bottom <= slide_h - 0.55
        ]
        has_svg_diagram = len(svg_curves) >= 2 or len(svg_markers) >= 3
        # SVG-Native borderless consulting tables (>=3 aligned horizontal rules in body with multi-cell text)
        body_hrules = [
            s
            for s in shapes
            if s.kind == "shape"
            and not s.text
            and s.h <= 0.04
            and s.w >= 3.5
            and 1.55 <= s.y <= slide_h - 0.95
        ]
        has_svg_table = len(body_hrules) >= 3 and sum(1 for s in shapes if s.text and 1.55 <= s.y <= slide_h - 0.95) >= 8
        has_visual = (
            has_table
            or has_chart
            or has_major_pic
            or has_formula_exhibits
            or has_diagram_nodes
            or has_svg_bars
            or has_svg_diagram
            or has_svg_table
        )
        if has_visual and not is_cover_or_divider:
            visual_slides += 1

        # 1) AI vertical-bar list / card detection (3pt-10pt thick vertical strips; ignores <=1.6pt hairlines)
        thick_vbars = [
            s
            for s in shapes
            if s.kind == "shape"
            and s.has_fill
            and 0.035 <= s.w <= 0.14
            and s.h >= 0.65
            and (s.h / max(s.w, 0.001)) >= 5.5
            and s.y >= 1.0
            and s.h < slide_h * 0.78
        ]
        if len(thick_vbars) >= 2:
            issues.append(
                {
                    "severity": "warn",
                    "code": "ai_vertical_bar_cards",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} has {len(thick_vbars)} vertical accent bars (0.035–0.14\" wide), "
                        "a classic AI-slop motif. Redesign the SVG slide with borderless editorial columns, hairline dividers, or bespoke visual diagrams."
                    ),
                }
            )

        # 2) Decorative horizontal accent bar under title
        title_bars = [
            s
            for s in shapes
            if s.kind == "shape"
            and s.has_fill
            and not s.text
            and 0.025 <= s.h <= 0.12
            and 0.35 <= s.w <= 4.5
            and 0.72 <= s.y <= 1.65
            and s.x <= 2.6
        ]
        if title_bars and not is_cover_or_divider:
            issues.append(
                {
                    "severity": "warn",
                    "code": "title_accent_line",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} has a decorative horizontal accent bar under the title. "
                        "Remove it and rely on clean typography scale + full-width editorial rule or whitespace."
                    ),
                }
            )

        # 3) Equal-width card row & Top-Middle-Bottom 3-tier sandwich
        # (Skip genuine arrow-connected pipelines/diagrams that have directional arrows between stages)
        has_pipeline_arrows = (
            sum(
                1
                for s in shapes
                if s.kind == "shape"
                and s.prst_geom in ("rightArrow", "chevron", "triangle", "line", "")
                and s.w <= 0.85
                and s.h <= 0.50
                and 1.5 <= s.y <= slide_h * 0.65
            )
            >= 2
        )
        eq_cards = [] if has_pipeline_arrows else _is_equal_card_row(shapes, slide_w, slide_h)
        if eq_cards and not is_cover_or_divider:
            equal_card_slides.append(slide_num)
            bottom_banners = [
                s
                for s in shapes
                if s.kind == "shape"
                and s.has_fill
                and s.w >= slide_w * 0.72
                and 0.42 <= s.h <= 1.55
                and s.y >= slide_h * 0.68
            ]
            if bottom_banners:
                sandwich_slides.append(slide_num)
                issues.append(
                    {
                        "severity": "warn",
                        "code": "top_middle_bottom_sandwich",
                        "slide": slide_num,
                        "message": (
                            f"Slide {slide_num} uses the cliché top-middle-bottom 3-tier card+banner stack. "
                            "Restructure into an asymmetric split, consulting table, bento grid, or chart+insights."
                        ),
                    }
                )

        # 4) Hollow card check (large filled box with sparse text and empty bottom void)
        if not is_cover_or_divider:
            card_boxes = [
                s
                for s in shapes
                if s.kind == "shape"
                and (s.has_fill or s.has_border)
                and s.w >= 2.0
                and 1.8 <= s.h <= slide_h * 0.78
                and not (s.w >= slide_w * 0.80 and s.h >= slide_h * 0.70)
            ]
            hollow_count = 0
            for card in card_boxes:
                has_nested_visual = any(
                    v.kind in ("picture", "table", "chart") and v.w >= 0.8 and _overlap_area(card, v) > 0.25
                    for v in shapes
                    if v is not card
                )
                if has_nested_visual:
                    continue
                # Ignore architecture containers holding >=2 genuine nested content sub-blocks
                # (explicitly exclude thin vertical accent strips w < 0.45")
                nested_blocks = [
                    other
                    for other in shapes
                    if other is not card
                    and other.kind == "shape"
                    and other.w >= 0.45
                    and other.h >= 0.35
                    and _overlap_area(card, other) > 0.25
                    and other.area < card.area * 0.75
                ]
                if len(nested_blocks) >= 2:
                    continue

                # Compute actual bottommost rendered text/icon Y inside this card
                bottommost_y: float | None = None
                if card.paragraphs:
                    avg_pt = sum(card.font_sizes) / len(card.font_sizes) if card.font_sizes else 11.5
                    est_h = _estimate_text_height_in(card.paragraphs, max(1.0, card.w - 0.35), avg_pt)
                    bottommost_y = card.y + 0.18 + est_h

                for child in shapes:
                    if child is card:
                        continue
                    inside = (
                        card.x - 0.05 <= child.cx <= card.right + 0.05
                        and card.y - 0.05 <= child.cy <= card.bottom + 0.05
                    )
                    if not inside:
                        continue
                    if child.paragraphs:
                        c_pt = sum(child.font_sizes) / len(child.font_sizes) if child.font_sizes else 11.5
                        c_est = _estimate_text_height_in(child.paragraphs, max(0.6, child.w - 0.08), c_pt)
                        c_end = min(card.bottom, child.y + min(child.h, c_est + 0.12))
                        bottommost_y = c_end if bottommost_y is None else max(bottommost_y, c_end)
                    elif child.kind == "picture" and child.w <= 0.8:
                        c_end = min(card.bottom, child.bottom)
                        bottommost_y = c_end if bottommost_y is None else max(bottommost_y, c_end)

                if bottommost_y is None:
                    continue
                used_span = max(0.0, bottommost_y - card.y)
                empty_bottom = max(0.0, card.bottom - bottommost_y)
                fill_ratio = used_span / max(0.1, card.h)
                if fill_ratio < 0.45 and empty_bottom >= 1.25:
                    hollow_count += 1
            if hollow_count > 0:
                issues.append(
                    {
                        "severity": "warn",
                        "code": "hollow_card",
                        "slide": slide_num,
                        "message": (
                            f"Slide {slide_num} has {hollow_count} hollow card(s) with large empty bottom space. "
                            "Remove unnecessary boxes (cardless grid), tighten box height, or add concrete data/evidence."
                        ),
                    }
                )

        # 5) Low content density on content slides without visual exhibits
        if not is_cover_or_divider and not has_visual and eff_units < 42:
            issues.append(
                {
                    "severity": "warn",
                    "code": "low_content_density",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} appears sparse ({eff_units} effective CJK/word units and no chart/table/diagram). "
                        "Enrich with concrete metrics, comparison dimensions, or convert into a structured exhibit."
                    ),
                }
            )

        # 5b) Numbered-row list tracking (prevents replacing vertical-bar cards with repetitive 01/02/03 lists)
        if not is_cover_or_divider:
            num_badges = {
                s.text.strip()
                for s in shapes
                if s.text and _NUM_BADGE_RE.match(s.text.strip()) and s.y < slide_h - 0.75
            }
            if {"01", "02", "03"}.issubset(num_badges):
                numbered_list_slides.append(slide_num)

        # 5c) Raw ASCII math markup check (flags ugly unrendered equations like b_u^k, e^(-β_u), Σ(...))
        raw_math_hits = _RAW_MATH_RE.findall(all_text)
        if not is_cover_or_divider and len(raw_math_hits) >= 4:
            sample = ", ".join(dict.fromkeys(raw_math_hits[:4]))
            issues.append(
                {
                    "severity": "warn",
                    "code": "raw_math_markup",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} contains {len(raw_math_hits)} raw ASCII/LaTeX math tokens ({sample}). "
                        "Render key equations as native Office Math (native-formula.md) or 300-DPI STIX serif PNGs."
                    ),
                }
            )

        # 6) Text overflow, tiny body font (aggregated per slide), and geometric collision checks
        tiny_body_pts: list[float] = []
        tiny_label_pts: list[float] = []
        text_shapes: list[tuple[ShapeBox, tuple[float, float, float, float]]] = []
        vlines = [
            s
            for s in shapes
            if s.kind == "shape"
            and not s.text
            and s.w <= 0.035
            and s.h >= 0.08
            and s.y >= 0.85
            and s.bottom <= slide_h - 0.55
        ]
        for s in shapes:
            if not s.paragraphs or s.kind == "table":
                continue
            avg_pt = sum(s.font_sizes) / len(s.font_sizes) if s.font_sizes else 11.5
            text_shapes.append((s, _estimate_ink_box(s)))
            # Differentiate substantive body paragraphs (>12 units, >=8.5pt) vs short micro-labels/ticks (<=12 units, >=7.0pt)
            if s.y < slide_h - 0.85 and s.font_sizes:
                min_s_pt = min(s.font_sizes)
                s_units = _count_effective_units(s.text)
                if s_units > 12 and min_s_pt < 8.5:
                    tiny_body_pts.append(min_s_pt)
                elif s_units <= 12 and min_s_pt < 7.0:
                    tiny_label_pts.append(min_s_pt)
            est_h = _estimate_text_height_in(s.paragraphs, max(0.5, s.w - 0.08), avg_pt)
            if est_h > s.h * 1.25 and (est_h - s.h) >= 0.28 and s.h >= 0.35:
                issues.append(
                    {
                        "severity": "warn",
                        "code": "text_overflow_risk",
                        "slide": slide_num,
                        "message": (
                            f"Slide {slide_num} text block at ({s.x:.1f},{s.y:.1f}) may overflow "
                            f"(estimated {est_h:.2f}\" > box {s.h:.2f}\"). Tighten copy or expand container."
                        ),
                    }
                )
        if tiny_body_pts:
            issues.append(
                {
                    "severity": "warn",
                    "code": "small_font",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} has {len(tiny_body_pts)} tiny body text block(s) "
                        f"(min {min(tiny_body_pts):.1f}pt < 8.5pt). Raise body copy to >=14px (10.5pt)."
                    ),
                }
            )
        elif tiny_label_pts:
            issues.append(
                {
                    "severity": "warn",
                    "code": "small_font",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} has {len(tiny_label_pts)} unreadable micro-label(s) "
                        f"(min {min(tiny_label_pts):.1f}pt < 7.0pt). Keep ticks/captions >=10px (7.5pt)."
                    ),
                }
            )

        # 6b) Text-vs-vertical/reference-line collision check (ignores evenly-spaced background chart gridlines drawn behind text)
        bg_grid_ids: set[int] = set()
        if len(vlines) >= 4:
            # Group vertical lines with nearly identical (y, h) -> background plot gridlines
            span_groups: dict[tuple[int, int], list[ShapeBox]] = {}
            for vl in vlines:
                key = (round(vl.y * 5), round(vl.h * 5))
                span_groups.setdefault(key, []).append(vl)
            for grp in span_groups.values():
                if len(grp) >= 4:
                    for vl in grp:
                        bg_grid_ids.add(id(vl))

        vline_hits: list[str] = []
        for s, (ix0, iy0, ix1, iy1) in text_shapes:
            if s.y >= slide_h - 0.65:
                continue
            for vl in vlines:
                # Ignore evenly-spaced background gridlines drawn behind the text
                if id(vl) in bg_grid_ids and vl.z_index < s.z_index:
                    continue
                vx = vl.cx
                y_ov = min(iy1, vl.bottom) - max(iy0, vl.y)
                if y_ov < 0.04:
                    continue
                hit_inside = (ix0 + 0.015) <= vx <= (ix1 - 0.015)
                hit_right_edge = s.algn == "r" and abs(vx - ix1) <= 0.025
                hit_left_edge = s.algn == "l" and abs(vx - ix0) <= 0.015
                if hit_inside or hit_right_edge or hit_left_edge:
                    snippet = s.text.replace("\n", " ").strip()[:20]
                    if snippet and snippet not in vline_hits:
                        vline_hits.append(snippet)
                    break
        if vline_hits:
            sample = ", ".join(repr(t) for t in vline_hits[:3])
            issues.append(
                {
                    "severity": "warn",
                    "code": "text_line_collision",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} text collides with a vertical/reference line ({sample}). "
                        "Offset label >=6px from ticks or place data labels clear of reference dashed lines."
                    ),
                }
            )

        # 6c) Text-vs-text tight ink overlap check
        text_overlaps: list[str] = []
        for i_a in range(len(text_shapes)):
            sa, (ax0, ay0, ax1, ay1) = text_shapes[i_a]
            if sa.y >= slide_h - 0.65:
                continue
            for i_b in range(i_a + 1, len(text_shapes)):
                sb, (bx0, by0, bx1, by1) = text_shapes[i_b]
                if sb.y >= slide_h - 0.65:
                    continue
                ox = min(ax1, bx1) - max(ax0, bx0)
                oy = min(ay1, by1) - max(ay0, by0)
                min_h = max(0.05, min(ay1 - ay0, by1 - by0))
                if ox >= 0.12 and oy >= max(0.07, min_h * 0.28):
                    ta = sa.text.replace("\n", " ").strip()[:16]
                    tb = sb.text.replace("\n", " ").strip()[:16]
                    pair = f"{ta!r} / {tb!r}"
                    if pair not in text_overlaps:
                        text_overlaps.append(pair)
        if text_overlaps:
            sample = "; ".join(text_overlaps[:2])
            issues.append(
                {
                    "severity": "warn",
                    "code": "text_text_overlap",
                    "slide": slide_num,
                    "message": (
                        f"Slide {slide_num} has overlapping text blocks ({sample}). "
                        "Increase vertical/horizontal spacing or shorten copy to prevent collision."
                    ),
                }
            )

        # 6d) Template master/layout logo collision check (prevents SVG foreground text overlapping corporate logos)
        if template_logos:
            logo_hits: list[str] = []
            for s, (ix0, iy0, ix1, iy1) in text_shapes:
                for lg in template_logos:
                    ox = min(ix1, lg.right) - max(ix0, lg.x)
                    oy = min(iy1, lg.bottom) - max(iy0, lg.y)
                    if ox >= 0.08 and oy >= 0.06:
                        snippet = s.text.replace("\n", " ").strip()[:20]
                        if snippet and snippet not in logo_hits:
                            logo_hits.append(snippet)
                        break
            if logo_hits:
                sample = ", ".join(repr(t) for t in logo_hits[:3])
                issues.append(
                    {
                        "severity": "warn",
                        "code": "template_logo_collision",
                        "slide": slide_num,
                        "message": (
                            f"Slide {slide_num} foreground text overlaps a corporate template logo ({sample}). "
                            "Keep all SVG elements strictly inside the safe_box reported by ppt_template_bridge.py inspect."
                        ),
                    }
                )

        # 7) Consecutive layout repetition check (matched structural geometry similarity)
        major_boxes, counts = _major_layout_boxes(shapes, slide_w, slide_h)
        if not is_cover_or_divider:
            if prev_content_sig is not None:
                prev_num, prev_boxes, prev_c = prev_content_sig
                sim = _structural_layout_similarity(major_boxes, prev_boxes)
                same_family = (
                    (counts["cards"] >= 2 and prev_c["cards"] >= 2)
                    or (counts["visuals"] == 0 and prev_c["visuals"] == 0 and counts["tables"] == 0 and prev_c["tables"] == 0)
                )
                if sim >= 0.74 and same_family:
                    issues.append(
                        {
                            "severity": "warn",
                            "code": "layout_repetition",
                            "slide": slide_num,
                            "message": (
                                f"Slides {prev_num} and {slide_num} share nearly identical layout structure (similarity={sim:.2f}). "
                                f"Switch Slide {slide_num} to a contrasting archetype (table, chart, split sidebar, bento, or timeline)."
                            ),
                        }
                    )
            prev_content_sig = (slide_num, major_boxes, counts)
        else:
            prev_content_sig = None

        # 8) Optional PNG pixel analysis
        png_stats: dict[str, Any] | None = None
        if image_paths and slide_num - 1 < len(image_paths):
            png_stats = _analyze_png(image_paths[slide_num - 1])
            if png_stats["is_dark"]:
                dark_slides += 1
            if not is_cover_or_divider and png_stats["bottom_third_empty"] > 0.94 and png_stats["ink_coverage"] < 0.14:
                issues.append(
                    {
                        "severity": "warn",
                        "code": "hollow_bottom",
                        "slide": slide_num,
                        "message": (
                            f"Slide {slide_num} has an overly sparse canvas (ink coverage {png_stats['ink_coverage']*100:.1f}%, "
                            f"bottom third {png_stats['bottom_third_empty']*100:.0f}% empty). Expand visual anchor or restructure."
                        ),
                    }
                )

        slide_reports.append(
            {
                "slide": slide_num,
                "part": part,
                "is_cover_or_divider": is_cover_or_divider,
                "effective_units": eff_units,
                "has_visual": has_visual,
                "min_font_pt": round(min_font, 1) if min_font else None,
                "max_font_pt": round(max_font, 1) if max_font else None,
                **({"pixel_stats": png_stats} if png_stats else {}),
            }
        )

    # Deck-level checks
    if content_slides >= 5 and len(numbered_list_slides) >= 4 and len(numbered_list_slides) / content_slides > 0.35:
        issues.append(
            {
                "severity": "warn",
                "code": "editorial_list_overuse",
                "slide": None,
                "message": (
                    f"{len(numbered_list_slides)}/{content_slides} content slides ({numbered_list_slides}) reuse 01/02/03 numbered lists (>35%). "
                    "Replace at least half with bespoke visual diagrams, data charts, pipelines, or borderless tables."
                ),
            }
        )

    if content_slides >= 4 and len(equal_card_slides) / content_slides > 0.30:
        issues.append(
            {
                "severity": "warn",
                "code": "equal_card_overuse",
                "slide": None,
                "message": (
                    f"{len(equal_card_slides)}/{content_slides} content slides ({equal_card_slides}) use equal-width multi-column cards (>30%). "
                    "Convert at least half into charts, borderless tables, editorial rows, or asymmetric splits."
                ),
            }
        )

    visual_ratio = (visual_slides / content_slides) if content_slides > 0 else 1.0
    if content_slides >= 4 and visual_ratio < 0.35:
        issues.append(
            {
                "severity": "warn",
                "code": "visual_variety_low",
                "slide": None,
                "message": (
                    f"Only {visual_slides}/{content_slides} ({visual_ratio*100:.0f}%) content slides contain charts, tables, or diagrams (<35%). "
                    "Convert numeric/comparative slides into SVG charts (vendor/ppt-master/templates/charts/) or clean borderless tables."
                ),
            }
        )

    if image_paths and total_slides >= 6 and dark_slides == 0:
        issues.append(
            {
                "severity": "info",
                "code": "monotone_light_pacing",
                "slide": None,
                "message": (
                    f"All {total_slides} slides use light backgrounds with zero dark contrast anchors. "
                    "Consider dark tone for Cover / Section Dividers or 1 key thesis slide for visual rhythm."
                ),
            }
        )

    montage_saved: str | None = None
    if montage_path and image_paths:
        montage_saved = str(build_montage(image_paths, montage_path, cols=cols))

    warn_count = sum(1 for i in issues if i["severity"] in ("error", "warn"))
    return {
        "pptx": str(pptx_path),
        "slide_count": total_slides,
        "content_slide_count": content_slides,
        "visual_slide_ratio": round(visual_ratio, 2),
        "equal_card_slides": equal_card_slides,
        "sandwich_slides": sandwich_slides,
        "montage_path": montage_saved,
        "status": "pass" if warn_count == 0 else "needs_revision",
        "warning_count": warn_count,
        "issues": issues,
        "slides": slide_reports,
    }


def _collect_images(images: list[str] | None, images_dir: str | None) -> list[Path]:
    paths: list[Path] = []
    if images:
        paths.extend(Path(p) for p in images if Path(p).is_file())
    if images_dir:
        d = Path(images_dir)
        if d.is_dir():
            pngs = sorted(
                d.glob("*.png"),
                key=lambda p: [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", p.name)],
            )
            paths.extend(pngs)
    return paths


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description="Audit PPTX aesthetic/density quality and build contact-sheet montage.")
    parser.add_argument("pptx", help="Path to the .pptx file to audit")
    parser.add_argument("--images", nargs="*", help="Ordered list of rendered slide PNG paths (from document_render savedPath)")
    parser.add_argument("--images-dir", help="Directory containing rendered slide PNGs")
    parser.add_argument("--montage", help="Output path for the contact-sheet montage PNG")
    parser.add_argument("--cols", type=int, default=4, help="Columns in contact-sheet montage (default: 4)")
    parser.add_argument("--json", action="store_true", help="Print full JSON report")
    args = parser.parse_args()

    pptx_path = Path(args.pptx)
    if not pptx_path.is_file():
        print(f"Error: file not found: {pptx_path}", file=sys.stderr)
        return 2

    img_paths = _collect_images(args.images, args.images_dir)
    montage_out = Path(args.montage) if args.montage else None
    report = audit_deck(pptx_path, image_paths=img_paths or None, montage_path=montage_out, cols=args.cols)

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    print(
        f"PPT Audit: {pptx_path.name} | {report['slide_count']} slides "
        f"| visual_ratio={report['visual_slide_ratio']*100:.0f}% "
        f"| status={report['status']} ({report['warning_count']} warnings)"
    )
    if report["montage_path"]:
        print(f"Montage saved: {report['montage_path']}")
    if not report["issues"]:
        print("No aesthetic, density, or AI-slop warnings detected.")
    else:
        for item in report["issues"]:
            loc = f"Slide {item['slide']}" if item["slide"] is not None else "Deck"
            print(f"- [{item['severity']}] {item['code']} ({loc}): {item['message']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
