# Template-Backed SVG-Native PPTX Workflow (Corporate / Custom `.pptx` Templates)

Use this hybrid pipeline whenever the user supplies a **corporate, academic, or custom `.pptx` template** and wants a **new multi-slide deck** built on top of it (Scenario B — ~80% of template work). It preserves **100% of the original `SlideMaster`, `SlideLayouts`, corporate logos, theme colors/fonts, and background artwork**, while letting you author bespoke, magazine-grade charts, diagrams, formulas, and editorial layouts with the full SVG-Native pipeline (`svg_to_pptx.py`).

> **Alternate Cases**:
> - **Small localized text/number fixes** to 1–3 slides of an existing `.pptx`: edit in place with `python-pptx` (`Presentation(path)`).
> - **Page-for-page visual renovation** of an existing deck (keeping exact slide count & unchanged pages byte-identical): use `vendor/ppt-master/scripts/pptx_to_svg.py <deck.pptx> -o <data_dir>/rt_proj --roundtrip`, edit only target `authoring-svg-flat/slide_NN.svg`, and export with `svg_to_pptx.py <data_dir>/rt_proj --roundtrip -o <out.pptx>`.

---

## Step 1 — Inspect & Visually Anchor the Template (`ppt_template_bridge.py inspect`)

Never guess a template's colors, logos, or safe content margins. Run `inspect` with `--preview-pptx`:

```bash
"<python>" -s "<skill_dir>/scripts/ppt_template_bridge.py" inspect "<template.pptx>" \
  --preview-pptx "<data_dir>/tpl_layouts_preview.pptx"
```

Then visually inspect the template using `document_render` (`dpi: 144`):
1. If `<template.pptx>` has sample slides, render them (`pages: "1-8"`) so you see the exact real-world look (dark cover vs light content slides, corner logos, header accent bands, footer rules).
2. Render `<data_dir>/tpl_layouts_preview.pptx` to see every `SlideLayout` cleanly labeled (`layout:1`, `layout:2`, ...).

From the `inspect` report + rendered PNGs, record:
- **Canvas**: exact `viewBox` (`0 0 1280 720` for 16:9, or `0 0 960 720` with `-f ppt43` for 4:3; note that `merge` automatically scales `1280×720` proportionally if the template is legacy `10"×5.625"` 16:9!).
- **Brand Palette & Fonts**: adopt the template's real `dk1`, `lt1`, `accent1`, `accent2`, and `major`/`minor` CJK + Latin fonts verbatim (never override corporate colors with unrelated palettes!).
- **Source Mapping Strategy**:
  - Use **`layout:<N>`** (preferring clean/blank layouts with Master logos & footers) whenever the corporate chrome lives in `SlideMaster`/`SlideLayout`.
  - Use **`slide:<K>`** (which clones sample slide `K`, keeps its logos/header bands/decorative chrome, and strips dummy sample text/placeholders automatically) whenever the template places key cover graphics, top bars, or watermarks directly on sample slides!
- **Safe Content Box & Obstacles**: keep all SVG foreground text, titles, charts, and diagrams strictly inside `safe_box` and clear of every `corner_obstacles` bounding box (logos, page numbers, header ribbons).

---

## Step 2 — Storyboard & Mapping Plan (`<data_dir>/ppt_proj/plan.json`)

Follow `references/pptx-svg-workflow.md` Steps 2–3 for content rigor, bespoke per-slide geometry, STIX equations, `dominant-baseline="central"`, and anti-AI-slop rules—**with two critical template adaptations**:

1. **Author Transparent Foreground SVGs (No Opaque Canvas Rect)**:
   - Do **NOT** draw a full-canvas background `<rect x="0" y="0" width="1280" height="720" fill="..."/>` on slides that ride on the template's master/layout artwork—leave the SVG canvas transparent so the template's background, watermark, header bar, and logo show through cleanly!
   - *(Safety net: `merge` also automatically strips accidental full-bleed solid rects unless `"keep_bg": true` is explicitly set in `plan.json` for an intentional full-bleed dark contrast anchor or full-bleed photo slide.)*
   - Match your text color strictly to the **actual rendered template surface** on that slide (light text on dark corporate cover/divider slides; deep ink on light content slides!).
2. **Write `<data_dir>/ppt_proj/plan.json`** mapping each slide `1..N` to its template backing:
   ```json
   {
     "default_source": "layout:6",
     "slides": [
       { "slide": 1, "source": "slide:1", "strip_sample_text": true },
       { "slide": 2, "source": "layout:6" },
       { "slide": 6, "source": "slide:3", "strip_sample_text": true },
       { "slide": 12, "source": "layout:6", "keep_bg": true, "hide_master_shapes": true }
     ]
   }
   ```
   - `source`: `"layout:<N>"`, `"layout:blank"`, `"layout:name:<substring>"`, or `"slide:<K>"`.
   - `keep_bg` (default `false`): set `true` ONLY when a slide intentionally paints its own full-bleed dark/contrast backdrop.
   - `hide_master_shapes` (defaults to `keep_bg`): hides light-mode master shapes on intentional full-bleed dark override slides.
   - `strip_sample_text` (default `true` for `slide:K`): strips dummy body/title text & placeholders from cloned sample slides while preserving logos, decorative banners, and footer brand lines (`y >= 89%`). Set `"strip_footer_text": true` if you want to author your own footer.

---

## Step 3 — Compile SVG Foreground & Merge onto Native Template

```bash
# 1. Validate SVG compatibility & generate final quality report
"<python>" -s "<skill_dir>/vendor/ppt-master/scripts/svg_quality_checker.py" "<data_dir>/ppt_proj" \
  --quick-generate --canonical-authoring --stage final --json

# 2. Compile SVG foreground slides + speaker notes into intermediate native DrawingML PPTX
#    (Add -f ppt43 if the template is 4:3)
"<python>" -s "<skill_dir>/vendor/ppt-master/scripts/svg_to_pptx.py" "<data_dir>/ppt_proj" \
  -s output --quick-generate --primary-language zh-CN -t fade \
  -o "<data_dir>/ppt_proj/svg_foreground.pptx"

# 3. Merge compiled native DrawingML onto the original corporate template
"<python>" -s "<skill_dir>/scripts/ppt_template_bridge.py" merge \
  --template "<template.pptx>" \
  --svg-pptx "<data_dir>/ppt_proj/svg_foreground.pptx" \
  --plan "<data_dir>/ppt_proj/plan.json" \
  -o "<target_output.pptx>"
```

---

## Step 4 — Visual Review on the Merged Final Deck (1–2 Passes)

ALWAYS run visual inspection and audit on **`<target_output.pptx>`** (the merged deck, NOT the intermediate `svg_foreground.pptx`!):
1. Call `document_render` at `dpi: 144` (batches `<= 8` slides) to verify:
   - `0` OOXML structural errors (`validateOoxmlHealth` runs automatically inside `document_render`).
   - Template logos, headers, footers, and background graphics render cleanly behind SVG content with **zero collisions** between foreground text/charts and corporate chrome.
   - Contrast between SVG text and template background is sharp on dark cover/divider slides as well as light content slides.
2. Run `scripts/ppt_audit.py <target_output.pptx> --images <savedPaths...> --montage <data_dir>/montage.png` and `Read` `<data_dir>/montage.png`.
3. Patch any colliding SVGs or `plan.json` layout assignments in one pass, re-compile + re-merge, and re-render only modified slides to confirm zero overlap.
