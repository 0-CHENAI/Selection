![Selection](docs/cover.png)

# Selection

**Selection** 是一个基于 [Craft Agents OSS](https://github.com/craft-ai-agents/craft-agents-oss) 深度开发的开源 AI 桌面工作空间，用于在同一处组织多会话、多智能体协作、外部工具连接与办公文档交付。

[它是干什么的](#它是干什么的) · [提供了什么](#提供了什么) · [能带来什么](#能带来什么) · [核心技术设计](#核心技术设计) · [快速上手](#快速上手) · [从源码运行](#从源码运行) · [编排指南](packages/shared/src/tasks/USER-GUIDE.md) · [CI 布局](docs/ci.md)

## 它是干什么的

真正让 AI 参与一项完整工作时，往往不是一问一答就结束了：你可能需要同时跟进多个项目、核对原始文档、调用外部工具、生成或修改 Word / Excel / PowerPoint，再逐项验收交付物。任务一复杂，单条长对话很容易丢上下文、漏核验，或者把中间草稿和最终成品混在一起。

Selection 把这些环节收进同一个桌面工作空间：

1. **日常对话与复杂编排分层推进**：提供 **NORM / PRO** 两种工作模式。常规问答、资料整理与文件修改在 NORM 会话中直接完成；需要多线并行、显式依赖、独立审查与断点续跑的复杂任务，切换至 **PRO** 后交给 **Swarm 多智能体分工**与 **V3 DAG 任务编排**。
2. **办公文档、外部数据源与本地环境原地打通**：安装包内置离线 Python 办公工具链、LibreOfficeKit 渲染引擎与 SVG-Native PPT 管线，在纯对话流程里直接创作、重算、质检并只读预览 Office 与 PDF 文件；同时统一接入 MCP、REST API、本地目录、浏览器工具与自动化触发器。

## 提供了什么

| 模块 | 具体内容 |
| --- | --- |
| **桌面工作空间与项目导航** | Electron + React 客户端，提供三栏项目树目录导航、双视图切换、置顶与跨栏拖拽排序、多会话管理（状态、旗标、搜索、最高 200 MB 附件）、右侧分类成果面板与文件版本历史 |
| **NORM / PRO 任务编排引擎** | 明确区分单会话执行与 PRO 编排边界：PRO 模式支持按需 Swarm 分工与 V3 DAG 有向无环图（`conduct` 冻结执行 / `orchestrate` 检查点调度、深度研究证据追踪、会话交接与项目级 PRO 历史检索），详见[编排指南](packages/shared/src/tasks/USER-GUIDE.md) |
| **离线三件套 Office 与文档预览** | 内置离线 Python 3.12 办公工具链与 LibreOfficeKit 引擎，按需激活 [`office`](apps/electron/resources/skills/office/SKILL.md) 技能，覆盖 Word / Excel / SVG-Native PPT 创作、公式重算、OOXML 健康检查与右侧无状态只读预览，详见[Office 文档说明](apps/electron/resources/docs/office.md) |
| **外部连接、技能与自动化** | 统一接入远程与本地 stdio MCP、REST API、本地目录、内置浏览器工具、工作区自定义技能、定时/事件自动化，以及飞书 / Lark 消息网关（`packages/messaging-gateway`）与官方 GitHub App 集成（[`apps/github-app`](apps/github-app/README.md)） |
| **Pi 多模型运行时与隔离沙箱** | 基于 Pi SDK（`@earendil-works/*`）管理多提供商连接（ORDER 网关、API Key、订阅 OAuth、自定义端点与本地模型），搭配三档权限审批与系统级 Shell 隔离 |
| **无头服务与多端入口** | 除桌面端外，仓库同步维护终端客户端（`apps/cli`）、独立无头服务（`packages/server`）、Web 界面（`apps/webui`）与会话分享查看器（`apps/viewer`） |

## 能带来什么

- **日常顺手，复杂工作也不失控**：简单任务在 NORM 里直接完成，复杂目标切到 PRO 后再按需启用 Swarm 或拆成 DAG；每个节点有明确的输入、声明产物与验收标准，遇到阻塞、预算耗尽或重启都能从检查点核对后继续。
- **开箱即用的离线环境**：macOS 与 Windows 安装包已内置 Git 2.56、CPython 3.12、预装办公依赖与 LibreOfficeKit 引擎，无需预先安装系统 Git、Python、Xcode 命令行工具或本地 Office，也不在首次使用时卡顿下载。
- **交付结果可核验，且不改动原件**：右侧预览抽屉通过 LibreOfficeKit 无状态渲染为 PDF 分页浏览，不修改原始文档；PPT 走 SVG-Native 编译与几何碰撞质检，Excel 自动重算公式并排查错误单元格，最终成品与临时数据目录严格分离。
- **权限边界清晰，凭据本地加密**：默认开启「智能审批」，常规读写与检查自动放行，越界写入、敏感文件、删除命令与外部调用先确认再执行；本地凭据使用 AES-256-GCM 加密存储，敏感参数不落明文日志。
- **流程一次沉淀，长期复用**：将常用方法存为工作区技能，把项目目录、数据源与周期任务收进同一工作空间；需要参考过往进展时，可为项目显式开启 PRO 历史检索，而不是把旧聊天盲目塞进新上下文。

## 核心技术设计

### 1. NORM / PRO 分层执行：Swarm 分工与 V3 DAG 编排

Selection 将日常对话与多阶段编排拆成清晰的执行边界：

| 工作模式 | 适用场景与边界 |
| --- | --- |
| **NORM** | 问答、阅读资料、修改文件与常规文档交付；所有操作在当前会话内直接完成，不支持子智能体委派或任务编排（需要分工协作时，在同一会话切换至 PRO 即可用于下一轮执行） |
| **PRO** | 跨来源研究、多角色分工、带依赖关系或需独立审查的复杂任务；由根协调会话统一调度按需 **Swarm** 分工（需满足独立工作轨、并行收益与完整契约，并受 262,144 Token 独立上限约束）与 **V3 DAG** 计划，同时支持项目级显式开启 **PRO 历史检索** |

对于有明确先后依赖的工作，PRO 使用 V3 DAG（有向无环图）描述节点、参数引用、模型分工与验收条件。例如一项方案对比任务可以编排为：

```mermaid
flowchart LR
  prepare["整理问题与资料"] --> a["分析方案 A"]
  prepare --> b["分析方案 B"]
  a --> compare["对照与综合"]
  b --> compare
  compare --> review["独立审查"]
  review --> deliver["报告与交付文件"]
```

- **双调度策略（`conduct` / `orchestrate`）**：`conduct` 在启动时冻结计划图直接推进；`orchestrate` 在首次调度、节点失败、审批响应与最终验收前进入协调器检查点，由协调会话通过结构化决策对尚未执行的 `pending` 节点做补丁修正（单次运行最多 8 次图修订，不允许改写已完成节点或越权提权）。
- **局部修复与断点恢复**：审查指出具体问题时，仅将失败节点及受影响的下游重置为待执行，保留无关分支的有效成果与历史记录；暂停、预算耗尽或应用重启后，通过持久化检查点与运行回执核对状态，不静默重放不确定的写入。
- **深度研究与证据边界**：原始网页与本地文档阅读按版本记录引用范围，区分已验证结论、资料缺口与未决问题；最终验证使用带当前运行 `evidenceRefs` 的结构化 `checks` 回执。

> 结构化验证回执用于核对证据覆盖与确定性门禁，不替代语义正确性本身；无法证明的项目保持为 `unknown`，涉及版面审美或外部真实状态的交付仍需结合视觉检查与独立审查。

### 2. 按需激活的三件套 Office 架构与 SVG-Native 演示文稿管线

Office 能力不再常驻占用对话上下文，也无需额外切换独立编辑器。当会话涉及 `.docx` / `.xlsx` / `.pptx` / `.pdf` 时，模型按需读取内置 [`office`](apps/electron/resources/skills/office/SKILL.md) 技能，激活 `load_workspace_dependencies`、`document_render`、`document_convert` 与 `document_recalculate` 四个原生工具：

| 文档类型 | 构建与校验机制 |
| --- | --- |
| **Word（`.docx`）** | 既有文档按 run 级别原地修改，保留原有样式、页眉页脚与分节；显式设置 `w:eastAsia` 字体避免中文回退，复杂版式通过 `document_render` 核对分页与留白 |
| **Excel（`.xlsx`）** | 通过 `openpyxl` / `XlsxWriter` 保留工作表、公式与图表结构；修改公式后调用 LibreOfficeKit `document_recalculate` 无界面重算缓存值，并扫描 `#REF!`、`#DIV/0!`、`#VALUE!`、`#NAME?` 等错误单元格 |
| **PowerPoint（`.pptx`）** | 新建与整套重设计走 **SVG-Native 管线**：先写故事板、绘制 1280×720 原生 SVG，经静态质检与美学几何碰撞审计后再编译为 100% 原生可编辑 `.pptx`；套用企业自定义 `.pptx` 模板时通过模板桥接保留原有母版、版式、配色、Logo 与演讲者备注并合流前景，仅 1–3 页小幅微调走 `python-pptx` 原地编辑 |

- **右侧无状态只读预览**：点击对话中的文档卡片或本地文件链接后，右侧可拖拽拓展抽屉（支持缩放、最大化与窄屏浮层回退）通过 LibreOfficeKit 将 Office 文档无状态渲染为 PDF 并与原生 PDF 统一分页预览，不修改原件。
- **成品与过程数据分离**：右侧成果面板按文件类型归类展示多份交付物；未指定项目目录时，最终成品默认落盘到会话 `outputs/`，脚本与中间草稿留在 `data/`，续改时优先核验既有交付路径，避免同名重复保存。

### 3. 多模型 Pi 运行时、权限分层与系统级隔离

- **能力感知的多模型连接**：运行时基于 Pi SDK（`@earendil-works/*`），支持在设置中配置多套连接并按会话或 DAG 节点切换，覆盖私有网关（ORDER / 自定义服务）、主流 API Key（OpenAI、Google AI Studio、OpenRouter、Kimi 等）、订阅授权（ChatGPT Codex OAuth、GitHub Copilot、SuperGrok）、OpenAI Compatible / Anthropic Messages 自定义端点以及 Ollama 本地模型。图片输入与 Fast 模式按模型目录真实能力路由，防止纯文本模型静默丢图。
- **三档权限控制（输入区 `Shift+Tab` 切换）**：

| 模式 | 执行行为 |
| --- | --- |
| **只读探索** | 仅允许阅读、检索与分析，阻止写入与副作用操作 |
| **智能审批（默认）** | 工作目录内编辑、只读命令与常规开发检查自动放行；越界写入、敏感文件（`.env`、密钥、`.git` 内部）、删除或不可逆命令与外部副作用先确认再执行，支持按具体命令/目录粒度的会话级「始终允许」 |
| **完全接管** | 自动执行操作；每个工作区首次开启前需显式勾选并确认风险提示 |

- **原生隔离与本地加密**：Agent Shell 命令在 macOS 上通过 `sandbox-exec`、Linux 上通过 `bubblewrap` 隔离执行；配置、工作区、项目、会话与凭据默认保存在 `~/.selection/`（Windows 为 `%USERPROFILE%\.selection\`），其中凭据采用 AES-256-GCM 加密存储。

### 4. 离线运行时随包交付与分层质量门禁

- **单平台打包内置运行时**：桌面安装包在构建阶段随包集成 Git 2.56.1、CPython 3.12.16、预装的离线 Python 办公/数据分析依赖与单平台 `@deepseek-ai/libreoffice-kit` 原生引擎；同时也支持在需要时通过环境变量切回系统自带的 Git 或 Python。
- **分层 CI 与原生校验**：PR 合并门禁在 Linux 与 Windows Runner 上运行类型检查、Renderer 冷启动验证、按文件独立进程隔离的 tracked tests、ESLint、i18n 一致性与覆盖检查以及 Linux `bubblewrap` 隔离探测；macOS 原生 `sandbox-exec` 隔离与打包产物中的原生开关二进制校验（`switch.node`）由定时任务与打包工作流覆盖，具体分工见 [CI 布局](docs/ci.md)。

## 快速上手

### 安装与首次使用

前往 [GitHub Releases](https://github.com/0-CHENAI/Selection/releases) 下载对应平台的安装包（安装包、SHA-256 校验和与构建摘要以对应 Release 附件为准）：

| 系统平台 | 安装包 |
| --- | --- |
| **macOS · Apple 芯片** | `Selection-arm64.dmg`（同步提供 `Selection-arm64.zip`） |
| **Windows · x64** | `Selection-x64.exe` |

`test` 分支的构建以 **beta / prerelease** 发布；Linux 或其他架构可参考下方[从源码运行](#从源码运行)。

首次打开后，按四步即可开始工作：

1. **配置模型连接**：在引导页选择 ORDER 网关、其他提供商或本地模型，也可以先跳过，稍后在设置中添加多个连接。
2. **选择工作模式**：日常对话与办公文档直接用 **NORM**；需要 Swarm 多智能体分工、DAG 编排或深度研究审查时切到 **PRO**。
3. **组织项目与资料**：在左侧项目树中关联工作目录或拖入参考文件（单附件最高支持 200 MB），同一项工作的多条会话归入同一项目。
4. **按需接入工具并验收成果**：添加 MCP、REST API、本地目录或技能后在对话中用 `@` 引用；点击文档卡片可在右侧抽屉直接分页预览与核对交付文件。

例如，可以直接从这样一个任务开始：

> 阅读我上传的季度销售表格，核对各区域汇总数据与异常波动，整理成一份复盘 Word 文档，并输出一版 8 页的汇报 PPT。缺少的数据请明确标出，不要自行补造。

### 去哪找对应文档与配置

| 想了解或配置什么 | 对应的位置 |
| --- | --- |
| PRO 多智能体协作、V3 DAG 编排、预算与验证门禁 | [packages/shared/src/tasks/USER-GUIDE.md](packages/shared/src/tasks/USER-GUIDE.md) |
| 三件套 Office 能力、SVG-Native PPT 与只读文档预览 | [apps/electron/resources/docs/office.md](apps/electron/resources/docs/office.md) · [apps/electron/resources/skills/office/SKILL.md](apps/electron/resources/skills/office/SKILL.md) |
| 远程/本地 MCP、REST API、本地目录与内置浏览器工具 | [apps/electron/resources/docs/sources.md](apps/electron/resources/docs/sources.md) · [apps/electron/resources/docs/browser-tools.md](apps/electron/resources/docs/browser-tools.md) |
| 工作区技能、定时/事件自动化与细粒度权限规则 | [apps/electron/resources/docs/skills.md](apps/electron/resources/docs/skills.md) · [apps/electron/resources/docs/automations.md](apps/electron/resources/docs/automations.md) · [apps/electron/resources/docs/permissions.md](apps/electron/resources/docs/permissions.md) |
| 应用主题与 Markdown / Mermaid / PDF 预览规范 | [apps/electron/resources/docs/themes.md](apps/electron/resources/docs/themes.md) · [apps/electron/resources/docs/markdown-preview.md](apps/electron/resources/docs/markdown-preview.md) · [apps/electron/resources/docs/mermaid.md](apps/electron/resources/docs/mermaid.md) · [apps/electron/resources/docs/pdf-preview.md](apps/electron/resources/docs/pdf-preview.md) |
| 官方 GitHub App 签名服务与 CI 门禁布局 | [apps/github-app/README.md](apps/github-app/README.md) · [docs/ci.md](docs/ci.md) |

> [!IMPORTANT]
> 配置与凭据虽然保存在本机 `~/.selection/` 并经 AES-256-GCM 加密，但模型请求与外部数据源调用仍会按你的配置发送到对应服务。请勿将 `.env`、API 密钥或凭据贴到公开 Issue、审批备注或提交记录中。当前支持 Anthropic Messages 自定义端点与官方 API Key，不支持官方 Anthropic 登录与 Claude Max OAuth。

## 从源码运行

从源码运行需要 **Git**、**Bun**（当前 CI 使用 **1.3.10**）和 **Node.js 18+**。在仓库根目录安装锁定依赖并启动热更新开发环境：

```bash
git clone --branch test https://github.com/0-CHENAI/Selection.git
cd Selection
bun install --frozen-lockfile
bun run electron:dev
```

`electron:dev` 首次启动会按当前平台下载托管的 `uv`、Git 与离线 Python 办公运行时到 `apps/electron/vendor/` 与 `apps/electron/resources/bin/`，因此首次初始化需要可访问对应下载源；正式打包的安装包已将这些运行时直接打进安装程序。

本地改动后，可直接运行类型检查、代码规范、单测或组合验证：

```bash
bun run typecheck:all
bun run lint
bun run test
bun run validate:dev
```

<details>
<summary>常用开发、验证与打包命令</summary>

| 命令 | 作用 |
| --- | --- |
| `bun run electron:dev` | 启动带界面热更新的桌面开发环境 |
| `bun run electron:build` | 构建桌面端主进程、预加载脚本、前端与资源 |
| `bun run electron:start` | 构建完成后直接启动桌面应用 |
| `bun run typecheck:all` | 全仓库 TypeScript 类型检查 |
| `bun run lint` | IPC、工具命名与全仓库 ESLint 检查 |
| `bun run test` | 按文件隔离运行仓库 tracked tests |
| `bun run validate:dev` | 依次执行类型检查、Renderer 冷启动、共享/Pi 与文档工具测试 |
| `bun run validate:ci` | 完整本地 CI 门禁（含 tracked tests、lint 与 i18n 一致性检查） |
| `bun run electron:dist:mac` / `electron:dist:win` / `electron:dist:linux` | 按目标平台构建桌面安装包，产物输出至 `apps/electron/release/` |

CI 打包使用 `scripts/package-desktop.ts` 汇总 macOS ARM64 / Windows x64 安装包与校验和，产物输出至 `dist-packages/`。完整本地验证需要可用的 Bash（Windows 可使用系统 Git Bash 或内置副本）。

</details>

<details>
<summary>仓库目录结构与命名约定</summary>

```text
apps/
├── electron/             # 桌面客户端：Electron + React
├── cli/                  # 终端客户端
├── github-app/           # 官方 GitHub App 设备授权与签名服务
├── viewer/               # 会话分享查看器
└── webui/                # 无头服务的 Web 界面
packages/
├── core/                 # 共享基础类型
├── shared/               # 模型连接、权限、配置、数据源、任务编排等公共逻辑
├── ui/                   # 公共界面组件与 Markdown / 文档预览
├── server-core/          # 会话管理、产物交付与 RPC 核心
├── server/               # 独立无头服务
├── pi-agent-server/      # Pi 智能体子进程运行时
├── session-mcp-server/   # 会话内置 MCP 服务
├── session-tools-core/   # 会话工具实现
└── messaging-gateway/    # 飞书 / Lark 消息网关
```

为保持向后兼容，部分内部 npm 包名与环境变量沿用上游的 `@craft-agent/*`、`CRAFT_*` 命名。

</details>

<details>
<summary>环境变量与开发选项</summary>

- **可选 OAuth 配置**：开发构建中的 Slack、Microsoft 等集成参数可参考 [`.env.example`](.env.example)，无需为了启动桌面应用填写全部变量；模型与数据源凭据直接在应用设置内配置。
- **数据目录隔离**：开发测试时可设置 `CRAFT_CONFIG_DIR` 指向独立目录，避免影响日常使用的 `~/.selection/`。
- **切回系统运行时**：默认优先使用随包内置的 Git 与 Python，如需使用本机系统安装，可设置 `CRAFT_PREFER_SYSTEM_GIT=1` 或 `CRAFT_PREFER_SYSTEM_PYTHON=1`。
- **编排调试开关**：设置 `CRAFT_FEATURE_TASKS_ORCHESTRATE=0` 可显式禁用 `orchestrate` 调度模式。
- **参与贡献**：克隆地址、开发环境与命令以本文为准；提交改动时请使用中文说明，并优先向 `test` 分支发起 Pull Request，详见[贡献指南](CONTRIBUTING.md)。

</details>

---

**上游与致谢**：基于 [Craft Agents OSS](https://github.com/craft-ai-agents/craft-agents-oss) 继续开发 · Office 引擎集成 [@deepseek-ai/libreoffice-kit](https://github.com/deepseek-ai/dsh-libreoffice-kit) · 演示文稿管线内置 [ppt-master](apps/electron/resources/skills/office/vendor/ppt-master/LICENSE) · Folder animation from [Rare UI](https://rareui.com)

**参与与声明**：[问题反馈](https://github.com/0-CHENAI/Selection/issues) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [安全政策](SECURITY.md) · [第三方声明](NOTICE) · [商标说明](TRADEMARK.md)

**许可证**：[Apache License 2.0](LICENSE)
