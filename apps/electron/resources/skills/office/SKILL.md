---
name: office
description: "Create, inspect, convert, and edit PowerPoint, Word, Excel, and PDF files with bundled Python and native document tools."
---

# Office Documents

Call `load_workspace_dependencies` for Selection's offline Python (`python-pptx`, `python-docx`, `openpyxl`, `XlsxWriter`, `lxml`, `Pillow`, `pypdf`, `numpy`, `pandas`, `matplotlib`), run with `-s`, never `pip install`. Edit files directly (no JSON schemas).

## Native Tools (On-Demand)
- `document_render`: Render <=20 pages to PNG + `missingFonts`; never substitute OCR for visual inspection.
- `document_convert`: Convert `.ppt`/`.doc`/`.xls` to `.pptx`/`.docx`/`.xlsx`, or export `.pdf`/`.txt`/`.csv`.
- `document_recalculate`: LibreOffice Calc full-workbook formula recalc + error-cell report (`#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`).

## Format Pitfalls
- **PowerPoint**: `python-pptx` cannot measure wrap/overflow—call `document_render` on finished/edited slides and fix in place. Load `.pptx` templates via `Presentation(template_path)` to keep SlideMasters, SlideLayouts, headers/footers, logos, and page numbers; remove sample slides, keep content in safe areas, add concise speaker notes by default.
- **Word**: Set `w:eastAsia` with `ascii`/`hAnsi` for CJK fonts (avoids SimSun fallback). Edit existing `.docx` at run level to keep styles, headers/footers, and sections (never overwrite `paragraph.text`). Set heading `keep_with_next` and `compatibilityMode >= 15`; call `document_render` on dense tables/official docs to check pagination.
- **Excel**: Edit existing workbooks via `openpyxl.load_workbook(path)` (never `pandas.DataFrame.to_excel()`, which wipes other sheets/formulas/charts). Call `document_recalculate` after formula edits to verify 0 errors and totals. Set column widths, `numFmt`, wrap text, and `fitToWidth` print setup.
- **Delivery**: Preserve user originals unless asked to overwrite; keep scripts/scratch in temp/data dir and save final files to the target path.
