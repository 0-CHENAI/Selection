# SVG-Native to Editable PPTX Workflow (Powered by `ppt-master` MIT)

Use this **SVG-Native → Editable DrawingML** pipeline by default whenever creating a new `.pptx` deck or performing a full visual redesign. Writing bespoke 1280×720 SVG slides unlocks magazine editorial layouts, data-journalism dashboards, custom diagrams, nuanced shadows/gradients, and rich chart vocabularies—and compiles cleanly into **100% native, clickable, editable PowerPoint shapes, text, equations, charts, and tables** with zero external dependencies.

> **Templates & Edits**:
> - **Building a new deck on a corporate/custom `.pptx` template** (preserving SlideMasters, SlideLayouts, logos, and theme): follow **`references/pptx-template-workflow.md`** (`scripts/ppt_template_bridge.py inspect` → transparent SVG foreground → `svg_to_pptx.py` → `ppt_template_bridge.py merge`).
> - **Small localized edits** to 1–3 slides of an existing `.pptx`: edit in place with `python-pptx` (`Presentation(path)`).

---

## Step 1 — Visual Style Anchoring (Look First, Never Guess)

Before drafting slides, visually anchor your aesthetic by reading **one** LibreOfficeKit-verified reference gallery with `Read` (costs only 1 image token):
- **Business / Research / Consulting / Product / Tech**: `references/visual-refs/gallery-business-editorial.png`
  (`editorial`, `data-journalism`, `swiss-minimal`, `dark-tech`, `soft-rounded`, `photo-editorial`)
- **Creative / Print / Brand / Culture / Teaching**: `references/visual-refs/gallery-expressive-print.png`
  (`brutalist`, `paper-cut`, `ink-wash`, `vintage-poster`, `ink-notes`, `memphis`)

Then pick **one** style ID and read ONLY its concise style specification:
- `vendor/ppt-master/references/visual-styles/<style-id>.md`
- Optionally check `vendor/ppt-master/templates/styles/styles_index.json` and read one matching scenario method (e.g., `academic-research`, `mbb-consulting`, `product-launch`, `investor-pitch`, `technical-deepdive`, `operating-review`).
- Pick a cohesive, restrained color palette from `references/pptx-presets.md` (60% clean canvas, 30% deep ink & structural rules, 10% single accent + muted grays for secondary data) or sample the user's brand colors.

---

## Step 2 — Content-First Storyboard (`<data_dir>/ppt_proj/storyboard.md`)

Plan every slide before authoring SVGs:

| # | Action Title (完整结论句) | Page Job & Substantive Evidence / Data / Math | Bespoke Composition (Unique Topology) | Rhythm |
|---|---|---|---|---|
| 01 | ... | Cover thesis + metadata + visual focal anchor | Editorial cover / Split hero | anchor |
| 02 | ... | ... | Horizontal pipeline (`A → B → C → D`) | dense |

**Design & Density Rules:**
- **Action Titles**: Every content slide title states a concrete claim or takeaway (never generic topic nouns like "核心优势" or "技术方案"; put those in the small kicker eyebrow).
- **Rich Substance, Zero Fluff**: Default executive/research/review decks should carry dense, verifiable value (numbers, mechanisms, comparisons, edge cases, methodology/source footnotes) rather than empty 15-character buzzword cards.
- **Bespoke Composition & Pacing (Anti-Mold)**:
  - Never repeat the same layout skeleton on consecutive slides.
  - **Visual Contrast Rhythm**: For decks `>= 8` slides, avoid monochrome fatigue by placing **1–2 dark or high-contrast anchor slides** (e.g., the cover, a decisive results/turning-point slide, or the closing thesis) to punctuate light editorial slides and create a memorable visual arc.
  - Ban AI-slop crutches: no left vertical-bar cards, no repetitive top-middle-bottom 3-card+banner stacks, no gratuitous accent bars under titles, and **no overusing `01/02/03` numbered row lists** (max 2–3 slides per deck, never back-to-back).
  - Let each page's logical relationship dictate its geometry:
    - **Discrete category / model rankings** → sorted horizontal bar chart (may truncate axis **only** with an explicit footnote e.g. `坐标轴自 0.85 起`, warm-gray-to-accent color ramp, and dashed benchmark line) — **never use a line chart for unordered discrete categories!**
    - **Time series / trajectories** → line or area chart with direct end-of-line labels and callout annotations.
    - **Sequential delta / attribution** → waterfall bridge chart.
    - **System / data flow / methodology** → bespoke SVG pipeline, funnel split, or annotated schematic diagram.
    - **Multi-dimension comparison** → clean borderless-vertical consulting table.
- **33 On-Demand Chart & Table Exemplars**: Browse `vendor/ppt-master/templates/charts/chart-vocabulary.md` and `vendor/ppt-master/templates/tables/table-vocabulary.md`, and read ONLY the 1–2 `.svg` chart/table templates you actually plan to adapt (`horizontal_bar_chart.svg`, `dumbbell_chart.svg`, `butterfly_chart.svg`, `bullet_chart.svg`, `sankey_chart.svg`, `heatmap_chart.svg`, `radar_chart.svg`, `waterfall_chart.svg`, `matrix_2x2.svg`, `gantt_chart.svg`, etc.).
- **True Mathematical Equations**: Never leave raw underscored ASCII formulas (`b_u^k`, `e^(-β_u)`, `Σ(r_ui - μ)`, `t̄_u`) in technical/academic slides—and **never drop the variable symbol** from inline legends when avoiding underscores (use Unicode subscripts like `bᵤ`, `bᵢ`, `λ₁` or `<tspan baseline-shift="sub" font-size="...">u</tspan>`):
  - For PowerPoint-native editable Office Math, follow `vendor/ppt-master/references/native-formula.md` (with clean serif SVG preview fallback).
  - For crisp cross-renderer (LibreOffice + PDF + PowerPoint) display of complex equations, render 300-DPI STIX serif math (`matplotlib` with `plt.rcParams["mathtext.fontset"] = "stix"`, transparent PNG) into `<data_dir>/ppt_proj/images/eq_*.png` and embed cleanly via `<image>` alongside native editable SVG annotations.

---

## Step 3 — Author 1280×720 SVG Slides (`<data_dir>/ppt_proj/svg_output/`)

Write one SVG per slide (`slide_01.svg`, `slide_02.svg`, ...) into `<data_dir>/ppt_proj/svg_output/` and concise speaker notes into `<data_dir>/ppt_proj/notes/slide_01.md`, `slide_02.md`, ...

**Mandatory SVG → Native DrawingML Compatibility Rules:**
1. **Canvas & Language**: Every root `<svg>` MUST declare `xmlns="http://www.w3.org/2000/svg"`, `lang="zh-CN"` (or `en-US`), `viewBox="0 0 1280 720"`, `width="1280"`, `height="720"`.
2. **Inline Attributes Only**: Put `fill`, `stroke`, `stroke-width`, `rx`, `opacity`, `fill-opacity`, `font-family`, `font-size`, `font-weight`, `text-anchor` directly as attributes (or clean inline `style="..."`). Never use `<style>` CSS blocks, `<foreignObject>`, `mix-blend-mode`, `backdrop-filter`, or external web fonts/URLs.
3. **Explicit Line Wrapping & Vertical Centering**:
   - SVG does not auto-wrap text. Always break multi-line copy explicitly using `<tspan x="..." dy="...">` and check line lengths against available width (CJK character width ≈ `1.0 × font-size`, Latin ≈ `0.56 × font-size`).
   - **Vertically centered labels inside bars, pills, badges, diagram boxes, and highlighted table rows**: ALWAYS place `<text y="<container_mid_y>" dominant-baseline="central">` (or `"middle"`) — `svg_to_pptx` honors `dominant-baseline` natively so centered text never droops toward the bottom edge.
4. **Diagram Layering & Collision Prevention (Z-Order Hygiene)**:
   - Draw edges/connectors (`<g id="edges">`) **BEFORE** nodes (`<g id="nodes">`) inside one shared diagram `<g id="diagram">` (avoid overlapping root `data-pptx-bounds`), and terminate lines cleanly at node boundaries (`cx - r` for circles, outer edges for boxes)—never let lines stab into hollow circles or cluster on one edge.
   - Draw vertical reference/benchmark dashed lines **before** bars/labels, and keep data labels `>= 10px` clear of any reference line (if a benchmark line passes near a bar's inside label, place the label just outside the bar end instead).
   - Keep `>= 6px` horizontal clearance between callout labels and vertical leader/tick lines (`x = tick_x - 6` for `text-anchor="end"`).
5. **Cross-Platform CJK Fonts**:
   - Sans body/UI: `font-family="PingFang SC, Microsoft YaHei, Noto Sans CJK SC, Helvetica Neue, sans-serif"`
   - Editorial serif display: `font-family="Songti SC, Noto Serif CJK SC, Georgia, serif"`
   - Monospace / code / tabular data: `font-family="Menlo, Consolas, PingFang SC, monospace"`
   - Keep body copy `>= 14px` (on 1280×720 canvas, `14px ≈ 10.5pt`; `16px ≈ 12pt`; slide titles `28–36px`; cover display `48–64px`; captions/ticks/footnotes `10.5–12px`).
6. **Safe Effects & LibreOffice Contrast**:
   - `<filter>` supports ONLY `feDropShadow` or `feGaussianBlur`, applied directly to leaf shapes (`rect`, `circle`, `path`, `polygon`, `image`, `text`) — **never on `<g>`**, and **never** use `feTurbulence`, `feDisplacementMap`, or `feColorMatrix`.
   - **Avoid low-opacity translucent white boxes (`fill-opacity < 0.35`) over dark backgrounds** — LibreOffice can flatten them opaque; use pre-blended solid hex surface fills instead.
   - Always include an explicit full-canvas background `<rect x="0" y="0" width="1280" height="720" fill="..."/>` as the first shape.
7. **187 Native Office Preset Shapes** (optional): When you need crisp chevrons, callouts, curved arrows, or cylinders, see `vendor/ppt-master/references/preset-shape-vocabulary.md` and `vendor/ppt-master/scripts/preset_shape_svg.py`.
8. **Embedding High-DPI Charts / Formula / Photo Images**: Save local PNGs into `<data_dir>/ppt_proj/images/` and reference via relative path `<image href="../images/chart_01.png" x="..." y="..." width="..." height="..." preserveAspectRatio="xMidYMid meet"/>`. Match chart font/axis colors explicitly to the slide canvas background (dark ink on light canvas; light ink on dark canvas).

---

## Step 4 — Pre-Flight Check & Native PPTX Compilation

Always use Selection's bundled offline Python (`<python>` from `load_workspace_dependencies`) with `-s`. **Never launch localhost web servers (`confirm_ui`, `spec_review`, `svg_editor`).**

```bash
# 1. Validate SVG compatibility, text envelopes, and formulas & persist the required final quality report
"<python>" -s "<skill_dir>/vendor/ppt-master/scripts/svg_quality_checker.py" "<data_dir>/ppt_proj" \
  --quick-generate --canonical-authoring --stage final --json

# 2. Compile SVGs + notes into 100% native editable PPTX
"<python>" -s "<skill_dir>/vendor/ppt-master/scripts/svg_to_pptx.py" "<data_dir>/ppt_proj" \
  -s output --quick-generate --primary-language zh-CN -t fade \
  -o "<target_output.pptx>"
```
*(Pass `--primary-language en-US` for English decks, and add `--native-charts-and-tables` if you authored native chart/table metadata per `vendor/ppt-master/references/native-data-interface.md`.)*

---

## Step 5 — Visual Design Review & Convergence (1–2 Passes)

1. Call `document_render` at `dpi: 144` (batches `<= 8` slides) to inspect rendered PNGs, `missingFonts`, and OOXML structural health (`0` errors required).
2. Run the aesthetic/density auditor and build a 1-image full-deck contact sheet:
   ```bash
   "<python>" -s "<skill_dir>/scripts/ppt_audit.py" "<target_output.pptx>" \
     --images <savedPath_1> <savedPath_2> ... \
     --montage "<data_dir>/montage.png"
   ```
3. Inspect `<data_dir>/montage.png` with `Read` plus any flagged slides against the 5-point bar:
   - **Visual Impact & Style Fidelity**: Does the deck genuinely embody the chosen visual style from the reference gallery (typography tension, bespoke diagrams/exhibits, deliberate pacing)?
   - **Anti-Slop & Anti-Mold**: Zero vertical-bar cards, zero 3-tier sandwiches, zero overused `01/02/03` row lists, zero raw ASCII formulas.
   - **Information Substance**: Action titles, concrete numbers/mechanisms, zero hollow lower halves.
   - **Legibility & Contrast**: Every axis label, data callout, and caption is sharp and unobstructed (no light text on light backgrounds, no labels colliding with gridlines).
   - **Clean Craft**: Zero clipped text, zero overlaps, zero OOXML errors.
4. Patch affected `.svg` files in one consolidated pass, re-compile with `svg_to_pptx.py`, and re-render **only modified slides** with `document_render` + final `ppt_audit.py` to confirm clean convergence.
