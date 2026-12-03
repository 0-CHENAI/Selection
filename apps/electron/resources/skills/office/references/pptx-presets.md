# PowerPoint Color & Typography Palettes (for SVG-Native Authoring)

Pick **one** coherent palette in `storyboard.md` to pair with your chosen visual style from `vendor/ppt-master/references/visual-styles/` (or sample the user's brand colors). Keep 60% clean canvas, 30% deep ink & structural hairlines, and 10% single accent—never invent arbitrary neon/rainbow RGB colors mid-deck.

| Palette Key | Best Use | Canvas / Dark | Ink / Muted | Accent / Secondary | Pacing Hint |
|---|---|---|---|---|---|
| `editorial_warm` | **Magazine / Research / Paper Deep-Dive**: 论文精读、商业复盘、品牌故事、深度研报 | `#F7F5F0` / `#1C1B18` | `#1B1A17` / `#666159` | `#B84A27` / `#2E5E4E` | 宣纸暖白底 + 陶土红单色点睛 + 衬线主标题，极适合书刊编辑与数据新闻风 |
| `consulting_slate` | **MBB / Executive Consulting**: 战略汇报、行业研究、经营分析、方案立项 | `#F8F9FB` / `#0F1F38` | `#121C2D` / `#526075` | `#1D4ED8` / `#0E7490` | 极净冷灰白主画布 + 深海蓝锚点块，适合高密度表格与分析图 |
| `swiss_grid` | **Swiss Precision / Product & Tech**: 产品规划、技术架构评审、研发复盘 | `#FFFFFF` / `#111317` | `#111317` / `#5C6470` | `#E04F16` / `#2563EB` | 纯白高对比网格 + 国际橙尖锐焦点，强排版反差与极简留白 |
| `dark_tech` | **Keynote / Launch / AI & Infra**: 发布会、融资路演、高管愿景、系统演示 | `#F4F5F7` / `#0B1220` | `#0F172A` / `#5B6474` | `#06B6D4` / `#3B82F6` | 深邃暗场主调（40–60% 深色页）与浅白数据页交替，发光点睛 |
| `academic_clarity` | **Academic / Thesis / Experiment**: 论文答辩、课题汇报、实验评估 | `#FAFBFD` / `#162A45` | `#17212E` / `#556274` | `#0F5288` / `#C26A1A` | 色盲友好数据色板（蓝/橙对比）+ 清晰衬线公式与实验表 |
| `teal_modern` | **Operations / SaaS / Financial Review**: 季度经营、财务拆解、增长指标 | `#F6F9F8` / `#0E2A2B` | `#132626` / `#536B6B` | `#0D7A6F` / `#D97706` | 清爽青灰白 + 深翠绿主色 + 琥珀警示色，极适合瀑布图与 KPI 拆解 |

## 1280×720 SVG Typography Scale (`px` on 1280×720 canvas)

- **Font Families**:
  - Editorial Serif Display: `Songti SC, Noto Serif CJK SC, Georgia, serif`
  - Clean Sans Body & UI: `PingFang SC, Microsoft YaHei, Noto Sans CJK SC, Helvetica Neue, sans-serif`
  - Monospace / Code / Index: `Menlo, Consolas, PingFang SC, monospace`
- **Recommended Sizes**:
  - Cover Main Headline: `46–62px Bold` | Cover Subtitle: `18–20px Regular`
  - Kicker / Eyebrow: `12–13px Bold` (uppercase / wide `letter-spacing="2"`)
  - Slide Action Title: `28–34px Bold` (1–2 lines max)
  - Section / Block Heading: `17–20px Bold`
  - Body Copy & Table Cells: `14–16px Regular` (never drop body below `13.5px`)
  - Hero KPI Number: `42–72px Bold` (tabular numerals, high contrast)
  - Footnote / Source Line: `11–12px` muted ink at `y="694"`
