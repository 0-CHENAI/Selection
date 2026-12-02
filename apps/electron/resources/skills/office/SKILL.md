---
name: office
description: "Create, inspect, convert, and edit PowerPoint, Word, Excel, and PDF files with bundled Python and native document tools."
---

# Office Documents

Call `load_workspace_dependencies` for Selection's offline Python (`python-pptx`, `python-docx`, `openpyxl`, `XlsxWriter`, `lxml`, `Pillow`, `pypdf`, `numpy`, `pandas`, `matplotlib`), run with `-s`, never `pip install`. Edit files directly (no JSON schemas).

## Native Tools (On-Demand)
- `document_render`: Render <=20 pages to crisp PNG + `savedPath` + `missingFonts`; never substitute OCR for visual inspection.
- `document_convert`: Convert `.ppt`/`.doc`/`.xls` to `.pptx`/`.docx`/`.xlsx`, or export `.pdf`/`.txt`/`.csv`.
- `document_recalculate`: LibreOffice Calc full-workbook formula recalc + error-cell report (`#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`).

## PowerPoint Craft & Design Review
- **Template & Engineering**: Load `.pptx` templates via `Presentation(template_path)` to preserve SlideMasters, Layouts, logos, headers/footers; remove sample slides, keep content in safe areas, add concise speaker notes by default. For multi-slide decks, first build a compact reusable helper module (brand palette sampled from template/rendered PNG, native `fill.gradient()` & tint blending, unified header/page-number/connector/badge primitives, explicit CJK `a:ea`/`a:cs` fonts & subtle tracking `spc`), then build slides modularly.
- **OOXML Gradient Safety**: Always create gradients with `python-pptx` native `shape.fill.gradient()` (`stop.position` in `0.0..1.0`, `fill.gradient_angle` for direction)—**never hand-assemble `<a:gradFill>` with `spPr.append()`** (violating OOXML `spPr` child order or `0..100000` stop scale makes PowerPoint silently drop the gradient and fall back to theme `fillRef` colors).
- **Visual Rhythm & Focal Contrast**: Alternate light-dark pacing across the deck—use the template's dark/gradient cover layout for section dividers (or omit sparse white dividers so core topics/innovations each earn a full dedicated slide). Give every content slide a deliberate visual anchor (gradient hero panel, brand accent strip, top-bordered KPI cards, layered architecture bands, or structured connector diagrams) rather than uniform flat pale boxes.
- **Typography & Spatial Balance**: Establish clear hierarchy (bold 24–28pt slide titles, 30–48pt hero metrics, `>= 10.5pt` comfortable body copy; avoid `< 9.5pt` cramped labels). Fill cards proportionally—**never leave large hollow empty bottoms inside cards** (tighten card geometry or restructure the layout).
- **Iterative Design Critique**: Call `document_render` at `dpi: 144` in batches of `<= 6–8` slides and review like a designer, not merely an overflow checker. Actively fix weak contrast, repetitive slide layouts, hollow cards, cramped text, misaligned arrows, or crowding in place and re-render, converging within **2–4 targeted repair rounds** rather than fragmented micro-tweaks.

## Word & Excel Craft
- **Word**: Set `w:eastAsia` alongside `ascii`/`hAnsi` for CJK fonts (avoids SimSun fallback). Edit existing `.docx` at run level (never overwrite `paragraph.text`) to preserve styles, headers/footers, and sections. Enforce clear heading hierarchy with `keep_with_next`, `compatibilityMode >= 15`, clean tables (header shading, hairline borders, balanced widths), and `document_render` checks on dense layouts/official docs for pagination and whitespace.
- **Excel**: Edit existing workbooks via `openpyxl.load_workbook(path)` (never `pandas.DataFrame.to_excel()`, which wipes sheets/formulas/charts). Apply clean `numFmt`, column widths, wrap text, freeze panes, and `fitToWidth` print setup. Run `document_recalculate` after formula edits to verify 0 errors and key totals, and `document_render` when checking visual/print layout.

## Delivery
- Preserve user originals unless asked to overwrite; keep scripts/scratch in session `data/` and save final deliverables to the target path.
