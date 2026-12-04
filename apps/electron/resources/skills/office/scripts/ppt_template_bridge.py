"""
ppt_template_bridge — Template-Backed SVG-Native Hybrid engine for Selection's offline Python runtime.

Preserves a user's corporate/institutional `.pptx` template (SlideMasters, SlideLayouts, Theme colors/fonts,
logos, background artwork, and optional sample-slide chrome) while injecting 100% native editable DrawingML
slides compiled by `vendor/ppt-master/scripts/svg_to_pptx.py`.

Usage:
  # 1. Inspect template dimensions, theme palette/fonts, layouts, sample slides & safe content zones
  python -s ppt_template_bridge.py inspect <template.pptx> [--json] [--preview-pptx <out_preview.pptx>]

  # 2. Merge SVG-compiled native PPTX foreground slides onto template layouts / cloned sample slides
  python -s ppt_template_bridge.py merge --template <template.pptx> --svg-pptx <svg_compiled.pptx> \
      [--plan <plan.json>] -o <final.pptx>
"""

from __future__ import annotations

import argparse
import copy
import json
import posixpath
import re
import sys
import zipfile
from pathlib import Path
from typing import Any

from lxml import etree

EMU_PER_INCH = 914400.0
EMU_PER_PX = 9525.0  # 914400 / 96

NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
    "ct": "http://schemas.openxmlformats.org/package/2006/content-types",
    "p14": "http://schemas.microsoft.com/office/powerpoint/2010/main",
    "ep": "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties",
}

REL_TYPE_SLIDE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
REL_TYPE_LAYOUT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout"
REL_TYPE_MASTER = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster"
REL_TYPE_THEME = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"
REL_TYPE_NOTES = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide"
REL_TYPE_NOTES_MASTER = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster"

CT_SLIDE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"
CT_NOTES = "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"
CT_NOTES_MASTER = "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"
CT_THEME = "application/vnd.openxmlformats-officedocument.theme+xml"

CT_PRESENTATION_ORDER = (
    "sldMasterIdLst",
    "notesMasterIdLst",
    "handoutMasterIdLst",
    "sldIdLst",
    "sldSz",
    "notesSz",
    "smartTags",
    "embeddedFontLst",
    "custShowLst",
    "photoAlbum",
    "custDataLst",
    "kinsoku",
    "defaultTextStyle",
    "modifyVerifier",
    "extLst",
)

MIME_BY_EXT = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "bmp": "image/bmp",
    "tif": "image/tiff",
    "tiff": "image/tiff",
    "svg": "image/svg+xml",
    "webp": "image/webp",
    "emf": "image/x-emf",
    "wmf": "image/x-wmf",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xml": "application/xml",
    "rels": "application/vnd.openxmlformats-package.relationships+xml",
}

REL_ATTRS = (
    f"{{{NS['r']}}}embed",
    f"{{{NS['r']}}}link",
    f"{{{NS['r']}}}id",
)


def _rels_path_for(part: str) -> str:
    dirname, basename = posixpath.split(part)
    if dirname:
        return f"{dirname}/_rels/{basename}.rels"
    return f"_rels/{basename}.rels"


def _resolve_target(source_part: str, target: str) -> str:
    if target.startswith("/"):
        return target.lstrip("/")
    base_dir = posixpath.dirname(source_part)
    return posixpath.normpath(posixpath.join(base_dir, target))


def _relative_target(source_part: str, dest_part: str) -> str:
    base_dir = posixpath.dirname(source_part)
    return posixpath.relpath(dest_part, base_dir)


def _read_rels(zf: zipfile.ZipFile, part: str) -> dict[str, dict[str, str]]:
    rp = _rels_path_for(part)
    if rp not in zf.namelist():
        return {}
    root = etree.fromstring(zf.read(rp))
    out: dict[str, dict[str, str]] = {}
    for rel in root.findall("rel:Relationship", NS):
        rid = rel.get("Id", "")
        if not rid:
            continue
        out[rid] = {
            "id": rid,
            "type": rel.get("Type", ""),
            "target": rel.get("Target", ""),
            "target_mode": rel.get("TargetMode", ""),
        }
    return out


def _get_slide_size(zf: zipfile.ZipFile) -> tuple[int, int]:
    cx, cy = int(13.333333 * EMU_PER_INCH), int(7.5 * EMU_PER_INCH)
    if "ppt/presentation.xml" in zf.namelist():
        pres = etree.fromstring(zf.read("ppt/presentation.xml"))
        sld_sz = pres.find("p:sldSz", NS)
        if sld_sz is not None:
            cx = int(sld_sz.get("cx", str(cx)))
            cy = int(sld_sz.get("cy", str(cy)))
    return cx, cy


def _recommended_svg_canvas(cx: int, cy: int) -> tuple[int, int, str]:
    ratio = cx / max(1, cy)
    if abs(ratio - (4.0 / 3.0)) < 0.12:
        return 960, 720, "ppt43"
    return 1280, 720, "ppt169"


def _parse_xfrm_px(
    elem: etree._Element,
    cx: int,
    cy: int,
    svg_w: int,
    svg_h: int,
) -> tuple[float, float, float, float] | None:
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
        x = int(off.get("x", "0")) / cx * svg_w
        y = int(off.get("y", "0")) / cy * svg_h
        w = int(ext.get("cx", "0")) / cx * svg_w
        h = int(ext.get("cy", "0")) / cy * svg_h
        return (round(x, 1), round(y, 1), round(w, 1), round(h, 1))
    except ValueError:
        return None


def _shape_text(elem: etree._Element) -> str:
    return " ".join(
        "".join(t.text or "" for t in p.findall(".//a:t", NS)).strip()
        for p in elem.findall(".//a:p", NS)
    ).strip()


def _extract_theme_info(zf: zipfile.ZipFile) -> dict[str, Any]:
    names = set(zf.namelist())
    theme_part: str | None = None
    if "ppt/slideMasters/slideMaster1.xml" in names:
        mrels = _read_rels(zf, "ppt/slideMasters/slideMaster1.xml")
        for r in mrels.values():
            if r["type"] == REL_TYPE_THEME:
                cand = _resolve_target("ppt/slideMasters/slideMaster1.xml", r["target"])
                if cand in names:
                    theme_part = cand
                    break
    if theme_part is None:
        themes = sorted(n for n in names if re.match(r"^ppt/theme/theme\d+\.xml$", n))
        theme_part = themes[0] if themes else None

    info: dict[str, Any] = {
        "theme_part": theme_part,
        "colors": {},
        "fonts": {"major_latin": "", "major_ea": "", "minor_latin": "", "minor_ea": ""},
    }
    if not theme_part:
        return info

    root = etree.fromstring(zf.read(theme_part))
    clr_scheme = root.find(".//a:clrScheme", NS)
    if clr_scheme is not None:
        for slot in ("dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6"):
            el = clr_scheme.find(f"a:{slot}", NS)
            if el is None:
                continue
            srgb = el.find("a:srgbClr", NS)
            sysc = el.find("a:sysClr", NS)
            val = (
                srgb.get("val")
                if srgb is not None
                else (sysc.get("lastClr") if sysc is not None else None)
            )
            if val:
                info["colors"][slot] = f"#{val.upper()}"

    font_scheme = root.find(".//a:fontScheme", NS)
    if font_scheme is not None:
        for role, tag in (("major", "majorFont"), ("minor", "minorFont")):
            node = font_scheme.find(f"a:{tag}", NS)
            if node is None:
                continue
            latin = node.find("a:latin", NS)
            ea = node.find("a:ea", NS)
            hans = node.find("a:font[@script='Hans']", NS)
            if latin is not None and latin.get("typeface"):
                info["fonts"][f"{role}_latin"] = latin.get("typeface", "")
            ea_face = ""
            if ea is not None and ea.get("typeface"):
                ea_face = ea.get("typeface", "")
            elif hans is not None and hans.get("typeface"):
                ea_face = hans.get("typeface", "")
            info["fonts"][f"{role}_ea"] = ea_face
    return info


def _collect_part_shapes(
    xml_bytes: bytes,
    cx: int,
    cy: int,
    svg_w: int,
    svg_h: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    """Return (placeholders, fixed_non_placeholder_elements, has_bg)."""
    root = etree.fromstring(xml_bytes)
    has_bg = root.find("p:cSld/p:bg", NS) is not None
    sp_tree = root.find("p:cSld/p:spTree", NS)
    placeholders: list[dict[str, Any]] = []
    fixed: list[dict[str, Any]] = []
    if sp_tree is None:
        return placeholders, fixed, has_bg

    for child in sp_tree:
        tag = etree.QName(child).localname
        if tag not in ("sp", "pic", "graphicFrame", "grpSp", "cxnSp"):
            continue
        box = _parse_xfrm_px(child, cx, cy, svg_w, svg_h)
        if box is None:
            continue
        x, y, w, h = box
        if w < 1 or h < 1:
            continue
        cnv = child.find(".//p:cNvPr", NS)
        name = cnv.get("name", "") if cnv is not None else ""
        ph = child.find(".//p:nvPr/p:ph", NS)
        text = _shape_text(child)
        if ph is not None:
            placeholders.append(
                {
                    "type": ph.get("type", "body"),
                    "idx": ph.get("idx", ""),
                    "name": name,
                    "x": x,
                    "y": y,
                    "w": w,
                    "h": h,
                }
            )
        else:
            # Skip full-bleed background rectangles/images when computing foreground obstacles
            is_full_bg = w >= svg_w * 0.85 and h >= svg_h * 0.85 and not text
            if is_full_bg:
                has_bg = True
                continue
            fixed.append(
                {
                    "kind": tag,
                    "name": name,
                    "x": x,
                    "y": y,
                    "w": w,
                    "h": h,
                    "text": text[:60],
                }
            )
    return placeholders, fixed, has_bg


def _compute_safe_zone(
    obstacles: list[dict[str, Any]],
    svg_w: int,
    svg_h: int,
) -> tuple[dict[str, float], list[dict[str, Any]]]:
    """Compute safe content box avoiding master/layout header bars, footers, sidebars, and logos."""
    left = 56.0
    right = svg_w - 56.0
    top = 48.0
    bottom = svg_h - 48.0
    corner_obstacles: list[dict[str, Any]] = []

    for ob in obstacles:
        x, y, w, h = ob["x"], ob["y"], ob["w"], ob["h"]
        x2, y2 = x + w, y + h
        # Top band decoration/header bar/logo (upper 22% of slide)
        if y2 <= svg_h * 0.22 and h <= svg_h * 0.18:
            if w >= svg_w * 0.45:
                top = max(top, y2 + 16.0)
            else:
                corner_obstacles.append(ob)
                if y2 <= svg_h * 0.16:
                    top = max(top, min(svg_h * 0.18, y2 + 12.0))
        # Bottom footer/logo/page-number band (lower 16% of slide)
        elif y >= svg_h * 0.84:
            bottom = min(bottom, y - 14.0)
            if w < svg_w * 0.45:
                corner_obstacles.append(ob)
        # Left edge sidebar/accent bar
        elif x2 <= svg_w * 0.12 and h >= svg_h * 0.35:
            left = max(left, x2 + 18.0)
        # Right edge sidebar/accent bar
        elif x >= svg_w * 0.88 and h >= svg_h * 0.35:
            right = min(right, x - 18.0)
        # Small corner logo or badge anywhere near corners
        elif w <= svg_w * 0.25 and h <= svg_h * 0.18 and (
            x <= svg_w * 0.18 or x2 >= svg_w * 0.82
        ) and (y <= svg_h * 0.22 or y2 >= svg_h * 0.78):
            corner_obstacles.append(ob)

    # Guard against pathological collapse
    if right - left < svg_w * 0.45:
        left, right = 56.0, svg_w - 56.0
    if bottom - top < svg_h * 0.45:
        top, bottom = 56.0, svg_h - 56.0

    safe = {
        "x": round(left, 1),
        "y": round(top, 1),
        "w": round(right - left, 1),
        "h": round(bottom - top, 1),
    }
    return safe, corner_obstacles


def _resolve_ordered_slides(zf: zipfile.ZipFile) -> list[str]:
    names = set(zf.namelist())
    if "ppt/presentation.xml" not in names:
        return sorted(
            [n for n in names if re.match(r"^ppt/slides/slide\d+\.xml$", n)],
            key=lambda s: int(re.search(r"slide(\d+)\.xml$", s).group(1)),
        )
    pres = etree.fromstring(zf.read("ppt/presentation.xml"))
    prels = _read_rels(zf, "ppt/presentation.xml")
    ordered: list[str] = []
    sld_id_lst = pres.find("p:sldIdLst", NS)
    if sld_id_lst is not None:
        for sld_id in sld_id_lst.findall("p:sldId", NS):
            rid = sld_id.get(f"{{{NS['r']}}}id", "")
            rel = prels.get(rid)
            if rel:
                target = _resolve_target("ppt/presentation.xml", rel["target"])
                if target in names:
                    ordered.append(target)
    return ordered


def _guess_slide_role(slide_idx: int, total: int, layout_type: str, layout_name: str, text: str) -> str:
    low = f"{layout_type} {layout_name}".lower()
    tlow = text.lower()
    if slide_idx == 1 or (
        "title" in low and "only" not in low and "obj" not in low and "content" not in low
    ):
        if any(k in low for k in ("title", "cover", "封面", "首页")) or slide_idx == 1:
            return "cover"
    if any(k in low for k in ("sechead", "section", "divider", "过渡", "章节", "目录")) or (
        len(text) <= 45
        and any(k in tlow for k in ("part ", "part0", "chapter ", "章节", "过渡", "目录", "agenda", "section "))
    ):
        return "divider"
    if slide_idx == total and any(k in tlow for k in ("thank", "thanks", "q&a", "谢谢", "感谢", "致谢")):
        return "ending"
    return "content"


def inspect_template(template_path: Path, preview_pptx: Path | None = None) -> dict[str, Any]:
    with zipfile.ZipFile(template_path, "r") as zf:
        names = set(zf.namelist())
        cx, cy = _get_slide_size(zf)
        svg_w, svg_h, svg_format = _recommended_svg_canvas(cx, cy)
        theme = _extract_theme_info(zf)

        # Parse slideMasters
        master_parts = sorted(
            [n for n in names if re.match(r"^ppt/slideMasters/slideMaster\d+\.xml$", n)],
            key=lambda s: int(re.search(r"slideMaster(\d+)\.xml$", s).group(1)),
        )
        master_fixed: dict[str, list[dict[str, Any]]] = {}
        master_has_bg: dict[str, bool] = {}
        for mp in master_parts:
            _, m_fixed, m_bg = _collect_part_shapes(zf.read(mp), cx, cy, svg_w, svg_h)
            master_fixed[mp] = m_fixed
            master_has_bg[mp] = m_bg

        # Parse slideLayouts
        layout_parts = sorted(
            [n for n in names if re.match(r"^ppt/slideLayouts/slideLayout\d+\.xml$", n)],
            key=lambda s: int(re.search(r"slideLayout(\d+)\.xml$", s).group(1)),
        )
        layouts: list[dict[str, Any]] = []
        layout_by_part: dict[str, dict[str, Any]] = {}
        layout_fixed_by_part: dict[str, list[dict[str, Any]]] = {}
        for lp in layout_parts:
            num = int(re.search(r"slideLayout(\d+)\.xml$", lp).group(1))
            lbytes = zf.read(lp)
            lroot = etree.fromstring(lbytes)
            csld = lroot.find("p:cSld", NS)
            lname = csld.get("name", f"Layout {num}") if csld is not None else f"Layout {num}"
            ltype = lroot.get("type", "")
            show_master_sp = lroot.get("showMasterSp", "1") != "0"

            lrels = _read_rels(zf, lp)
            owner_master = ""
            for r in lrels.values():
                if r["type"] == REL_TYPE_MASTER:
                    owner_master = _resolve_target(lp, r["target"])
                    break

            phs, l_fixed, l_bg = _collect_part_shapes(lbytes, cx, cy, svg_w, svg_h)
            layout_fixed_by_part[lp] = l_fixed
            inherited_fixed = (master_fixed.get(owner_master, []) if show_master_sp else []) + l_fixed
            # Exclude subtle footer/date/slideNum placeholders from "content placeholder" count
            content_phs = [p for p in phs if p["type"] not in ("ftr", "dt", "sldNum")]
            safe_box, corner_obs = _compute_safe_zone(inherited_fixed, svg_w, svg_h)
            entry = {
                "source_id": f"layout:{num}",
                "layout_num": num,
                "part": lp,
                "name": lname,
                "type": ltype,
                "master": owner_master,
                "has_background": l_bg or master_has_bg.get(owner_master, False),
                "is_blank_clean": len(content_phs) == 0,
                "placeholder_count": len(content_phs),
                "placeholders": phs,
                "fixed_obstacles_count": len(inherited_fixed),
                "safe_box": safe_box,
                "corner_obstacles": corner_obs[:6],
            }
            layouts.append(entry)
            layout_by_part[lp] = entry

        # Parse existing sample slides
        slide_parts = _resolve_ordered_slides(zf)
        sample_slides: list[dict[str, Any]] = []
        for idx, sp in enumerate(slide_parts, start=1):
            sbytes = zf.read(sp)
            sroot = etree.fromstring(sbytes)
            show_master_sp = sroot.get("showMasterSp", "1") != "0"
            srels = _read_rels(zf, sp)
            lpart = ""
            for r in srels.values():
                if r["type"] == REL_TYPE_LAYOUT:
                    lpart = _resolve_target(sp, r["target"])
                    break
            linfo = layout_by_part.get(lpart, {})
            phs, s_fixed, s_bg = _collect_part_shapes(sbytes, cx, cy, svg_w, svg_h)
            sample_texts = [el["text"] for el in s_fixed if el["text"]] + [
                _shape_text(el)
                for el in sroot.findall("p:cSld/p:spTree/p:sp", NS)
                if el.find(".//p:nvPr/p:ph", NS) is not None and _shape_text(el)
            ]
            preview_text = " | ".join(t for t in sample_texts if t)[:120]
            # Fixed non-text artwork on this sample slide (logos, headers, frames)
            decor_fixed = [el for el in s_fixed if not el["text"]]
            owner_master = linfo.get("master", "")
            combined_obs = (
                (master_fixed.get(owner_master, []) if show_master_sp else [])
                + layout_fixed_by_part.get(lpart, [])
                + decor_fixed
            )
            safe_box, corner_obs = _compute_safe_zone(combined_obs, svg_w, svg_h)
            role = _guess_slide_role(
                idx,
                len(slide_parts),
                linfo.get("type", ""),
                linfo.get("name", ""),
                preview_text,
            )
            sample_slides.append(
                {
                    "source_id": f"slide:{idx}",
                    "slide_num": idx,
                    "part": sp,
                    "layout_source": linfo.get("source_id", ""),
                    "layout_name": linfo.get("name", ""),
                    "role_guess": role,
                    "has_slide_bg": s_bg,
                    "decor_shapes_count": len(decor_fixed),
                    "sample_text_preview": preview_text,
                    "safe_box": safe_box,
                    "corner_obstacles": corner_obs[:6],
                }
            )

        # Recommend default content & cover sources
        blank_layout = _pick_blank_layout(layouts)
        cover_layout = _pick_cover_layout(layouts)
        recommendations = {
            "cover_source": (
                sample_slides[0]["source_id"]
                if sample_slides
                and sample_slides[0]["role_guess"] == "cover"
                and (sample_slides[0]["decor_shapes_count"] > 0 or sample_slides[0]["has_slide_bg"])
                else (cover_layout["source_id"] if cover_layout else (layouts[0]["source_id"] if layouts else ""))
            ),
            "content_source": (
                blank_layout["source_id"]
                if blank_layout
                else (layouts[0]["source_id"] if layouts else "")
            ),
            "note": (
                "Prefer `layout:N` (especially blank/clean layouts) for new content slides to keep native SlideMaster logos/theme; "
                "use `slide:K` when the template places key header bars, watermarks, or cover artwork directly on sample slide K."
            ),
        }

    result = {
        "template": str(template_path),
        "slide_size": {
            "cx_emu": cx,
            "cy_emu": cy,
            "width_in": round(cx / EMU_PER_INCH, 3),
            "height_in": round(cy / EMU_PER_INCH, 3),
            "svg_viewbox": f"0 0 {svg_w} {svg_h}",
            "svg_width": svg_w,
            "svg_height": svg_h,
            "svg_to_pptx_format": svg_format,
        },
        "theme": theme,
        "layout_count": len(layouts),
        "sample_slide_count": len(sample_slides),
        "recommendations": recommendations,
        "layouts": layouts,
        "sample_slides": sample_slides,
    }

    if preview_pptx is not None and layouts:
        _build_layout_preview_pptx(template_path, layouts, preview_pptx)
        result["preview_pptx"] = str(preview_pptx)

    return result


def _pick_blank_layout(layouts: list[dict[str, Any]]) -> dict[str, Any] | None:
    for l in layouts:
        if l["type"].lower() == "blank" or any(k in l["name"].lower() for k in ("blank", "空白")):
            return l
    clean = [l for l in layouts if l["is_blank_clean"]]
    if clean:
        return clean[0]
    if layouts:
        return min(layouts, key=lambda l: l["placeholder_count"])
    return None


def _pick_cover_layout(layouts: list[dict[str, Any]]) -> dict[str, Any] | None:
    for l in layouts:
        if l["type"].lower() == "title" or any(k in l["name"].lower() for k in ("title slide", "封面", "标题幻灯片")):
            return l
    return layouts[0] if layouts else None


def _make_blank_slide_xml(show_master_sp: bool = True) -> etree._Element:
    attrib = {} if show_master_sp else {"showMasterSp": "0"}
    sld = etree.Element(
        f"{{{NS['p']}}}sld",
        attrib=attrib,
        nsmap={"a": NS["a"], "r": NS["r"], "p": NS["p"]},
    )
    csld = etree.SubElement(sld, f"{{{NS['p']}}}cSld")
    sp_tree = etree.SubElement(csld, f"{{{NS['p']}}}spTree")
    nv_grp = etree.SubElement(sp_tree, f"{{{NS['p']}}}nvGrpSpPr")
    etree.SubElement(nv_grp, f"{{{NS['p']}}}cNvPr", id="1", name="")
    etree.SubElement(nv_grp, f"{{{NS['p']}}}cNvGrpSpPr")
    etree.SubElement(nv_grp, f"{{{NS['p']}}}nvPr")
    grp_sp_pr = etree.SubElement(sp_tree, f"{{{NS['p']}}}grpSpPr")
    xfrm = etree.SubElement(grp_sp_pr, f"{{{NS['a']}}}xfrm")
    etree.SubElement(xfrm, f"{{{NS['a']}}}off", x="0", y="0")
    etree.SubElement(xfrm, f"{{{NS['a']}}}ext", cx="0", cy="0")
    etree.SubElement(xfrm, f"{{{NS['a']}}}chOff", x="0", y="0")
    etree.SubElement(xfrm, f"{{{NS['a']}}}chExt", cx="0", cy="0")
    return sld


def _make_label_textbox(text: str) -> etree._Element:
    sp = etree.Element(f"{{{NS['p']}}}sp")
    nv = etree.SubElement(sp, f"{{{NS['p']}}}nvSpPr")
    etree.SubElement(nv, f"{{{NS['p']}}}cNvPr", id="99", name="LayoutPreviewBadge")
    etree.SubElement(nv, f"{{{NS['p']}}}cNvSpPr", txBox="1")
    etree.SubElement(nv, f"{{{NS['p']}}}nvPr")
    sp_pr = etree.SubElement(sp, f"{{{NS['p']}}}spPr")
    xfrm = etree.SubElement(sp_pr, f"{{{NS['a']}}}xfrm")
    etree.SubElement(xfrm, f"{{{NS['a']}}}off", x="180000", y="120000")
    etree.SubElement(xfrm, f"{{{NS['a']}}}ext", cx="5200000", cy="340000")
    prst = etree.SubElement(sp_pr, f"{{{NS['a']}}}prstGeom", prst="roundRect")
    etree.SubElement(prst, f"{{{NS['a']}}}avLst")
    fill = etree.SubElement(sp_pr, f"{{{NS['a']}}}solidFill")
    srgb = etree.SubElement(fill, f"{{{NS['a']}}}srgbClr", val="0F172A")
    etree.SubElement(srgb, f"{{{NS['a']}}}alpha", val="82000")
    tx = etree.SubElement(sp, f"{{{NS['p']}}}txBody")
    etree.SubElement(tx, f"{{{NS['a']}}}bodyPr", lIns="90000", tIns="40000", rIns="90000", bIns="40000", anchor="ctr")
    etree.SubElement(tx, f"{{{NS['a']}}}lstStyle")
    p = etree.SubElement(tx, f"{{{NS['a']}}}p")
    r = etree.SubElement(p, f"{{{NS['a']}}}r")
    rpr = etree.SubElement(r, f"{{{NS['a']}}}rPr", lang="zh-CN", sz="1200", b="1")
    sf = etree.SubElement(rpr, f"{{{NS['a']}}}solidFill")
    etree.SubElement(sf, f"{{{NS['a']}}}srgbClr", val="FFFFFF")
    t = etree.SubElement(r, f"{{{NS['a']}}}t")
    t.text = text
    return sp


def _build_layout_preview_pptx(template_path: Path, layouts: list[dict[str, Any]], out_path: Path) -> None:
    """Create a lightweight PPTX showing one labeled slide per SlideLayout (max 16) for visual inspection."""
    chosen = layouts[:16]
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(template_path, "r") as tpl_zf:
        files: dict[str, bytes] = {name: tpl_zf.read(name) for name in tpl_zf.namelist()}

    _strip_existing_slides(files)
    ct_root = etree.fromstring(files["[Content_Types].xml"])
    pres_root = etree.fromstring(files["ppt/presentation.xml"])
    prels_root = etree.fromstring(files["ppt/_rels/presentation.xml.rels"])
    next_rid = _next_rel_num(prels_root)
    sld_id_lst = _reset_sld_id_lst(pres_root)

    for idx, lay in enumerate(chosen, start=1):
        slide_part = f"ppt/slides/slide{idx}.xml"
        sld = _make_blank_slide_xml(show_master_sp=True)
        sp_tree = sld.find("p:cSld/p:spTree", NS)
        assert sp_tree is not None
        badge = f"{lay['source_id']} · {lay['name']}"
        if lay["type"]:
            badge += f" ({lay['type']})"
        sp_tree.append(_make_label_textbox(badge))
        _renumber_cnvpr_ids(sld)
        files[slide_part] = etree.tostring(sld, xml_declaration=True, encoding="UTF-8", standalone=True)

        rels_root = etree.Element(f"{{{NS['rel']}}}Relationships", nsmap={None: NS["rel"]})
        etree.SubElement(
            rels_root,
            f"{{{NS['rel']}}}Relationship",
            Id="rId1",
            Type=REL_TYPE_LAYOUT,
            Target=_relative_target(slide_part, lay["part"]),
        )
        files[_rels_path_for(slide_part)] = etree.tostring(
            rels_root, xml_declaration=True, encoding="UTF-8", standalone=True
        )

        rid = f"rId{next_rid}"
        next_rid += 1
        etree.SubElement(
            prels_root,
            f"{{{NS['rel']}}}Relationship",
            Id=rid,
            Type=REL_TYPE_SLIDE,
            Target=f"slides/slide{idx}.xml",
        )
        etree.SubElement(
            sld_id_lst,
            f"{{{NS['p']}}}sldId",
            id=str(255 + idx),
            **{f"{{{NS['r']}}}id": rid},
        )
        _ensure_override(ct_root, f"/{slide_part}", CT_SLIDE)

    _update_app_slide_count(files, len(chosen))
    files["[Content_Types].xml"] = etree.tostring(ct_root, xml_declaration=True, encoding="UTF-8", standalone=True)
    files["ppt/presentation.xml"] = etree.tostring(pres_root, xml_declaration=True, encoding="UTF-8", standalone=True)
    files["ppt/_rels/presentation.xml.rels"] = etree.tostring(
        prels_root, xml_declaration=True, encoding="UTF-8", standalone=True
    )
    _write_zip(out_path, files)


def _next_rel_num(rels_root: etree._Element) -> int:
    mx = 0
    for rel in rels_root.findall("rel:Relationship", NS):
        m = re.match(r"^rId(\d+)$", rel.get("Id", ""))
        if m:
            mx = max(mx, int(m.group(1)))
    return mx + 1


def _insert_in_presentation_order(pres_root: etree._Element, elem: etree._Element) -> None:
    """Insert a direct child into <p:presentation> following ECMA-376 CT_Presentation XSD order."""
    rank_map = {name: idx for idx, name in enumerate(CT_PRESENTATION_ORDER)}
    target_rank = rank_map.get(etree.QName(elem).localname, len(CT_PRESENTATION_ORDER))
    for idx, child in enumerate(pres_root):
        child_rank = rank_map.get(etree.QName(child).localname, len(CT_PRESENTATION_ORDER))
        if child_rank > target_rank:
            pres_root.insert(idx, elem)
            return
    pres_root.append(elem)


def _reset_sld_id_lst(pres_root: etree._Element) -> etree._Element:
    # Remove stale section lists / custom shows that reference deleted slide IDs (avoids PowerPoint repair)
    for bad_tag in ("p:custShowLst",):
        for node in pres_root.findall(bad_tag, NS):
            pres_root.remove(node)
    ext_lst = pres_root.find("p:extLst", NS)
    if ext_lst is not None:
        for ext in list(ext_lst):
            if ext.find(".//p14:sectionLst", NS) is not None or ext.find(".//{*}sectionLst") is not None:
                ext_lst.remove(ext)

    sld_id_lst = pres_root.find("p:sldIdLst", NS)
    if sld_id_lst is not None:
        for child in list(sld_id_lst):
            sld_id_lst.remove(child)
    else:
        sld_id_lst = etree.Element(f"{{{NS['p']}}}sldIdLst")
        _insert_in_presentation_order(pres_root, sld_id_lst)
    return sld_id_lst


def _strip_existing_slides(files: dict[str, bytes]) -> None:
    """Remove original slide, notesSlide & comment parts + their presentation rels and Content_Types overrides."""
    to_remove = [
        k
        for k in files
        if re.match(r"^ppt/slides/slide\d+\.xml$", k)
        or re.match(r"^ppt/slides/_rels/slide\d+\.xml\.rels$", k)
        or re.match(r"^ppt/notesSlides/notesSlide\d+\.xml$", k)
        or re.match(r"^ppt/notesSlides/_rels/notesSlide\d+\.xml\.rels$", k)
        or re.match(r"^ppt/comments/comment\d+\.xml$", k)
    ]
    for k in to_remove:
        files.pop(k, None)

    if "[Content_Types].xml" in files:
        ct = etree.fromstring(files["[Content_Types].xml"])
        for ov in list(ct.findall("ct:Override", NS)):
            pn = ov.get("PartName", "")
            if re.match(r"^/ppt/(slides/slide|notesSlides/notesSlide|comments/comment)\d+\.xml$", pn):
                ct.remove(ov)
        files["[Content_Types].xml"] = etree.tostring(ct, xml_declaration=True, encoding="UTF-8", standalone=True)

    if "ppt/_rels/presentation.xml.rels" in files:
        prels = etree.fromstring(files["ppt/_rels/presentation.xml.rels"])
        for rel in list(prels.findall("rel:Relationship", NS)):
            if rel.get("Type") == REL_TYPE_SLIDE:
                prels.remove(rel)
        files["ppt/_rels/presentation.xml.rels"] = etree.tostring(
            prels, xml_declaration=True, encoding="UTF-8", standalone=True
        )


def _ensure_override(ct_root: etree._Element, part_name: str, content_type: str) -> None:
    for ov in ct_root.findall("ct:Override", NS):
        if ov.get("PartName") == part_name:
            ov.set("ContentType", content_type)
            return
    etree.SubElement(
        ct_root,
        f"{{{NS['ct']}}}Override",
        PartName=part_name,
        ContentType=content_type,
    )


def _ensure_default_mime(ct_root: etree._Element, ext: str) -> None:
    ext = ext.lstrip(".").lower()
    if not ext:
        return
    mime = MIME_BY_EXT.get(ext)
    if not mime:
        return
    for df in ct_root.findall("ct:Default", NS):
        if (df.get("Extension") or "").lower() == ext:
            return
    etree.SubElement(
        ct_root,
        f"{{{NS['ct']}}}Default",
        Extension=ext,
        ContentType=mime,
    )


def _update_app_slide_count(
    files: dict[str, bytes],
    slide_count: int,
    notes_count: int | None = None,
) -> None:
    if "docProps/app.xml" not in files:
        return
    try:
        app = etree.fromstring(files["docProps/app.xml"])
        slides_el = app.find("ep:Slides", NS)
        if slides_el is not None:
            slides_el.text = str(slide_count)
        if notes_count is not None:
            notes_el = app.find("ep:Notes", NS)
            if notes_el is not None:
                notes_el.text = str(notes_count)
        # Drop stale TitlesOfParts / HeadingPairs so PowerPoint does not show old sample slide titles
        for tag in ("ep:HeadingPairs", "ep:TitlesOfParts"):
            node = app.find(tag, NS)
            if node is not None:
                app.remove(node)
        files["docProps/app.xml"] = etree.tostring(app, xml_declaration=True, encoding="UTF-8", standalone=True)
    except Exception:
        pass


def _renumber_elements_and_remap_connectors(
    elements: list[etree._Element],
    start_id: int = 1,
) -> int:
    """Renumber p:cNvPr[@id] sequentially across elements and remap a:stCxn/a:endCxn within this group.

    Connector endpoints whose original target shape is no longer present in `elements`
    (for example a stripped sample shape or removed full-bleed backdrop) are detached
    so they never dangle or accidentally attach to unrelated shapes after merging.
    """
    next_id = start_id
    id_map: dict[str, str] = {}
    for elem in elements:
        for cnv in elem.iter(f"{{{NS['p']}}}cNvPr"):
            old_id = cnv.get("id")
            new_id = str(next_id)
            next_id += 1
            cnv.set("id", new_id)
            if old_id and old_id not in id_map:
                id_map[old_id] = new_id

    for elem in elements:
        for cxn_tag in (f"{{{NS['a']}}}stCxn", f"{{{NS['a']}}}endCxn"):
            for cxn in list(elem.iter(cxn_tag)):
                old_target = cxn.get("id")
                if old_target and old_target in id_map:
                    cxn.set("id", id_map[old_target])
                else:
                    parent = cxn.getparent()
                    if parent is not None:
                        parent.remove(cxn)
    return next_id


def _renumber_cnvpr_ids(sld_root: etree._Element) -> None:
    sp_tree = sld_root.find("p:cSld/p:spTree", NS)
    if sp_tree is None:
        return
    nv_cnv = sp_tree.find("p:nvGrpSpPr/p:cNvPr", NS)
    if nv_cnv is not None:
        nv_cnv.set("id", "1")
        start_id = 2
    else:
        start_id = 1
    children = [
        child
        for child in sp_tree
        if etree.QName(child).localname not in ("nvGrpSpPr", "grpSpPr")
    ]
    _renumber_elements_and_remap_connectors(children, start_id=start_id)


def _scale_subtree(elem: etree._Element, sx: float, sy: float) -> None:
    """Proportionally scale DrawingML/PresentationML transforms, fonts, spacing, tables, and strokes."""
    if abs(sx - 1.0) < 1e-4 and abs(sy - 1.0) < 1e-4:
        return
    s_avg = (sx + sy) / 2.0
    for xfrm_tag in (f"{{{NS['a']}}}xfrm", f"{{{NS['p']}}}xfrm"):
        for xfrm in elem.iter(xfrm_tag):
            for tag in ("off", "chOff"):
                node = xfrm.find(f"a:{tag}", NS)
                if node is not None:
                    if node.get("x") is not None:
                        node.set("x", str(round(int(node.get("x", "0")) * sx)))
                    if node.get("y") is not None:
                        node.set("y", str(round(int(node.get("y", "0")) * sy)))
            for tag in ("ext", "chExt"):
                node = xfrm.find(f"a:{tag}", NS)
                if node is not None:
                    if node.get("cx") is not None:
                        node.set("cx", str(max(1, round(int(node.get("cx", "0")) * sx))))
                    if node.get("cy") is not None:
                        node.set("cy", str(max(1, round(int(node.get("cy", "0")) * sy))))
    for rpr in elem.iter(f"{{{NS['a']}}}rPr"):
        if rpr.get("sz") is not None:
            rpr.set("sz", str(max(100, round(int(rpr.get("sz", "1200")) * s_avg))))
        if rpr.get("spc") is not None:
            rpr.set("spc", str(round(int(rpr.get("spc", "0")) * sx)))
    for spc_pts in elem.iter(f"{{{NS['a']}}}spcPts"):
        if spc_pts.get("val") is not None:
            spc_pts.set("val", str(max(100, round(int(spc_pts.get("val", "1200")) * sy))))
    for col in elem.iter(f"{{{NS['a']}}}gridCol"):
        if col.get("w") is not None:
            col.set("w", str(max(1, round(int(col.get("w", "0")) * sx))))
    for tr in elem.iter(f"{{{NS['a']}}}tr"):
        if tr.get("h") is not None:
            tr.set("h", str(max(1, round(int(tr.get("h", "0")) * sy))))
    for ln in elem.iter(f"{{{NS['a']}}}ln"):
        if ln.get("w") is not None:
            ln.set("w", str(max(1, round(int(ln.get("w", "12700")) * s_avg))))
    for bp in elem.iter(f"{{{NS['a']}}}bodyPr"):
        for attr, sc in (("lIns", sx), ("rIns", sx), ("tIns", sy), ("bIns", sy)):
            if bp.get(attr) is not None:
                bp.set(attr, str(round(int(bp.get(attr, "0")) * sc)))


def _is_full_bleed_backdrop(elem: etree._Element, cx: int, cy: int) -> bool:
    tag = etree.QName(elem).localname
    if tag != "sp":
        return False
    if _shape_text(elem):
        return False
    xfrm = elem.find("p:spPr/a:xfrm", NS)
    if xfrm is None:
        return False
    off = xfrm.find("a:off", NS)
    ext = xfrm.find("a:ext", NS)
    if off is None or ext is None:
        return False
    x, y = int(off.get("x", "0")), int(off.get("y", "0"))
    w, h = int(ext.get("cx", "0")), int(ext.get("cy", "0"))
    return x <= cx * 0.03 and y <= cy * 0.03 and w >= cx * 0.94 and h >= cy * 0.94


def _strip_sample_content_shapes(
    sld_root: etree._Element,
    cx: int,
    cy: int,
    strip_sample_text: bool = True,
    strip_footer_text: bool = False,
    keep_sample_pics: str = "chrome",
) -> None:
    """Clean sample text/placeholders/tables from a cloned template sample slide while keeping logos/chrome."""
    sp_tree = sld_root.find("p:cSld/p:spTree", NS)
    if sp_tree is None:
        return
    for child in list(sp_tree):
        tag = etree.QName(child).localname
        if tag in ("nvGrpSpPr", "grpSpPr"):
            continue
        ph = child.find(".//p:nvPr/p:ph", NS)
        if ph is not None:
            ph_type = ph.get("type", "body")
            # Keep footer/slideNum placeholders unless explicitly stripping footers
            if ph_type in ("ftr", "sldNum", "dt") and not strip_footer_text:
                continue
            sp_tree.remove(child)
            continue

        if tag == "graphicFrame":
            # Sample tables/charts/SmartArt are almost always dummy content
            sp_tree.remove(child)
            continue

        xfrm = child.find("p:spPr/a:xfrm", NS)
        if xfrm is None:
            xfrm = child.find("p:grpSpPr/a:xfrm", NS)
        y_ratio = 0.5
        area_ratio = 0.0
        if xfrm is not None:
            off, ext = xfrm.find("a:off", NS), xfrm.find("a:ext", NS)
            if off is not None and ext is not None:
                y_val = int(off.get("y", "0"))
                w_val = int(ext.get("cx", "0"))
                h_val = int(ext.get("cy", "0"))
                y_ratio = y_val / max(1, cy)
                area_ratio = (w_val * h_val) / max(1, cx * cy)

        if tag == "pic" and keep_sample_pics == "chrome":
            # Keep logos (small/edge) and full-bleed backgrounds; strip mid-page dummy stock photos
            is_edge_or_logo = area_ratio <= 0.10 or y_ratio <= 0.14 or y_ratio >= 0.82 or area_ratio >= 0.58
            if not is_edge_or_logo:
                sp_tree.remove(child)
            continue

        if strip_sample_text and tag in ("sp", "grpSp"):
            txt = _shape_text(child)
            if txt:
                if y_ratio >= 0.89 and not strip_footer_text:
                    continue
                sp_tree.remove(child)


def _resolve_source_spec(
    source_spec: str,
    layouts: list[dict[str, Any]],
    sample_slides: list[dict[str, Any]],
) -> tuple[str, dict[str, Any]]:
    """Resolve 'layout:N' | 'layout:blank' | 'layout:name:X' | 'slide:K' to ('layout'|'slide', meta)."""
    spec = (source_spec or "").strip()
    if not spec or spec.lower() == "layout:blank":
        lay = _pick_blank_layout(layouts)
        if lay is None:
            raise ValueError("Template contains no slide layouts")
        return "layout", lay

    if spec.lower() == "layout:cover":
        lay = _pick_cover_layout(layouts)
        if lay is None:
            raise ValueError("Template contains no slide layouts")
        return "layout", lay

    if spec.lower().startswith("layout:name:"):
        needle = spec[len("layout:name:") :].strip().lower()
        for lay in layouts:
            if needle in lay["name"].lower():
                return "layout", lay
        raise ValueError(f"No slideLayout name matching {needle!r}")

    m_lay = re.match(r"^layout:(\d+)$", spec, re.IGNORECASE)
    if m_lay:
        num = int(m_lay.group(1))
        for lay in layouts:
            if lay["layout_num"] == num:
                return "layout", lay
        if 1 <= num <= len(layouts):
            return "layout", layouts[num - 1]
        raise ValueError(f"Invalid layout index: {spec}")

    m_sld = re.match(r"^slide:(\d+)$", spec, re.IGNORECASE)
    if m_sld:
        num = int(m_sld.group(1))
        for sld in sample_slides:
            if sld["slide_num"] == num:
                return "slide", sld
        raise ValueError(f"Invalid sample slide index: {spec} (template has {len(sample_slides)} slides)")

    raise ValueError(f"Unsupported source spec {spec!r}; use layout:N, layout:blank, layout:name:X, or slide:K")


def _read_override_content_types(zf: zipfile.ZipFile) -> dict[str, str]:
    if "[Content_Types].xml" not in zf.namelist():
        return {}
    ct = etree.fromstring(zf.read("[Content_Types].xml"))
    return {
        ov.get("PartName", ""): ov.get("ContentType", "")
        for ov in ct.findall("ct:Override", NS)
        if ov.get("PartName") and ov.get("ContentType")
    }


def _transplant_rel_and_part(
    svg_zf: zipfile.ZipFile,
    svg_slide_part: str,
    rel_info: dict[str, str],
    out_files: dict[str, bytes],
    ct_root: etree._Element,
    svg_overrides: dict[str, str],
    dest_slide_part: str,
    dest_rels_root: etree._Element,
    next_rid_box: list[int],
    slide_idx: int,
    copied_parts_map: dict[str, str],
    preserve_rid: str | None = None,
) -> str:
    """Copy a referenced media/external/chart relationship from svg_pptx into output package and return new rId."""
    if preserve_rid:
        new_rid = preserve_rid
    else:
        new_rid = f"rId{next_rid_box[0]}"
        next_rid_box[0] += 1

    if rel_info["target_mode"].lower() == "external":
        etree.SubElement(
            dest_rels_root,
            f"{{{NS['rel']}}}Relationship",
            Id=new_rid,
            Type=rel_info["type"],
            Target=rel_info["target"],
            TargetMode="External",
        )
        return new_rid

    src_part = _resolve_target(svg_slide_part, rel_info["target"])
    if src_part not in svg_zf.namelist():
        return ""

    if src_part in copied_parts_map:
        dest_part = copied_parts_map[src_part]
    else:
        src_dir, src_base = posixpath.split(src_part)
        # Allocate a collision-free filename inside the same directory (e.g. ppt/media/svg_s01_image1.png)
        candidate = posixpath.join(src_dir, f"svg_s{slide_idx:02d}_{src_base}")
        counter = 2
        while candidate in out_files:
            stem, ext = posixpath.splitext(src_base)
            candidate = posixpath.join(src_dir, f"svg_s{slide_idx:02d}_{stem}_{counter}{ext}")
            counter += 1
        dest_part = candidate
        out_files[dest_part] = svg_zf.read(src_part)
        copied_parts_map[src_part] = dest_part

        _, ext = posixpath.splitext(dest_part)
        _ensure_default_mime(ct_root, ext)
        # Preserve exact OOXML Content-Type Override from source package (charts, chartStyle, embeddings, etc.)
        src_override_ct = svg_overrides.get(f"/{src_part}")
        if src_override_ct:
            _ensure_override(ct_root, f"/{dest_part}", src_override_ct)

        # Copy nested rels (e.g., chart -> embedded xlsx / style / colors), preserving original rIds inside child XML
        _copy_nested_rels(
            svg_zf,
            src_part,
            dest_part,
            out_files,
            ct_root,
            svg_overrides,
            slide_idx,
            copied_parts_map,
        )

    etree.SubElement(
        dest_rels_root,
        f"{{{NS['rel']}}}Relationship",
        Id=new_rid,
        Type=rel_info["type"],
        Target=_relative_target(dest_slide_part, dest_part),
    )
    return new_rid


def _copy_nested_rels(
    svg_zf: zipfile.ZipFile,
    src_part: str,
    dest_part: str,
    out_files: dict[str, bytes],
    ct_root: etree._Element,
    svg_overrides: dict[str, str],
    slide_idx: int,
    copied_parts_map: dict[str, str],
) -> None:
    src_child_rels = _rels_path_for(src_part)
    if src_child_rels not in svg_zf.namelist():
        return
    child_rels_root = etree.fromstring(svg_zf.read(src_child_rels))
    new_child_rels = etree.Element(f"{{{NS['rel']}}}Relationships", nsmap={None: NS["rel"]})
    c_rid_box = [_next_rel_num(child_rels_root)]
    for crel in child_rels_root.findall("rel:Relationship", NS):
        cinfo = {
            "id": crel.get("Id", ""),
            "type": crel.get("Type", ""),
            "target": crel.get("Target", ""),
            "target_mode": crel.get("TargetMode", ""),
        }
        _transplant_rel_and_part(
            svg_zf,
            src_part,
            cinfo,
            out_files,
            ct_root,
            svg_overrides,
            dest_part,
            new_child_rels,
            c_rid_box,
            slide_idx,
            copied_parts_map,
            preserve_rid=cinfo["id"] or None,
        )
    out_files[_rels_path_for(dest_part)] = etree.tostring(
        new_child_rels, xml_declaration=True, encoding="UTF-8", standalone=True
    )


def _collect_slide_master_themes(files: dict[str, bytes]) -> set[str]:
    """Return lowercased theme part paths used by any slideMaster (notesMaster must not share them)."""
    themes: set[str] = set()
    for key, raw in files.items():
        if not re.match(r"^ppt/slideMasters/_rels/[^/]+\.rels$", key, re.IGNORECASE):
            continue
        try:
            root = etree.fromstring(raw)
        except Exception:
            continue
        src_master = f"ppt/slideMasters/{posixpath.basename(key)[:-5]}"
        for rel in root.findall("rel:Relationship", NS):
            if (rel.get("TargetMode") or "").lower() == "external":
                continue
            rtype = rel.get("Type", "")
            if rtype == REL_TYPE_THEME or rtype.endswith("/theme"):
                target = rel.get("Target", "")
                if target:
                    themes.add(_resolve_target(src_master, target).lower())
    return themes


def _allocate_independent_theme_part(
    out_files: dict[str, bytes],
    forbidden_lower: set[str],
) -> str:
    existing_lower = {k.lower() for k in out_files}
    idx = 1
    while True:
        cand = f"ppt/theme/theme{idx}.xml"
        low = cand.lower()
        if low not in existing_lower and low not in forbidden_lower:
            return cand
        idx += 1


def _find_existing_notes_master(
    out_files: dict[str, bytes],
    prels_root: etree._Element,
) -> tuple[str, str]:
    """Return (notes_master_part, presentation_rid) if the template already contains a notesMaster."""
    for rel in prels_root.findall("rel:Relationship", NS):
        if rel.get("Type") != REL_TYPE_NOTES_MASTER:
            continue
        if (rel.get("TargetMode") or "").lower() == "external":
            continue
        target = rel.get("Target", "")
        if not target:
            continue
        cand = _resolve_target("ppt/presentation.xml", target)
        if cand in out_files:
            return cand, rel.get("Id", "")
    for name in sorted(out_files):
        if re.match(r"^ppt/notesMasters/notesMaster\d+\.xml$", name):
            return name, ""
    return "", ""


def _find_svg_notes_master(svg_zf: zipfile.ZipFile, src_notes_part: str) -> str:
    names = set(svg_zf.namelist())
    for rel in _read_rels(svg_zf, src_notes_part).values():
        if rel["type"] == REL_TYPE_NOTES_MASTER and rel["target_mode"].lower() != "external":
            cand = _resolve_target(src_notes_part, rel["target"])
            if cand in names:
                return cand
    for rel in _read_rels(svg_zf, "ppt/presentation.xml").values():
        if rel["type"] == REL_TYPE_NOTES_MASTER and rel["target_mode"].lower() != "external":
            cand = _resolve_target("ppt/presentation.xml", rel["target"])
            if cand in names:
                return cand
    for name in sorted(names):
        if re.match(r"^ppt/notesMasters/notesMaster\d+\.xml$", name):
            return name
    return ""


def _ensure_notes_master_id_in_pres(pres_root: etree._Element, notes_master_rid: str) -> None:
    nm_lst = pres_root.find("p:notesMasterIdLst", NS)
    rid_attr = f"{{{NS['r']}}}id"
    if nm_lst is None:
        nm_lst = etree.Element(f"{{{NS['p']}}}notesMasterIdLst")
        _insert_in_presentation_order(pres_root, nm_lst)
    for child in nm_lst.findall("p:notesMasterId", NS):
        if child.get(rid_attr) == notes_master_rid:
            return
    etree.SubElement(nm_lst, f"{{{NS['p']}}}notesMasterId", **{rid_attr: notes_master_rid})


def _ensure_notes_sz_in_pres(pres_root: etree._Element, svg_zf: zipfile.ZipFile) -> None:
    if pres_root.find("p:notesSz", NS) is not None:
        return
    cx, cy = "6858000", "9144000"
    if "ppt/presentation.xml" in svg_zf.namelist():
        try:
            svg_pres = etree.fromstring(svg_zf.read("ppt/presentation.xml"))
            src_sz = svg_pres.find("p:notesSz", NS)
            if src_sz is not None:
                cx = src_sz.get("cx") or cx
                cy = src_sz.get("cy") or cy
        except Exception:
            pass
    _insert_in_presentation_order(pres_root, etree.Element(f"{{{NS['p']}}}notesSz", cx=cx, cy=cy))


def _ensure_notes_master_for_merge(
    out_files: dict[str, bytes],
    ct_root: etree._Element,
    pres_root: etree._Element,
    prels_root: etree._Element,
    next_pres_rid_box: list[int],
    svg_zf: zipfile.ZipFile,
    svg_overrides: dict[str, str],
    src_notes_part: str,
    copied_parts_map: dict[str, str],
    existing_notes_master: str,
    existing_notes_master_rid: str,
) -> tuple[str, str, bool]:
    """Ensure the output package has a wired notesMaster with an independent theme.

    When the template provides one, reuse it; otherwise import the foreground deck's
    notesMaster and all of its dependencies (always allocating an independent theme
    part so PowerPoint never fails with HRESULT 0x80070570).
    """
    if existing_notes_master:
        nm_rid = existing_notes_master_rid
        if not nm_rid:
            nm_rid = f"rId{next_pres_rid_box[0]}"
            next_pres_rid_box[0] += 1
            etree.SubElement(
                prels_root,
                f"{{{NS['rel']}}}Relationship",
                Id=nm_rid,
                Type=REL_TYPE_NOTES_MASTER,
                Target=_relative_target("ppt/presentation.xml", existing_notes_master),
            )
        _ensure_notes_master_id_in_pres(pres_root, nm_rid)
        _ensure_notes_sz_in_pres(pres_root, svg_zf)
        _ensure_override(ct_root, f"/{existing_notes_master}", CT_NOTES_MASTER)
        return existing_notes_master, nm_rid, False

    src_nm = _find_svg_notes_master(svg_zf, src_notes_part)
    if not src_nm:
        return "", "", False

    existing_lower = {k.lower() for k in out_files}
    nm_idx = 1
    while f"ppt/notesMasters/notesMaster{nm_idx}.xml".lower() in existing_lower:
        nm_idx += 1
    dest_nm = f"ppt/notesMasters/notesMaster{nm_idx}.xml"
    out_files[dest_nm] = svg_zf.read(src_nm)
    _ensure_override(ct_root, f"/{dest_nm}", svg_overrides.get(f"/{src_nm}", CT_NOTES_MASTER))

    slide_master_themes = _collect_slide_master_themes(out_files)
    src_nm_rels = _read_rels(svg_zf, src_nm)
    dest_nm_rels = etree.Element(f"{{{NS['rel']}}}Relationships", nsmap={None: NS["rel"]})
    nm_rid_box = [
        max(
            (int(m.group(1)) for rid in src_nm_rels if (m := re.match(r"^rId(\d+)$", rid))),
            default=0,
        )
        + 1
    ]
    svg_names = set(svg_zf.namelist())
    nm_theme_map: dict[str, str] = {}
    has_theme_rel = False

    for rinfo in src_nm_rels.values():
        rid = rinfo["id"]
        rtype = rinfo["type"]
        if rinfo["target_mode"].lower() == "external":
            etree.SubElement(
                dest_nm_rels,
                f"{{{NS['rel']}}}Relationship",
                Id=rid,
                Type=rtype,
                Target=rinfo["target"],
                TargetMode="External",
            )
            continue

        dep_src = _resolve_target(src_nm, rinfo["target"])
        if dep_src not in svg_names:
            continue

        if rtype == REL_TYPE_THEME or rtype.endswith("/theme"):
            if dep_src in nm_theme_map:
                dest_theme = nm_theme_map[dep_src]
            else:
                dest_theme = _allocate_independent_theme_part(out_files, slide_master_themes)
                out_files[dest_theme] = svg_zf.read(dep_src)
                nm_theme_map[dep_src] = dest_theme
                _ensure_override(ct_root, f"/{dest_theme}", svg_overrides.get(f"/{dep_src}", CT_THEME))
                _copy_nested_rels(
                    svg_zf,
                    dep_src,
                    dest_theme,
                    out_files,
                    ct_root,
                    svg_overrides,
                    0,
                    copied_parts_map,
                )
            etree.SubElement(
                dest_nm_rels,
                f"{{{NS['rel']}}}Relationship",
                Id=rid,
                Type=rtype,
                Target=_relative_target(dest_nm, dest_theme),
            )
            has_theme_rel = True
        else:
            _transplant_rel_and_part(
                svg_zf,
                src_nm,
                rinfo,
                out_files,
                ct_root,
                svg_overrides,
                dest_nm,
                dest_nm_rels,
                nm_rid_box,
                0,
                copied_parts_map,
                preserve_rid=rid or None,
            )

    if not has_theme_rel:
        fallback_bytes: bytes | None = None
        for cand in sorted(out_files):
            if re.match(r"^ppt/theme/theme\d+\.xml$", cand):
                fallback_bytes = out_files[cand]
                break
        if fallback_bytes is None:
            for cand in sorted(svg_names):
                if re.match(r"^ppt/theme/theme\d+\.xml$", cand):
                    fallback_bytes = svg_zf.read(cand)
                    break
        if fallback_bytes is not None:
            dest_theme = _allocate_independent_theme_part(out_files, slide_master_themes)
            out_files[dest_theme] = fallback_bytes
            _ensure_override(ct_root, f"/{dest_theme}", CT_THEME)
            etree.SubElement(
                dest_nm_rels,
                f"{{{NS['rel']}}}Relationship",
                Id=f"rId{_next_rel_num(dest_nm_rels)}",
                Type=REL_TYPE_THEME,
                Target=_relative_target(dest_nm, dest_theme),
            )

    out_files[_rels_path_for(dest_nm)] = etree.tostring(
        dest_nm_rels, xml_declaration=True, encoding="UTF-8", standalone=True
    )

    # Prune any dangling notesMaster rels/ids left by malformed templates before registering the imported master
    for rel in list(prels_root.findall("rel:Relationship", NS)):
        if rel.get("Type") == REL_TYPE_NOTES_MASTER:
            prels_root.remove(rel)
    existing_nm_lst = pres_root.find("p:notesMasterIdLst", NS)
    if existing_nm_lst is not None:
        for child in list(existing_nm_lst):
            existing_nm_lst.remove(child)

    pres_nm_rid = f"rId{next_pres_rid_box[0]}"
    next_pres_rid_box[0] += 1
    etree.SubElement(
        prels_root,
        f"{{{NS['rel']}}}Relationship",
        Id=pres_nm_rid,
        Type=REL_TYPE_NOTES_MASTER,
        Target=_relative_target("ppt/presentation.xml", dest_nm),
    )
    _ensure_notes_master_id_in_pres(pres_root, pres_nm_rid)
    _ensure_notes_sz_in_pres(pres_root, svg_zf)
    return dest_nm, pres_nm_rid, True


def _write_zip(out_path: Path, files: dict[str, bytes]) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            # Write [Content_Types].xml first per OPC convention
            if "[Content_Types].xml" in files:
                zout.writestr("[Content_Types].xml", files["[Content_Types].xml"])
            for name in sorted(files):
                if name == "[Content_Types].xml":
                    continue
                zout.writestr(name, files[name])
        tmp_path.replace(out_path)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _collect_referenced_rids(elem: etree._Element) -> set[str]:
    rids: set[str] = set()
    for node in elem.iter():
        for attr in REL_ATTRS:
            val = node.get(attr)
            if val:
                rids.add(val)
    return rids


def _insert_slide_transition(dest_sld: etree._Element, transition_el: etree._Element) -> None:
    """Insert <p:transition> in valid ECMA-376 CT_Slide order (before <p:timing> and <p:extLst>)."""
    if dest_sld.find("p:transition", NS) is not None:
        return
    trans_copy = copy.deepcopy(transition_el)
    for idx, child in enumerate(dest_sld):
        local = etree.QName(child).localname
        if local in ("timing", "extLst"):
            dest_sld.insert(idx, trans_copy)
            return
    dest_sld.append(trans_copy)


def merge_template(
    template_path: Path,
    svg_pptx_path: Path,
    out_path: Path,
    plan_path: Path | None = None,
) -> dict[str, Any]:
    meta = inspect_template(template_path)
    layouts = meta["layouts"]
    sample_slides = meta["sample_slides"]

    plan: dict[str, Any] = {}
    if plan_path is not None:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))

    default_source = plan.get("default_source") or meta["recommendations"]["content_source"] or "layout:blank"
    per_slide_plan: dict[int, dict[str, Any]] = {}
    for item in plan.get("slides", []):
        if isinstance(item, dict) and "slide" in item:
            per_slide_plan[int(item["slide"])] = item

    with zipfile.ZipFile(template_path, "r") as tpl_zf, zipfile.ZipFile(svg_pptx_path, "r") as svg_zf:
        tpl_cx, tpl_cy = _get_slide_size(tpl_zf)
        svg_cx, svg_cy = _get_slide_size(svg_zf)
        sx = tpl_cx / max(1, svg_cx)
        sy = tpl_cy / max(1, svg_cy)

        svg_slide_parts = _resolve_ordered_slides(svg_zf)
        if not svg_slide_parts:
            raise ValueError(f"No slides found in SVG-compiled PPTX: {svg_pptx_path}")
        svg_overrides = _read_override_content_types(svg_zf)

        # Snapshot original template sample slide bytes & rels BEFORE stripping them
        sample_snapshots: dict[str, tuple[bytes, bytes | None]] = {}
        for sinfo in sample_slides:
            sp = sinfo["part"]
            srp = _rels_path_for(sp)
            sample_snapshots[sp] = (
                tpl_zf.read(sp),
                tpl_zf.read(srp) if srp in tpl_zf.namelist() else None,
            )

        out_files: dict[str, bytes] = {name: tpl_zf.read(name) for name in tpl_zf.namelist()}
        _strip_existing_slides(out_files)

        ct_root = etree.fromstring(out_files["[Content_Types].xml"])
        pres_root = etree.fromstring(out_files["ppt/presentation.xml"])
        prels_root = etree.fromstring(out_files["ppt/_rels/presentation.xml.rels"])
        next_pres_rid_box = [_next_rel_num(prels_root)]
        sld_id_lst = _reset_sld_id_lst(pres_root)

        tpl_notes_master, tpl_notes_master_rid = _find_existing_notes_master(out_files, prels_root)
        notes_master_imported = False
        notes_count = 0

        copied_parts_map: dict[str, str] = {}
        merged_summary: list[dict[str, Any]] = []

        for idx, svg_sp in enumerate(svg_slide_parts, start=1):
            cfg = per_slide_plan.get(idx, {})
            if "source" in cfg:
                src_spec = cfg["source"]
            elif idx == 1 and plan.get("cover_source"):
                src_spec = plan["cover_source"]
            elif idx == 1 and not per_slide_plan:
                src_spec = meta["recommendations"]["cover_source"] or default_source
            else:
                src_spec = default_source

            keep_bg = bool(cfg.get("keep_bg", False))
            hide_master_shapes = bool(cfg.get("hide_master_shapes", keep_bg))
            strip_sample_text = bool(cfg.get("strip_sample_text", True))
            strip_footer_text = bool(cfg.get("strip_footer_text", False))
            keep_sample_pics = str(cfg.get("keep_sample_pics", "chrome"))

            src_kind, src_meta = _resolve_source_spec(src_spec, layouts, sample_slides)
            dest_slide_part = f"ppt/slides/slide{idx}.xml"
            dest_rels_part = _rels_path_for(dest_slide_part)

            if src_kind == "layout":
                dest_sld = _make_blank_slide_xml(show_master_sp=not hide_master_shapes)
                dest_rels_root = etree.Element(f"{{{NS['rel']}}}Relationships", nsmap={None: NS["rel"]})
                etree.SubElement(
                    dest_rels_root,
                    f"{{{NS['rel']}}}Relationship",
                    Id="rId1",
                    Type=REL_TYPE_LAYOUT,
                    Target=_relative_target(dest_slide_part, src_meta["part"]),
                )
            else:
                snap_xml, snap_rels = sample_snapshots[src_meta["part"]]
                dest_sld = etree.fromstring(snap_xml)
                if hide_master_shapes:
                    dest_sld.set("showMasterSp", "0")
                # Remove sample-slide animation timing targeting stripped sample shapes
                for timing in list(dest_sld.findall("p:timing", NS)):
                    dest_sld.remove(timing)
                _strip_sample_content_shapes(
                    dest_sld,
                    tpl_cx,
                    tpl_cy,
                    strip_sample_text=strip_sample_text,
                    strip_footer_text=strip_footer_text,
                    keep_sample_pics=keep_sample_pics,
                )
                if snap_rels is not None:
                    dest_rels_root = etree.fromstring(snap_rels)
                    kept_rids = _collect_referenced_rids(dest_sld)
                    # Keep slideLayout + relationships still referenced by surviving chrome; prune stripped/notes/comments
                    for rel in list(dest_rels_root.findall("rel:Relationship", NS)):
                        rtype = rel.get("Type", "")
                        rid = rel.get("Id", "")
                        if rtype == REL_TYPE_LAYOUT:
                            continue
                        if rtype == REL_TYPE_NOTES or "comments" in rtype.lower() or rid not in kept_rids:
                            dest_rels_root.remove(rel)
                else:
                    dest_rels_root = etree.Element(f"{{{NS['rel']}}}Relationships", nsmap={None: NS["rel"]})

            dest_sp_tree = dest_sld.find("p:cSld/p:spTree", NS)
            assert dest_sp_tree is not None
            next_slide_rid_box = [_next_rel_num(dest_rels_root)]

            # Read compiled SVG slide & its relationships
            svg_sld = etree.fromstring(svg_zf.read(svg_sp))
            svg_rels = _read_rels(svg_zf, svg_sp)
            rid_remap: dict[str, str] = {}

            # Optionally copy <p:bg> when keep_bg=True (e.g. intentional dark contrast anchor slide)
            if keep_bg:
                svg_bg = svg_sld.find("p:cSld/p:bg", NS)
                if svg_bg is not None:
                    dest_csld = dest_sld.find("p:cSld", NS)
                    assert dest_csld is not None
                    old_bg = dest_csld.find("p:bg", NS)
                    if old_bg is not None:
                        dest_csld.remove(old_bg)
                    bg_copy = copy.deepcopy(svg_bg)
                    _remap_rel_attrs(
                        bg_copy,
                        svg_zf,
                        svg_sp,
                        svg_rels,
                        rid_remap,
                        out_files,
                        ct_root,
                        svg_overrides,
                        dest_slide_part,
                        dest_rels_root,
                        next_slide_rid_box,
                        idx,
                        copied_parts_map,
                    )
                    dest_csld.insert(0, bg_copy)

            # Renumber surviving template shapes & remap template-internal connectors before merging
            dest_nv_cnv = dest_sp_tree.find("p:nvGrpSpPr/p:cNvPr", NS)
            if dest_nv_cnv is not None:
                dest_nv_cnv.set("id", "1")
                next_shape_id = 2
            else:
                next_shape_id = 1
            tpl_children = [
                child
                for child in dest_sp_tree
                if etree.QName(child).localname not in ("nvGrpSpPr", "grpSpPr")
            ]
            next_shape_id = _renumber_elements_and_remap_connectors(tpl_children, start_id=next_shape_id)

            # Transplant all SVG foreground DrawingML elements, remapping foreground connector targets separately
            svg_sp_tree = svg_sld.find("p:cSld/p:spTree", NS)
            fg_elements: list[etree._Element] = []
            if svg_sp_tree is not None:
                for child in svg_sp_tree:
                    tag = etree.QName(child).localname
                    if tag in ("nvGrpSpPr", "grpSpPr"):
                        continue
                    if not keep_bg and _is_full_bleed_backdrop(child, svg_cx, svg_cy):
                        continue
                    cloned = copy.deepcopy(child)
                    _scale_subtree(cloned, sx, sy)
                    _remap_rel_attrs(
                        cloned,
                        svg_zf,
                        svg_sp,
                        svg_rels,
                        rid_remap,
                        out_files,
                        ct_root,
                        svg_overrides,
                        dest_slide_part,
                        dest_rels_root,
                        next_slide_rid_box,
                        idx,
                        copied_parts_map,
                    )
                    fg_elements.append(cloned)
            next_shape_id = _renumber_elements_and_remap_connectors(fg_elements, start_id=next_shape_id)
            for cloned in fg_elements:
                dest_sp_tree.append(cloned)
            transplanted = len(fg_elements)

            # Preserve speaker notes, importing the foreground notesMaster (+ independent theme) if template lacks one
            for rel in svg_rels.values():
                if rel["type"] == REL_TYPE_NOTES:
                    src_notes_part = _resolve_target(svg_sp, rel["target"])
                    if src_notes_part in svg_zf.namelist():
                        tpl_notes_master, tpl_notes_master_rid, imported_now = _ensure_notes_master_for_merge(
                            out_files,
                            ct_root,
                            pres_root,
                            prels_root,
                            next_pres_rid_box,
                            svg_zf,
                            svg_overrides,
                            src_notes_part,
                            copied_parts_map,
                            tpl_notes_master,
                            tpl_notes_master_rid,
                        )
                        if imported_now:
                            notes_master_imported = True
                        if tpl_notes_master:
                            dest_notes_part = f"ppt/notesSlides/notesSlide{idx}.xml"
                            notes_root = etree.fromstring(svg_zf.read(src_notes_part))
                            nrels = etree.Element(f"{{{NS['rel']}}}Relationships", nsmap={None: NS["rel"]})
                            etree.SubElement(
                                nrels,
                                f"{{{NS['rel']}}}Relationship",
                                Id="rId1",
                                Type=REL_TYPE_SLIDE,
                                Target=_relative_target(dest_notes_part, dest_slide_part),
                            )
                            etree.SubElement(
                                nrels,
                                f"{{{NS['rel']}}}Relationship",
                                Id="rId2",
                                Type=REL_TYPE_NOTES_MASTER,
                                Target=_relative_target(dest_notes_part, tpl_notes_master),
                            )
                            extra_notes_rels = {
                                rid: info
                                for rid, info in _read_rels(svg_zf, src_notes_part).items()
                                if info["type"] not in (REL_TYPE_SLIDE, REL_TYPE_NOTES_MASTER)
                            }
                            if extra_notes_rels:
                                _remap_rel_attrs(
                                    notes_root,
                                    svg_zf,
                                    src_notes_part,
                                    extra_notes_rels,
                                    {},
                                    out_files,
                                    ct_root,
                                    svg_overrides,
                                    dest_notes_part,
                                    nrels,
                                    [3],
                                    idx,
                                    copied_parts_map,
                                )
                            _renumber_cnvpr_ids(notes_root)
                            out_files[dest_notes_part] = etree.tostring(
                                notes_root, xml_declaration=True, encoding="UTF-8", standalone=True
                            )
                            out_files[_rels_path_for(dest_notes_part)] = etree.tostring(
                                nrels, xml_declaration=True, encoding="UTF-8", standalone=True
                            )
                            n_rid = f"rId{next_slide_rid_box[0]}"
                            next_slide_rid_box[0] += 1
                            etree.SubElement(
                                dest_rels_root,
                                f"{{{NS['rel']}}}Relationship",
                                Id=n_rid,
                                Type=REL_TYPE_NOTES,
                                Target=_relative_target(dest_slide_part, dest_notes_part),
                            )
                            _ensure_override(ct_root, f"/{dest_notes_part}", CT_NOTES)
                            notes_count += 1
                    break

            # Copy slide transition in valid OOXML CT_Slide order (before <p:timing> / <p:extLst>)
            svg_trans = svg_sld.find("p:transition", NS)
            if svg_trans is not None:
                _insert_slide_transition(dest_sld, svg_trans)

            out_files[dest_slide_part] = etree.tostring(
                dest_sld, xml_declaration=True, encoding="UTF-8", standalone=True
            )
            out_files[dest_rels_part] = etree.tostring(
                dest_rels_root, xml_declaration=True, encoding="UTF-8", standalone=True
            )
            _ensure_override(ct_root, f"/{dest_slide_part}", CT_SLIDE)

            pres_rid = f"rId{next_pres_rid_box[0]}"
            next_pres_rid_box[0] += 1
            etree.SubElement(
                prels_root,
                f"{{{NS['rel']}}}Relationship",
                Id=pres_rid,
                Type=REL_TYPE_SLIDE,
                Target=f"slides/slide{idx}.xml",
            )
            etree.SubElement(
                sld_id_lst,
                f"{{{NS['p']}}}sldId",
                id=str(255 + idx),
                **{f"{{{NS['r']}}}id": pres_rid},
            )
            merged_summary.append(
                {
                    "slide": idx,
                    "source": src_meta["source_id"],
                    "source_kind": src_kind,
                    "keep_bg": keep_bg,
                    "transplanted_elements": transplanted,
                }
            )

        _update_app_slide_count(out_files, len(svg_slide_parts), notes_count=notes_count)
        out_files["[Content_Types].xml"] = etree.tostring(
            ct_root, xml_declaration=True, encoding="UTF-8", standalone=True
        )
        out_files["ppt/presentation.xml"] = etree.tostring(
            pres_root, xml_declaration=True, encoding="UTF-8", standalone=True
        )
        out_files["ppt/_rels/presentation.xml.rels"] = etree.tostring(
            prels_root, xml_declaration=True, encoding="UTF-8", standalone=True
        )

    _write_zip(out_path, out_files)
    return {
        "output": str(out_path),
        "template": str(template_path),
        "slide_count": len(merged_summary),
        "notes_count": notes_count,
        "notes_master_imported": notes_master_imported,
        "scale": {"x": round(sx, 4), "y": round(sy, 4)},
        "slides": merged_summary,
    }


def _remap_rel_attrs(
    subtree: etree._Element,
    svg_zf: zipfile.ZipFile,
    svg_sp: str,
    svg_rels: dict[str, dict[str, str]],
    rid_remap: dict[str, str],
    out_files: dict[str, bytes],
    ct_root: etree._Element,
    svg_overrides: dict[str, str],
    dest_slide_part: str,
    dest_rels_root: etree._Element,
    next_slide_rid_box: list[int],
    slide_idx: int,
    copied_parts_map: dict[str, str],
) -> None:
    for node in subtree.iter():
        for attr in REL_ATTRS:
            old_rid = node.get(attr)
            if not old_rid or old_rid not in svg_rels:
                continue
            if old_rid not in rid_remap:
                new_rid = _transplant_rel_and_part(
                    svg_zf,
                    svg_sp,
                    svg_rels[old_rid],
                    out_files,
                    ct_root,
                    svg_overrides,
                    dest_slide_part,
                    dest_rels_root,
                    next_slide_rid_box,
                    slide_idx,
                    copied_parts_map,
                )
                rid_remap[old_rid] = new_rid
            if rid_remap[old_rid]:
                node.set(attr, rid_remap[old_rid])


def _print_inspect_text(data: dict[str, Any]) -> None:
    sz = data["slide_size"]
    th = data["theme"]
    print(f"Template: {data['template']}")
    print(
        f"Canvas: {sz['width_in']}\" × {sz['height_in']}\" | SVG viewBox=\"{sz['svg_viewbox']}\" "
        f"(svg_to_pptx -f {sz['svg_to_pptx_format']})"
    )
    if th["colors"]:
        clr_str = " ".join(f"{k}={v}" for k, v in th["colors"].items())
        print(f"Theme Colors: {clr_str}")
    fonts = th["fonts"]
    print(
        f"Theme Fonts: major=({fonts['major_latin'] or '-'} / {fonts['major_ea'] or '-'}) | "
        f"minor=({fonts['minor_latin'] or '-'} / {fonts['minor_ea'] or '-'})"
    )
    rec = data["recommendations"]
    print(f"Recommended: cover={rec['cover_source']} | content={rec['content_source']}")
    print(f"\nSlideLayouts ({data['layout_count']}):")
    for l in data["layouts"]:
        sb = l["safe_box"]
        clean = "CLEAN" if l["is_blank_clean"] else f"{l['placeholder_count']}ph"
        print(
            f"  - {l['source_id']:10s} | {l['name']!r} (type={l['type'] or '-'}, {clean}) | "
            f"safe=({sb['x']:.0f},{sb['y']:.0f},{sb['w']:.0f}x{sb['h']:.0f}) | fixed={l['fixed_obstacles_count']}"
        )
    if data["sample_slides"]:
        print(f"\nSample Slides ({data['sample_slide_count']}):")
        for s in data["sample_slides"]:
            sb = s["safe_box"]
            print(
                f"  - {s['source_id']:10s} | role={s['role_guess']:7s} | layout={s['layout_source']} ({s['layout_name']!r}) | "
                f"decor={s['decor_shapes_count']} | safe=({sb['x']:.0f},{sb['y']:.0f},{sb['w']:.0f}x{sb['h']:.0f}) | {s['sample_text_preview'][:48]!r}"
            )
    if data.get("preview_pptx"):
        print(f"\nLayout Preview PPTX saved: {data['preview_pptx']}")


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description="Template-Backed SVG-Native PPTX Bridge")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect", help="Inspect template canvas, theme, layouts, sample slides, and safe zones")
    p_ins.add_argument("template", type=Path, help="Path to user's .pptx template")
    p_ins.add_argument("--json", action="store_true", help="Output JSON report")
    p_ins.add_argument("--preview-pptx", type=Path, default=None, help="Optional output .pptx previewing all SlideLayouts")

    p_mrg = sub.add_parser("merge", help="Merge SVG-compiled native PPTX foreground onto corporate template")
    p_mrg.add_argument("--template", type=Path, required=True, help="Path to user's .pptx template")
    p_mrg.add_argument("--svg-pptx", type=Path, required=True, help="Path to svg_to_pptx.py compiled .pptx")
    p_mrg.add_argument("--plan", type=Path, default=None, help="Optional JSON slide-to-template mapping plan")
    p_mrg.add_argument("-o", "--output", type=Path, required=True, help="Output merged .pptx path")
    p_mrg.add_argument("--json", action="store_true", help="Output JSON summary")

    args = parser.parse_args(argv)
    if args.cmd == "inspect":
        data = inspect_template(args.template, args.preview_pptx)
        if args.json:
            print(json.dumps(data, ensure_ascii=False, indent=2))
        else:
            _print_inspect_text(data)
        return 0

    if args.cmd == "merge":
        res = merge_template(args.template, args.svg_pptx, args.output, args.plan)
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            print(
                f"Merged {res['slide_count']} slide(s) onto template {Path(res['template']).name} "
                f"(scale={res['scale']['x']}x{res['scale']['y']}) -> {res['output']}"
            )
            for s in res["slides"]:
                print(
                    f"  Slide {s['slide']:02d}: {s['source']} ({s['source_kind']}) | "
                    f"keep_bg={s['keep_bg']} | elements={s['transplanted_elements']}"
                )
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
