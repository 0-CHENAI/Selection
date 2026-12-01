# 逐页视觉检查

`deck_check` 处理越界、重叠、容量、对比度、孤字、字面量换行、瀑布不轧平、中文误用 `$latin`，以及图表数据、图表颜色、图片槽比例、裁剪、远程图片和丢失素材。连续三页同一版式、封面焦点、文字可能被图表挡住，只给提醒，不拦截导出。它不判断疏密、图表是否像默认表格、连线有没有接到该接的节点，也不判断这页是否真的在论证。

### G4 检查范围（O2）

新稿、整套换皮或没有有效既往视觉证据时检查全部页。局部文字/单页/指定页版式修订，用最终保存稿重新截图全部页（CLI 用 `--pages N`，不要加 `--only-pages`）；仅对受影响页以及没有可沿用证据的页做原生读图。宿主只沿用新旧截图字节一致、且此前没有问题的页；未重截、截图不同或曾有问题的页必须重新原生读图。记录页码、修改内容和沿用的未改页证据。主题/字体等全局修改检查全部页；页序重排检查受影响的叙事顺序与页面。无法证明未改页未受影响时扩大到全量。

生成或改完之后，用 `office_render` 渲染已经导出的 PPTX（与 Office 协同面板同一套页面；需要时分批获取全部页），或用 `deck-cli.mjs screenshot <pptx> --out <dataFolderPath>/slides --pages N`。整项任务最多 3 轮：首次加上至多两次复查。对检查范围内的 PNG 原生读图，不要 OCR；供指纹对比的其余截图不用发给审查模型。

后文的每轮检查均指本节确定的范围。首次与至多两次修复复查共用原三次上限，不因范围缩小、换会话或换 renderer 而重置；检查后修改使对应页证据失效，不允许复用过期截图宣称通过。

## 按当前模型的读图能力看截图

达到第三轮时停止修改。宿主发出 `<ppt_g4_delivery_check>` 后，对最终保存版本按提示补看缺页，再提交实际结果。这次只读核验可以分批进行。发现缺陷时填写页码和问题。脚本比较像素和哈希不能代替读图。

先看 `<session_state>` 的 `imageInput`，再看 Read 或 `call_llm` 的实际返回。

- `imageInput: enabled`，且读图调用把图片交回了模型：用这个结果做 G4。每一页用 Read 打开截图，或用 `call_llm` 把该 PNG/JPEG/WebP 放进 `attachments`。只写路径、不附图片，不算看过。
- `imageInput: unavailable`，或调用返回 `image_capability_mismatch`：这一页不能做视觉检查。写明 G4 未通过，不要假装看过画面。

两种结果都不要改用 OCR 冒充读图，包括 Swift/Vision（`VNRecognizeTextRequest`）、tesseract，以及名为 `Swift: OCR` 或 `OCR New Pages` 的步骤。`view text`、HTML 和接触表也不能代替看图。

Do not OCR or run a Swift/Vision/tesseract script in place of image input. For slide visual QA, report image_capability_mismatch and leave G4 blocked.

`imageInput: enabled` 时，G4 仍然要打开**检查范围内每一页**的截图，而不是只看接触表。整项任务最多三次：第一次检查，加上最多两次「修改后再看完受影响页面」。更换渲染器或审查者都不重新计数。第三次仍有问题，或根本没有截图：写明页码和阻塞，不能声称可交付。不能读图时不消耗“再看一次”去换 OCR。

交付检查读取结构化结果，不读取设计计划或截图数量。桌面优先直接对最终交付路径使用 `office_render`（需要时分批获取全部页，同修订分批计为同一轮）；命令行使用 `deck-cli.mjs screenshot`（或 `deck-cli.mjs render --screenshot`）记录最终 PPTX 与各页的对应关系，避免先在临时目录看图再拷贝并删除原文件：

- 用 `call_llm` 审查时，在同一次调用设置 `pptReview: {path: "<最终 PPTX 绝对路径>", pages: [1, 2]}`。按页码顺序附上这些页的截图，返回的 `coveredPages`、`verdict` 和 `findings` 会被自动记录，不再另开一轮。
- 自己直接看 `office_render` 图片或用 Read 打开各页截图时，在最终答复末尾附上该次结果，例如 `<ppt_g4>{"path":"/absolute/deck.pptx","coveredPages":[1,2],"verdict":"fail","findings":[{"page":2,"issue":"标题和图表重叠"}]}</ppt_g4>`。只有没有未解决问题时才用 `"verdict":"pass","findings":[]`。这段结果会被交付检查读取，不显示给用户；用过带 `pptReview` 的审查就不要再写一份。若上轮收到 `<ppt_g4_delivery_blocked>` 提示，说明上轮交付已被 G4 门禁拦截，续作时须针对该最终 `.pptx` 补齐验收与结构化结果。

每一页看这些：

- 主张是否一眼能读到，主数字是否够大。
- 标题、正文、来源、页码是否还在风格规定的位置。相邻页可以同一版式，节奏由叙事决定。
- 文本没有挤出形状，也没有为了塞下而缩成说明字。
- 图表的轴、网格和类别能读；瀑布的浮动柱和旁边的数字是同一件事。
- 连线和色条对得上句子。闸门没有被不该跨过去的条挡住。
- 来源还在，示例句和虚构专名已经换成用户材料。
- 封面和收束页用的是这一套自己的构图。发丝网格和 8 pt 以内的圆点是装饰，不应当成挡住正文的线。
- 换成用户句子后，截图里任何文本框的末行都不能只剩一个字（`dsh-course-workshop`、`dsh-engineering-blueprint` 第 3 页的窄框最容易出现）。

截图只能证明静态页面。没有在 PowerPoint、Keynote 或 WPS 里播放过的动画或 Morph，要明确说未验证。
