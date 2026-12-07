# Office 文档能力说明

Selection 内置离线 Python 3.12 办公工具链与 LibreOfficeKit 渲染引擎，可直接在普通对话中创建、编辑、校验与审阅 Word（`.docx`）、Excel（`.xlsx`）、PowerPoint（`.pptx`）及 PDF 文件，无需单独切换模式或安装外部办公软件。

## 按需激活与工具链

- 当对话涉及 Office 文档（`.docx` / `.xlsx` / `.pptx` / `.pdf`）时，模型按需读取内置 `office` 技能后自动激活办公工具组（未激活时零上下文开销）：
  - `load_workspace_dependencies`：检查并加载内置离线 Python 办公依赖（`python-docx`、`openpyxl`、`python-pptx`、`pypdf`、`pdfplumber`、`matplotlib`、`Pillow` 等）。
  - `document_render`：将文档渲染为逐页 PNG 供视觉自检，并附带 OOXML 结构健康校验（检查关系、Content Types 与 XML 完整性）。
  - `document_convert`：使用内置 LibreOfficeKit 将 Office 文档转换为 PDF、DOCX、XLSX 或 PPTX。
  - `document_recalculate`：使用 LibreOfficeKit 计算并回写 `.xlsx` / `.xlsm` 工作簿中的公式缓存值，同时检查 `#REF!`、`#DIV/0!`、`#VALUE!`、`#NAME?`、`#N/A` 等错误。

## 只读预览

- 点击对话中的 Office 文档卡片或链接后，宿主通过 LibreOfficeKit 将文档无状态渲染为 PDF，在弹窗中提供只读分页浏览，不会修改原件。
