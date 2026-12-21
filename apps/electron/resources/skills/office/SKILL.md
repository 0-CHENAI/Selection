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
- **New Decks & Redesigns — Mandatory SVG-Native Pipeline**: NEVER hand-build a new or redesigned `.pptx` with raw `python-pptx` boxes. First read `references/pptx-svg-workflow.md` (same folder as this `SKILL.md`) and `Read` one reference gallery in `references/visual-refs/` (`gallery-business-editorial.png` or `gallery-expressive-print.png`) to anchor visual quality. Author bespoke 1280×720 SVGs (referencing `vendor/ppt-master/references/visual-styles/` and `vendor/ppt-master/templates/charts/`), validate with `vendor/ppt-master/scripts/svg_quality_checker.py --quick-generate --canonical-authoring --stage final --json`, and compile to 100% native editable `.pptx` via `vendor/ppt-master/scripts/svg_to_pptx.py -s output --quick-generate`.
- **Corporate / Custom `.pptx` Templates (New Deck on Template)**: When the user supplies a `.pptx` template to build a new deck on, read `references/pptx-template-workflow.md`. Use `scripts/ppt_template_bridge.py inspect` + `document_render` to extract theme colors/fonts/safe zones, author transparent SVG foreground slides matching the template, compile via `svg_to_pptx.py`, and merge onto the original SlideMaster/Layouts with `scripts/ppt_template_bridge.py merge` (never drop the template's master or fall back to crude raw `python-pptx` boxes).
- **Small Localized Edits Only**: Only when making minor in-place text/number tweaks to 1–3 slides of an existing `.pptx`, edit via `Presentation(path)`. For any gradient in `python-pptx`, use native `shape.fill.gradient()` (`stop.position` in `0.0..1.0`)—**never hand-assemble `<a:gradFill>` with `spPr.append()`**.
- **Design Rigor & Anti-AI-Slop**: Draft a concise `storyboard.md` first (action titles, substantive evidence/data, unique bespoke geometry per slide). Ban left vertical-bar card lists, repetitive top-middle-bottom 3-card stacks, overused `01/02/03` numbered lists, title accent bars, raw ASCII formulas, or hollow card bottoms.
- **Audit & Visual Review (1–2 Passes)**: Call `document_render` at `dpi: 144` (batches `<= 8` slides) for PNGs + `savedPath` + OOXML health, then run `scripts/ppt_audit.py <deck.pptx> --images <savedPaths...> --montage <data>/montage.png` to inspect the full-deck contact sheet. Patch flagged SVGs in one pass, recompile, and re-render only modified slides.

## Word & Excel Craft
- **Word**: Set `w:eastAsia` alongside `ascii`/`hAnsi` for CJK fonts (avoids SimSun fallback). Edit existing `.docx` at run level (never overwrite `paragraph.text`) to preserve styles, headers/footers, and sections. Enforce clear heading hierarchy with `keep_with_next`, `compatibilityMode >= 15`, clean tables (header shading, hairline borders, balanced widths), and `document_render` checks on dense layouts/official docs for pagination and whitespace.
- **Excel**: Edit existing workbooks via `openpyxl.load_workbook(path)` (never `pandas.DataFrame.to_excel()`, which wipes sheets/formulas/charts). Apply clean `numFmt`, column widths, wrap text, freeze panes, and `fitToWidth` print setup. Run `document_recalculate` after formula edits to verify 0 errors and key totals, and `document_render` when checking visual/print layout.

## Delivery
- Choose one absolute target per deliverable. Honor explicit destinations first. For revisions, inspect the intended prior file and reuse its full path, including any subdirectory. For new files follow `<working_directory_context>`.
- Pass that same absolute target to Python saves, native tools and final links. Never save a basename in the shell directory and then copy it to the destination. Keep scripts, drafts and QA files in `dataFolderPath`.
- Preserve user originals and templates unless asked to edit them. Create an additional copy only on request.
