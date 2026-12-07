# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Versioned files (`X.Y.Z.md`) are owned by the release skill — never create them in feature commits.

## Features

- **PPT 升级至 SVG-Native 矢量管线、企业模板桥接与美学质检** — 新建或整套重设计演示文稿改为先编写矢量页面再编译为 100% 原生可编辑的 PowerPoint 幻灯片，内置商务与印刷视觉风格参考图及 33 套图表与表格范本，同时修复中文文本框在渲染时的过早换行与文本基线垂直居中问题；套用企业或自定义 `.pptx` 模板时，完整保留原有母版、版式、配色字体、Logo 与演讲者备注，自动提取安全内容区并将透明矢量前景无损合流；交付前通过美学与几何碰撞质检自动排查文字切线、文字重叠和模板 Logo 遮挡并生成整套接触点预览图，局部 1–3 页微调仍保持 `python-pptx` 原位修改。（#902）

- **聊天中的 Office 文档制作与预览** — 使用内置的离线工具生成和修改 Word、Excel 与 PowerPoint 文件，在预览区查看分页效果、放大页面或打开 PDF 链接。

- **新问题平滑滚动到聊天区顶部** — 发送后，问题会平滑移到标题栏下方，滚动期间可随时手动接管。开启系统的减少动态效果后会直接定位。中间回复展开或收起时保持阅读位置，手动滚到底部可继续跟随最新输出。

- **流式回复可补验最终 PPT** — 最后保存后只生成了截图、尚未看图就提交验收时，会话会提示模型补看缺页。补验通过后交付原文件，仍缺少证据时显示待验页码。

- **macOS 原生黑白开关** — 桌面开关使用 macOS 原生控件，随应用在浅色与深色主题之间切换。弹层打开时使用网页开关，避免遮住弹层；不支持原生控件的平台保持原样。

- **模型读图按目录能力发送** — 发送图片时使用 Pi 目录里该模型是否接受 `image`，而不是只靠名字猜测。Kimi K3.1 Pro（Kimi Code / Moonshot）会带上原图像素；目录标明纯文本的模型不再把图悄悄丢掉后让模型瞎编，而是提示当前模型不能看图，并保留会话附件。自定义网关别名即使与内置目录同名也不会被目录能力覆盖；未知模型仍会尝试发送，显式关闭的模型仍会拒绝发送。

- **PPT 交付核对视觉验收结果** — 仅最终保存版本的视觉验收通过后才标记就绪；从未看图、截图失效、不可读图或仍有未解决版式问题时，直接说明卡在哪一步及受影响页，不自动加开检查。若本轮已通过 `office_render` / Read 对当前保存版本完成直看，但仅因漏写或写错结构化 `<ppt_g4>` 标签（或仅缺部分页）被拦截，宿主会触发有界 1 次同轮恢复以补齐验收，并保留完整答复与成果卡片。

- **PPT 预检直接返回成品路径** — 保存后可在同一次预检中拿到本次导出的文件，不用反复查找；生成文件不再声明不存在的幻灯片母版。Office 校验与验收要求不变。

- **PPT 制作指南明确版式和导出位置** — 直接说明文字和表格的预检规则及成品路径，修正 OfficeCLI 读回命令的参数顺序；计时包含由 deck-cli 启动的截图。校验与验收要求不变。

- **安装包内置 Git 与 Python** — Windows / macOS 安装包完整内置 Git 2.56 与 CPython 3.12，开箱即可离线使用 `git`、`python3` 和 `uv run`，无需系统已安装 Git、Python 或 Xcode 命令行工具，也不会在首次使用时再下载。Agent 终端、MCP stdio 与隔离工作区优先走内置副本；主进程 pip 写入用户数据目录，隔离沙箱把 pip 写入私有 HOME，避免泄漏。Linux x64 无头服务端同样打包这些运行时。可用 `CRAFT_PREFER_SYSTEM_GIT=1` / `CRAFT_PREFER_SYSTEM_PYTHON=1` 改用系统安装。

- **Office 首页 Word 网格只展示内容案例** — 七款自动套用的「文档样式」模板（设计报告、实验分析、投资备忘录、法律备忘录、简约信笺、战略备忘录、系统设计）不再出现在新建 Office 卡片中；普通聊天写 Word 时仍按用途自动选择这些样式。

- **分离成品与临时文件** — 未选择项目目录时，最终文件默认交付到会话 outputs/；data/ 仅存放中间文件。Word 模板工具拒绝向会话临时目录写入成品，避免文件存在却不显示产物卡片。

- **修复展开工具记录后的大片空白** — 长工作链重新展开时重新绑定视口测量，收起时清理旧订阅；容器尺寸变化后同步可见记录，避免旧的尾部占位高度把内容推到屏幕底部。保留手动滚动与流式追加行为。

- **Excel 重算不再自动弹窗** — 默认使用无界面的 OfficeCLI 与公式求值器，不再因为检测到已安装 Excel 就通过 AppleScript/COM 打开临时工作簿。原生 Excel 重算仅保留宿主显式启用入口；不支持的公式明确报错，不用旧缓存冒充成功。

- **普通聊天自动应用 Word 样式** — 新增设计报告、实验分析、投资备忘录、法律备忘录、简约信笺、战略备忘录和系统设计七款中文模板；按交付目的自动选择，用户指定模板优先，局部修改保留原风格。模板写入复用字体、配色、表格和页脚，阻止遗留占位符；检查结果按成品和模板指纹复用，避免重复校验、截图和模型复审。

- **Word 原文检查随任务保留** — 原样转换可在准备模板时绑定原文和版本，失败重试漏传参数也不会跳过完整性检查；原文变化需要重新准备。成功写入返回检查范围、段落和表格统计，相同计划与未变化文件复用检查结果；原文与输出路径错误分别说明修正方式，原文支持当前会话数据目录。

- **Word 制作流程去重** — 统一聊天入口、业务技能与 OfficeCLI Word 指南，新建模板和已有文档修改各走一套检查流程。模板工具支持在段落前插入，保存时回读提交文字，并可核对原始文本覆盖；修复页脚序列化标识变化导致的误报，保留实际页脚文字、字段和样式保护。

- **Word / Excel 默认快速交付** — 普通聊天和无模板 Office 模式统一使用精简制作指南，批量保存、必要校验后交付；不再默认截图、多模型视觉复审或全文件反复抛光。局部修改只检查受影响范围，保留 Excel 重算、关键结果核对与文件有效性检查。旧 Office 会话会更新过期指南；未解决的公式错误不再因关键单元格检查通过而被放行；修复 Excel 保存共享公式后双读失败或缓存写回丢失公式标记的问题。

- **SuperGrok / X Premium 登录** — xAI 连接新增官方设备 OAuth 登录，可直接使用 SuperGrok 或 X Premium 订阅；令牌在主进程安全保存并按到期时间刷新，API Key 登录方式继续保留。

- **Fast 按连接能力显示** — 模型选择器仅在当前连接的认证、模型、官方端点和传输协议支持 Fast 时显示开关及费用提示；自定义网关或协议不匹配时隐藏整块入口，运行时也不发送不适用的 `service_tier` 参数。

- **OfficeCLI 升级至 1.0.160** — 更新受管 OfficeCLI 的六平台版本锁定、校验和及随包指南，batch / help 支持上游新增的 `--compact` 参数；继续禁用运行时自更新。升级资源沿用 PR #701 的标准快照。

- **PPT 用用户图片配图** — Selection 不生成图片。对话里附了图片时，选有图片位的页面，图片保持原比例完整放进去，不裁切、不拉伸，多出的地方留白；没附图片时只用没有图片位的页面，成稿里不留空框和模板样例照片。模板和结构版式的图片位页码记在 catalog 的 `pictureSlotPages`。去掉了没有界面的生图配置文件入口。#741 已关闭。
- **PPT 行内强调与图表兼容** — 模板里并排拆开的加粗词在导出时合成同一段文字，PowerPoint 里不再出现「31% —」这类多余空隙或词语挤叠；`runs` 在所有版本的 deck 里都能用。原生图表按 Office 规范顺序写出，校验不再报错。预检新增文字换行后互相压住的提示；提案模板第 2 页的橙色说明移到正文下方。
- **PPT 模板全部通过 Office 校验** — 带镂空的图标不再写入 PowerPoint 不认识的 `fill="evenOdd"`，渐变填充加阴影的形状不再把描边写到阴影后面，所有内置模板导出后 OfficeCLI 校验 0 错误。横向条形图的「名称 数值」标注不再折行压到下一根条上。修了三处模板压字：咨询决策第 7 页页脚、学术研究第 3 页页脚、色彩工作坊第 6 页的比值。受影响模板的预览图已重新生成。

- **办公计算与公文覆盖** — 纪要校验、SaaS 指标、Quick Ratio、单位经济、数据体检和信息图改为会话工具 `office_business`，安装后的应用不再依赖仓库路径，也不调用 Python。公文写作补上六个参数、事务文种、六维质检、安全分级和标点数字口径，仍是 Selection 自写，不搬无许可原文。（#717）

- **个人办公文档** — Word / Excel 增加合同、简历与求职信、报价单、家庭预算、对账单、项目计划、申请表、邀请函、目标考核、产品需求和英文商务信。说出用途就会载入对应写法；案例卡片用中文标题，样例里的事实不会直接套用。公文写作补齐十五个文种和版式自检。（#728）

- **Office 案例封面与入口图标** — Word 案例卡片用文档首页缩略图，Excel 案例卡片用首个工作表缩略图，比例和圆角与 PPT 封面一致。侧栏 Office 入口改为同时表示文档、表格和幻灯片的线性图标。封面是提交进仓库的静态图，打开页面时不再渲染文档。

- **Excel 案例与业务技能** — 搬入年度经营、青岚港和荧光酶三个案例，以及 SaaS 指标、数据体检和信息图技能。计算用 Bun，交付前重算并核对；图表优先用 OfficeCLI 原生图表。Issue #712。

- **外来 PPTX 导入为可编辑工程** — 上传的 PPTX 可以导入成 deck.json：能映射的对象继续按页改版式、换主题；暂时写不进工程的对象按原位置保留并标成不可编辑。原件和模板不会被覆盖。预览仍等渲染路径确定后再接。Issue #713。

- **Word 案例与业务技能** — 接入会议纪要、咖啡市场调研、公司研报和政府通知四份案例，以及会议纪要、工作汇报、研究写作三份许可技能。公文写作由 Selection 自写，对齐文种、版式和待补充规则，不复用无许可原文。纪要结构校验改为 Bun 命令。政府通知样例按确认原样收入。（#710）

- **PPT 局部修订闭环** — 实时导出也先做 deck 检查，失败保留上次可用文件；支持受影响页截图与局部 G4，允许连续同版式并补充叙事组合指引。Issue #685。

- **PPT 跟进修订路由** — 已有工程的跟进消息使用独立修订上下文，不再重复注入新建指令；明确文字/数据定点编辑、deck 版式修订与显式整套换风格的边界。Issue #684。

- **Office 业务案例** — 新增会议纪要、工作通知和执行台账指引，采用模板副本与段落/单元格定点修改，保留页眉页脚、样式和公式；继续使用 OfficeCLI。（#688）

- **Consistent session modes** — Conversations created by external clients now publish their actual mode to every window, avoiding a PRO task appearing under a NORM header. Genuine NORM sessions continue to reject delegation. Issue #466.

- **Original-source navigation** — PRO research can freeze successfully fetched web originals and locate native PDF pages, Word paragraphs, Excel cells and PowerPoint slides by content version. Directory indexes remain navigation; only successfully returned original ranges count as read receipts. Existing Office/PDF Skills retain their full workflow. Issues #460 and #464.

- **Authorized project history** — Projects can explicitly enable PRO history search with exact message/version expansion and native compaction lineage. Changed or deleted history is invalidated; fresh conversations do not automatically inherit other chats, and sibling execution contexts remain isolated. Issue #471.

- **Plan explanation and history replay** — The existing workbench adds task, data, control, actor and research views, static preflight, revision impact and read-only event history. Replay uses frozen revisions without dispatching models or applying changes. Issue #465.

- **Coordinator-first task help** — A blocked worker records its problem, attempted steps and needed decision, yields only its task slot, then continues the same execution after the root replies. Replies retain the current authority; Stop and restart retire lost waiting instances while preserving history. Issue #449.

- **Research corrections** — Append-only errata invalidate exact claim/source versions, dependent reasoning and historical reports until independently reviewed corrections are available. Frozen handovers disclose later associated corrections without rewriting their snapshots. Part of #449.

- **Research source bundles** — Deep Research records successful original Read ranges with exact source and execution versions, and separates cited, uncited, unresolved and unrecorded material. New research plans require the author and independent reviewer to read the cited ranges themselves; compatible successors preserve verified history. Part of #449.

- **PRO chat planning** — Complex goals can create one canonical plan on the current PRO conversation and start asynchronously within its existing authorization. Stable creation and start requests prevent duplicate plans and runs; saving in the editor remains separate from execution.

- **Reliable task recovery** — Context admission checks cover subsequent tool-loop requests, and execution checkpoints retain confirmed progress. Restart recovery verifies execution ownership, permissions and tool receipts before continuing; uncertain writes pause with details in the existing error panel.

- **Traceable revisions and collaboration** — Body feedback keeps its source, result and history. New writing tasks use isolated candidates, validation and runtime integration, preserving project edits and surfacing conflicts in the existing collaboration details.

- **Smart Approval replaces Ask to Edit** — The middle permission mode (智能审批, with a new shield icon) now asks only when an action is risky. Edits inside the working directory and session folder, read-only commands, and routine development commands (tests, builds, lint, formatting, `git add`/`commit`/`fetch`, `mkdir`) run without a prompt. Writes outside the working directory, sensitive files (`.env`, keys, credentials, `.git` internals), deleting or irreversible commands (`rm`, `git push`/`reset`), installs, `sudo` and external side effects (network uploads, MCP and API mutations) still ask, as does anything that cannot be classified. A home-directory or root working directory is never treated as trusted, and symlinks cannot escape it. "Always allow" now actually remembers the approval for the rest of the session, scoped to the exact command, directory or tool rather than a whole tool type. The internal mode id stays `ask`, so saved sessions and settings keep working.

- **Full Takeover risk warning** — Switching a workspace into Full Takeover now shows a confirmation that explains the reduced prompts and requires ticking "I understand the risk" before the mode is enabled. The acknowledgement is stored per workspace, so later switches in that workspace go through silently; other workspaces ask once. Approving a plan now elevates Explore to Smart Approval instead of silently enabling Full Takeover.

## Improvements

- **GitHub 署名为 Selection** — 新提交的 `Co-Authored-By` 使用 Selection 显示名和 github.com/selection-agent 的隐私邮箱 `353631792+selection-agent@users.noreply.github.com`，不再使用会显示为 Craft Agents Bot 的 `agents-noreply@craft.do`。生成提示同时覆盖 commit trailer 与 PR/issue/评论正文。已有提交和已发布的 GitHub 正文不会自动改写。

- **Word 案例「做同款」少绕路** — 选中带原生样例的 Word 案例时，只注入精简模板指南，默认走 `office_template` → 一次 `office_template_write` → 交付，不再把完整 OfficeCLI 技能和截图环当成必做。没有原生样例的 Selection 样例会标明按配方生成，行为不变。宿主 7 项版式守卫和 `needs_revision` 仍生效。

- **Windows sub-agent 可执行 Python 与 OfficeCLI** — 为隔离工作区补上 Windows 受限令牌执行层，普通 sub-agent 现在可以在候选目录中运行 Python、OfficeCLI 和项目检查；写入、删除与 `.git` 修改仍限制在授权范围内，不再因为缺少原生 Shell 而直接拦截所有命令。

- **长任务执行状态与恢复** — Bash 输出按快照更新，命令返回后显示结果处理阶段，大输出保留原文并提供有限预览，省去默认模型摘要等待；工具参数生成期间显示真实活动。异常回包和停止会收束等待，未确认的操作保留为未知。PPT 连续保存合并导出，始终更新同一份文件，失败保留上一份有效产物。#759–#765。

- **优先使用供应商原生搜索信源** — OpenAI、ChatGPT OAuth、Anthropic、DeepSeek、Google 与 Kimi 连接会优先调用各自官方搜索能力并保留来源链接，失败时再回退 AnySearch；自定义端点、订阅型 OAuth 与其他供应商的凭据不会跨端点发送。停止回答会同时取消搜索，不会在取消后继续回退或产生额外调用。

- **Excel 预览里的图表位置** — 浮动图表按它在 Excel 里覆盖的单元格摆放和缩放，盖住的格子与 Excel 一致；行被中文撑高时图表跟着变高。协同面板刷新后，模型截图看到的也是最新的表格。

- **PPT 模板选择器收束** — 默认只留六套：理性简报、数据简报、战略备忘、经营复盘、工程蓝图、课程培训。其余收进折叠的「更多模板」，理性简报可换五套配色，重复卡片不再出现，归档成稿移出安装包。自定义页可以上传 PPTX 或 deck.json。后加的 DSH 卡片封面已按整页预览重做，中文不再是空框。

- **模板与按页修订** — PPT 模板库补齐 11 套中英文 DSH 模板及逐页预览；成果文件可按页描述修改，或直接选择结构诊断问题修复，保留其余页与主题。（#686）

- **先理解外来演示稿** — 编辑已有 PPTX 前先读取逐页结构摘要、定位原对象并核验文件版本，减少误改与无必要重建；摘要明确保真边界，不代表更换编辑器。（#687）

- **Max 思考强度与 Fast** — 桌面模型菜单和紧凑选择器共用思考强度滑轨；仅 Max 显示圆角方格 WebGL 点燃、拖尾与辉光，其他档位保持普通轨道。方格轮廓在辉光合成后重新裁切，减少动态效果时显示静态画面，离开 Max 或关闭菜单即释放渲染资源。保留 GPT OAuth Fast 的独立会话持久化，并补齐 #681 的闪电开关、忙碌和不支持状态；Fast 不改变思考强度。

- **PPT 中途附件** — PPT 会话生成之后仍可从输入栏附加图片和文件，也可以粘贴截图，或把文件拖到已打开的 Office 预览上。没有选中元素时，附件按普通对话保存进会话并交给模型。已经选中元素时会说明定向修改不能同时带附件，而不是静默禁用。Fixes #669.

- **开发启动与加载布局** — 修复 Vite 冷启动把共享 debug 工具中的主进程日志 transport 扫进 renderer、导致 `https` 预构建报错的问题；主进程继续接收文件日志。启动 HTML 在业务脚本和 CSS 加载前约束根容器，消除初始 loading 页的意外页面滚动条，消息与模板详情仍保留内部滚动。增加真实冷预构建和完整 NORM/PPT 导航回归。

- **PPT 输入栏** — 独立 PPT 模式隐藏重复的 PPT 和 PRO 标签，恢复数据源与工作目录入口。选择会用于实际生成，目录可清除；独立会话发送后的新草稿不再沿用上一会话的数据源和目录，项目会话仍使用原绑定目录。

- **PPT 与 Office 协同布局** — PPT 模式打开 Office 协同后会先收起中间的历史列表，同一窗口里手动展开或收起后不再被自动改回去，关闭面板时只恢复那一次自动收起。聊天列至少保留约 560px，Office 面板的默认宽度和拖拽都不能把它挤得更窄；输入栏放不下时按钮换行。右侧预览在文档排完和列宽变化之后按页宽重算，不会停在放大裁切的画面上。换配色和换风格从 0 页计进度。Fixes #655.

- **PPT 进度并入成果文件** — 聊天列不再单独放一张带封面和缩略图的 PPT 卡片。pptx 是成果文件卡里的一行，样式与 docx、xlsx 相同。生成时副标题显示当前页，行底有一条 2px 进度线，行尾可以停止。完成后副标题显示全部通过，或用一行状态写出需留意的页。换风格重排、换配色和打开方式收进行尾菜单，不再逐页列出检查结果。换风格和换配色仍可对比封面。右侧 Office 协同面板的标题栏不变。Fixes #661.

- **PPT 外部图表技能** — 图表默认是原生可编辑图表。只有用户在需求里明确点名已安装的图表技能（例如「用 lieflat-charts 画图」）时，才会调用该技能：套用模板主题色，插入 SVG 或高清 PNG，并把原始数据写入备注。技能缺失、失败或超时时改回原生图表，并在侧窗提示。没有点名时不会调用，也不会询问。应用只检测本机已安装的图表技能，不打包这些技能。Part of #628.

- **PPT 论证版式与真实模板预览** — 声明式页面现在可以直接调用 14 类论证版式（结论、证据树、矩阵、瀑布、趋势、计分、甘特、架构、对照、漏斗、流程、时间线、收束、取舍），并导出跟随模板主题的面积、散点、气泡、雷达、柱线组合、堆积和百分比堆积图。图表在 960×540 上拉开字号：页标题约 26pt，类别轴 13pt，左右数值轴刻度都是 12pt 且比辅助色更深，图例和数据标注 12pt；数值轴最大值和步长取整。柱、条、瀑布、饼和圆环标出数值，折线和面积只标高低点，饼和圆环用引出线。柱线组合的折线点落在柱心，端点数值留在图内。轴线用主题浅灰，默认不再铺网格。瀑布图分成起点、增减和合计，增减用颜色和正负号区分。自定义模板库会逐页保存原 PPTX 的画面；渲染不可用时仍保留原来的几何草图。Part of #628.

- **PPT 声明式页面** — 新建或整套重设计演示文稿时，先写可预检的页面描述，再导出可编辑的 PPTX。随附五套改编自 DSH Desktop v0.2.21 的参考风格（中英各 12 页），ppt-master 的七套版式、十四套风格说明、十二套自有色彩主题，以及 ppt-master-examples 里全部 70 套官方成稿。其中 9 套保留来源中的商标与官方标识，只作参考模板；Selection 本体仍为 Apache-2.0，并按非商业用途提供，纳入这些页面不授予商标权利。成稿保留文字、形状、路径、渐变和图片，画布覆盖 16:9、4:3、A4、方形、竖版和横幅。16:9 仍是 960×540 pt。预检不过就不写出文件。局部修改仍走原来的 OfficeCLI 路径。Refs #631，并取代尚未发布的三套配方版式（#626）。

- **Independent premise review and research stages** — New research plans record conditions that could overturn important conclusions, independent premise critiques and explicit decisions for alternative-premise candidates. Fact repairs remain on their original line; local reports can complete while unrelated lines continue. Stage readiness follows current evidence, review and issue disposition, independently of worker completion. Older records explicitly show missing judgment history. Issue #449.

- **Fair model request concurrency** — Conversations, coordinators, workers and utility calls now share host-owned request slots by provider account and endpoint. Queues rotate between runs, release slots during rate-limit backoff, honor Retry-After, and adapt concurrency after throttling. Waiting time is excluded from the active request timeout; cancellation returns queued and active slots. Codex uses its supported SSE transport so requests participate in the same accounting.

- **Compact artifact history** — File changes requested in chat are recorded automatically. Version history shows version numbers, short identifiers, summaries and previews, without a separate edit form or explanatory paragraphs. Existing primary files retain their own history when alternative recovery paths refer to another file.

- **Interactive HTML artifacts** — HTML files and `html-preview` entries now open in the built-in browser with working scripts, animation and relative assets. Generated pages use temporary isolated browser sessions. The previous HTML iframe preview and its custom zoom controls are removed. Version previews open the selected document snapshot; separate resource files are not archived.

- **Safer Office document edits** — Bundled OfficeCLI is updated to v1.0.157 with matching official guides and Windows runtime verification, including upstream PowerPoint fixes for centered title inheritance, hidden shapes and master decoration layering. After a warned or failed write, the agent checks for partial changes before retrying so it does not duplicate document content. PRs #417, #477 and #492.

- **Simpler settings** — The Input page, spell check, send-key choice, and project color highlight are removed. Connection icons are now labeled provider icons, and an empty default-sources section uses the same settings card as the other rows. Advanced settings store an optional AnySearch API key locally without showing the saved value. PRO now provides orchestration in standard builds, with an explicit build override for disabling it. Fixes #413.

- **Document previews** — HTML and Markdown inline cards show file identity and clear boundaries; full content opens in a scrollable preview dialog without expanding the conversation. Keyboard focus returns to the opener after closing. Fixes #409.

- **Interactive tables by default** — Tabular answers and comparisons prefer the built-in datatable renderer, including small datasets. Spreadsheet export and explicitly requested Markdown output remain available.

- **Stable reference sources** — Numbered, emphasized, bare-URL and reference-style citations no longer flash in streaming replies. Known sources reserve their footer space so completion does not resize the answer card.

- **Leaner agent context** — Rendering guides load on demand, duplicate Pi tool aliases are omitted from model requests while remaining executable, and context usage distinguishes estimated skill catalogs from loaded content. Swarm delegation follows one session policy.

- **Natural document writing** — Prose drafting and revision can load a built-in writing skill to reduce formulaic language while preserving facts, citations, and the requested voice. Explicitly selecting the bundled `natural-writing` supplies its instructions for the whole turn, including context compaction. Ordinary chat, code, verbatim quotes or translation, and formatting-only tasks do not automatically load its body.

- **Humanizer skills** — `natural-writing` now carries the full Humanizer-zh guide for Chinese prose and keeps that directory id. English blogs, docs, replies, and pull-request text use `humanizer`. English papers, theses, rebuttals, and grant proposals use `academic-humanizer`. Academic Word layout stays with the OfficeCLI academic-paper guide. Issue #624.

- **App icon** — Windows and macOS now use the macOS 27 Liquid Glass conversion of the Selection swan (live `.icon` on recent macOS, flattened PNG/ICO/ICNS elsewhere).

- **Edit popover stays on blur** — Clicking outside the skill / MCP / automation edit window unfocuses it instead of dismissing it. Only the title-bar close control (or leaving after a legacy send) closes the window. Fixes #384.

- **Edit popover edge resize** — The corner grip is gone. Drag the right edge, bottom edge, or bottom-right corner to resize; the top-left stays pinned and the Radix box no longer recenters on release. Fixes #385.

- **Settings header chrome** — Settings windows no longer show a leftover more (`...`) button whose only action was “Open in new window.” The unused `HeaderMenu` control is removed; Skills, Sources, and session menus keep their own open-in-new-window actions. Fixes #380.

- **Context usage ring** — Token usage now lives on a send-adjacent ring and a composition card (percent full, estimated categories Selection can measure, cache hit rate). The model picker footer, info-panel usage block, and click-to-compact percent badge are gone; manual compact is still `/compact`. Fixes #368.

- **User message copy** — Sent user bubbles keep a time and copy control under the bubble, so the icon no longer covers the text. Copy still uses the visible plain-text body (not hidden context or attachments). Fixes #372.

- **Progress evaluation chrome** — The chat transcript no longer shows the progress-evaluation status, token usage, or per-task enable checkbox. A continue link still appears if a task is actually paused.

- **Simplified automations** — Removed Agent Events and their runtime actions, tool decisions, and report-back support. Existing retired rules are ignored, imports cannot recreate them, and queued retries for inactive rules are discarded. Scheduled and app-event automations remain available. Fixes #371.

- **Unified work-chain header** — Thinking and numbered steps share one title row and enter or leave on the same height curve as the processing indicator. The collapsed title no longer appends an error count, and the chevron stays in document flow so the rounded chrome does not clip it. Fixes #405.

## Bug Fixes

- **PPT 视觉验收同轮恢复与 `_displayName` 工具误调自愈** — 在 `office_render` 提示、`<session_state>` 与 PPT 技能入口中显式透出 `<ppt_g4>` 验收标签格式，实时流式阶段过滤该隐藏标签避免外泄，并在中间消息或有界 1 次同轮恢复中自动消费与承接未改清洁页（已知缺陷页严格排除）；`office_render` 同步兼容 `intent` 等 UI 元数据字段。同时修复部分模型/网关反复误将 `_displayName` 当成工具名调用的问题，按 `(端点, 模型)` 运行时自愈并补全 SSE 延迟函数名分片处理。（#852）

- **旧版 Word 和长篇资料读取更稳定** — 直接读取 Word 97–2003 文档的正文，续读复用同一文件版本的提取结果。长篇 DOCX 可按段落定位原文，正文索引只解压所需内容。Windows 命令显示已用时间和执行时限，旧版 Word 提取超时后结束子进程并返回明确错误。（`ede3f8b97`）

- **PPT 局部编辑保留未改页的验收结果** — 最终保存稿重新截图后，只有截图与先前一致且没有遗留问题的页才可沿用视觉验收；OfficeCLI 重写文件结构不再让这些页误报缺失。

- **PPT 截图输出截断不再误拦截交付** — 无界面截图将验收绑定信息另存到会话，工具输出即使被截短也不会丢失；最终保存版本和截图仍须通过指纹校验。

- **内置技能按需调用** — 应用随包技能不再显示在技能管理页、slash 命令和其他用户选择列表中；模型目录、自然语言路由与 Office 案例的按需注入保持可用。

- **PPT 导出结构校验** — 修正备注母版列表的 OOXML 顺序，保留备注、母版和页面关系，避免生成的演示稿在 OfficeCLI 校验时报告结构错误。Issue #689。

- **Office 整合修复** — 跟进修改不再用输入框残留参数回退已选风格或配色；打开已有 PPTX 时不再注入新建指令，按页文字修改保留 OfficeCLI 定点路径。补齐模板来源、完整 MIT/Apache 许可与随包 NOTICE，保留 Max WebGL 与独立 Fast 行为。（#698）

- **PPT 视觉检查跟随读图能力** — 会话状态写明当前模型能否看图。能看图时，幻灯片截图用 Read 或带图片的 `call_llm`。不能看图时沿用原来的图像能力提示，G4 停在未通过，不再静默改走 OCR 或名为 “OCR New Pages” 的步骤。Fixes #671.

- **Office 选区胶囊重新可见** — 在右侧预览里选中 Word、Excel 或 PowerPoint 元素后，底部再次显示「已选 N / 256」。实时预览把文档画在更高的层上，把这颗胶囊盖住了；现在胶囊浮在文档之上。取消选择后数量回到 0，超过 256 个仍标红并警告。点击幻灯片仍只描边，不会把铺底形状抬到文字上面。Fixes #667.

- **Office 协同点击幻灯片不再清空该页** — 在右侧预览里点中一整页时，页面和缩略图保持原样。选中只画描边，不再把铺底的形状抬到文字上面。点击也不会改写磁盘上的 pptx。Fixes #662.

- **OAuth callback pages use the Selection swan** — After ChatGPT, Google, Slack, Microsoft, MCP, and WebUI authorization, the local success and error pages still showed the Craft pixel logo. Those pages now use the Selection swan for the logo and favicon. The label under the swan reads Selection in the bundled CATHALIE face, and the browser tab title says Selection.

- **Faster mode switching** — Switching between NORM and PRO opens the selected mode's new-conversation composer instead of restoring its last conversation. Each mode keeps its own draft and input settings. Content cross-fades in 150 ms without large-area blur; navigation cancellation, reduced-motion support and older-runtime fallback remain available.

- **Virtualized long conversations** — Messages load on first approach to the viewport. Already loaded content keeps its DOM and component state throughout the conversation; offscreen content skips layout and paint. Switching conversations releases the previous cache. Measured row heights preserve the full scrollbar and reading position. Search, conversation records and annotation jumps retain full-history indexing. Returning to the bottom resumes streaming follow. Unchanged reply Markdown is memoized; restored history skips paragraph reveal scans, empty annotation updates and repeated outline text parsing.

- **Session-scoped Office discovery** — The Office collaboration shortcut scans only the conversation's selected working directory and its own session files, including uploads and delivered documents. Unrelated application-workspace files and other conversations no longer enable the shortcut. Private drafts and QA copies remain excluded, even when the selected directory contains application storage.

- **Office collaboration shortcut** — An animated button beside Session Files appears when editable Office files are found in the workspace or current project. It lists available files as cards in the right sidebar, even for a single file; clicking a card opens its preview. Cards vertically center their file icons beside names bounded to 24 Unicode characters and two lines. Card titles omit Office extensions; icons identify the document type. A single path row below truncates with an ellipsis. A small copy icon at the end of that row copies the complete path without opening the document; hover hints retain the full path. Closing dismisses the description tooltip without reopening it on restored focus. It marks the expanded preview with the theme accent and a checkmark. Discovery excludes private drafts and respects the session host and workspace permissions; reduced-motion preferences are supported. Each workspace and conversation remembers whether the sidebar is open, its current file, and its reading position across navigation and app restarts. Up to five previews per host stay warm for six idle hours. Session switches retain the page and reading position while background polling pauses; returning reauthorizes the file and reuses unchanged previews. Idle previews are evicted first at capacity; explicit close releases the process, and changed or expired previews are rebuilt with cleared selections. The preview uses the same framed region, spacing and spring fade as reference sources, including compact layouts. Its opening animation clips only horizontal overflow, preserving the top shadow and panel outline above the title-bar layer; exiting keeps the visible snapshot until the animation finishes and reduced-motion preferences apply immediately. File switching sits beside a bounded filename with its own icon. Initial loading shows a centered document skeleton with gentle motion; resuming a cached preview keeps the document visible with a compact loading pill. Reduced-motion preferences stop the loading animation. Edits in progress use a centered floating status pill with a working animation and temporarily unavailable hint. A bottom pill shows only the selection count and 256-element limit; oversized selections warn in a dialog and cannot submit stale targets.
- **Office interactive revisions** — Selecting elements is optional: with the preview open, ordinary questions and whole-document requests carry the current file as context. Selected elements still use targeted revisions. Candidate edits are saved before each isolated Shell call finishes. Progress and delivery share one run identity, so completed revisions no longer leave a thinking indicator or repeat the child task's final report in progress bubbles. The full Markdown reply is delivered after publication; version-history titles are limited to 30 characters and wrap in full without ellipses. Older automatically truncated replies recover their saved revision text when reopening the chat. Version history retains the change summary.

- **Research source acquisition** — Source-backed plans index native documents before freezing their extracted versions; PDF bytes cannot be mistaken for plain text. Authors and independent reviewers still need their own original read receipts, and a late index never rewrites frozen history. Issue #474.

- **History replay entry** — Opening the latest durable frame accepts the JSON transport's empty cursor while retaining validation for invalid numeric cursors. Inspection remains read-only and never restarts models. Issue #474.

- **Isolated document reads** — Task workers can index and read originals in their host-authorized source directory while keeping Shell and file writes inside their isolated candidate directory. Native page, paragraph, cell and slide receipts remain version-bound. Issue #474.

- **Live work previews** — Collapsed work headers follow the latest actual activity instead of a pending downstream task whose status arrived later.

- **Async research progress** — Start acknowledgments keep their lightweight transcript style while waiting for the coordinator, verifying or repairing. Their dashed speech icon aligns with the work-chain icon column; final-answer actions appear only on completed answers, which retain their normal cards and controls.

- **Internal tool snapshots** — Long tool-response snapshots stay in session scratch storage and no longer appear as delivered TXT files in the conversation.

- **Coordinator checkpoint progress** — Actual model output and tool progress renew the coordinator inactivity lease. Accepted decisions yield to the next host checkpoint, and fresh PRO roots can answer worker help requests without restarting the conversation. Issue #466.

- **Original failed-node recovery** — Coordinators can explicitly retry the original failed nodes after workers settle, then correct their pending definitions at the next checkpoint. Unrelated successes and failure history are preserved; replacement work cannot silently erase an original failure. Issue #466.

- **Coordinator help replies** — PRO workflow roots retain the structured help tool when a worker yields for guidance, and interrupted host-owned help waits can recover safely. Exact-premise rejections identify the differing entry so a worker can correct its submission without changing frozen research criteria.

- **Help restart recovery** — Lost worker help waits now use normal retry safety checks and a fresh execution attempt, preserving completed sibling results and retiring late replies. They no longer try to resume a progress checkpoint that was never created.

- **Stable project history versions** — Re-saving an unchanged message with a different JSON field order no longer invalidates its history reference. Content, role and original identity changes still require a new search.

- **Compact coordinator checkpoints** — Research checkpoints and final verification carry current claim versions, review status and unresolved limits while referring to canonical receipts on demand. Repeated read histories no longer overwhelm the parent context; complete receipts remain available for independent verification.

- **Cancelled plan nodes** — Coordinator removal of pending work now retires its execution state along with the canonical node, so an obsolete node cannot block final verification. Unresolved live failures remain blocking.

- **Indexed research snapshots** — Research plans can use the text snapshot returned by document navigation directly while retaining original-file versions and native page/cell locations. Changed originals and corrupt snapshots remain unavailable. Issues #460 and #464.

- **Chat composer with run history** — Long reports and task progress no longer push the composer below the window; its model and send controls remain visible.

- **Independent review and verified context** — Verify and judge nodes always start a fresh context. Actor reuse requires a completed execution, known outcomes, matching model and authorization, and unchanged inputs. A confirmed native write cannot conceal an intervening external file change.

- **Upstream service failures** — Proxy 500/502/503/504 responses mentioning authentication are classified as service errors, avoiding a misleading API-key refresh and preserving the recorded task state.

- **Conversation navigation previews** — Hover previews on the left conversation rail now keep only one visual line of the user message, add an ellipsis when it overflows, and preserve the gray response summary. Fixes #397.

- **User copy icon fade** — The checkmark and copy glyph on a sent user bubble now cross-fade in one 200 ms ease-in-out, instead of two clipped opacity swaps. Fixes #386.

- **Edit popover resize drift** — Dragging the skill/MCP edit window handle now grows only the right and bottom edges. The top-left stays pinned, and the handle is larger and higher-contrast. Fixes #382.

- **Context usage ring missing after a turn** — The send-adjacent ring now falls back to the last turn's occupancy when a later empty usage event zeros the live counter, so a finished session still shows context used. Fixes a regression against #368.

- **Diagram HTML delivery hang** — When a model writes an architecture HTML file and calls `submit_answer` in the same turn, the host now waits for the file write to finish and then accepts delivery instead of rejecting with “call submit_answer alone” and looping. Large HTML/SVG answers should submit a short Markdown link to the saved file. A model call that is still emitting thinking or text is no longer paused at a 10-minute wall-clock limit; only a silent idle stream still expires. Fixes #361, #363.

- **Windows caption button overlap** — Preview headers, the fused top bar, workspace-creation chrome, onboarding/reauth/workspace-picker drag regions, and the connection-setup close control now share one overlay-caption inset so in-app close and zoom controls stay clear of the native min/max/close buttons. Fixes #356, #359.

- **Broken chat images** — Markdown `![]()` images now keep local, `file:`, and `data:` sources and load them as data URLs instead of being stripped or fetched as web paths. A bare `image-preview` JSON spec without fences is promoted into the existing preview renderer so screenshots show as images instead of a code block. Missing or unreadable files show an explicit error. Fixes #358.

- **Automation creation context isolation** — Scheduled, app-event, and agent-event creation dialogs now use separate category contexts and titles. Unfinished drafts remain resumable, new automation requests no longer inherit completed creation conversations, and detail edits target the selected rule ID. Fixes #362.

- **Live answer stays on the card** — Unclassified streaming tokens grow on the main reply instead of being marked as commentary and replayed after `submit_answer`. Finished text is classified only by protocol fields, and a whitespace-only thought keeps the live header identity until the first tool joins. Fixes #404.

- **Ordinary chat folder controls** — Open the system folder picker directly and clear a selected working folder with a borderless close button. Hover and keyboard focus fade only the folder name; touch keeps the action visible. Project folder bindings remain fixed.

- **Sharper PPT template previews** — Template details now render vector pages at the display's pixel density while keeping gallery thumbnails small. Distant pages unload as you scroll, preview memory has a fixed budget, and imported templates render detail pages from the original PPTX on demand.



- **Word 模板状态与路径修正** — 模板返回段落样式 ID 和明确的写入完成状态；修复 macOS 工作目录使用 /tmp 等系统路径别名时被误判为工作区外的问题，仍拒绝工作区内的子目录符号链接。

- **父级入口显示会话未读提醒** — 普通会话、项目子项和项目列表行聚合已结束会话的未读状态；标记不依赖悬停，查看对应会话后消失，排除运行中、隐藏与归档会话。各项目入口复用会话列表动画显示运行中状态，项目总栏不显示未读圆点。
