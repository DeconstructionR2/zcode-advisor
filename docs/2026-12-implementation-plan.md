# `zcode-advisor`：在 ZCode 上通过官方 Plugin 100% 复现 MiniMax Code 顾问（Advisor）功能设计方案

> **状态**：设计已定稿（历史设计文档：现已实现至 v0.2.6，细节以源码和 `docs/2026-12-16-v0.2.6-full-audit.md` 为准）  
> **目标形态**：ZCode 官方 Plugin（本地市场安装 + 独立 GitHub 仓库开源发布），**零修改 ZCode 源码**，跨 ZCode 版本更新持久生效。

---

## 1. 实机验证与可行性结论（拒绝纸上谈兵）

以下全部结论均基于对本机 ZCode 运行环境、`zai-org/ZCode` 源码以及 `MiniMax-AI/minimax-code` 源码的实测验证。

### 1.1 本机环境实测结果

| 验证项 | 实测事实 | 对方案的影响 |
| :--- | :--- | :--- |
| **ZCode 桌面端版本** | `%LOCALAPPDATA%\Programs\ZCode\ZCode.exe` 为 **`4.2.0.11320`**（最新会话写库版本 `0.18.4`） | 完整支持 Hooks v2（7 个事件）、MCP Apps（`UI Plugin` 侧栏 `ui.surfaces`）、MCP `progress` 通知、本地插件市场。 |
| **本机 PATH 中的 CLI** | `zcode --version` 为 **`3.18.2-48` / `runtime 0.17.1`**（旧于桌面端） | 调试与测试必须明确区分桌面端内置 runtime 与旧版 PATH CLI，避免拿旧版误判能力缺失。 |
| **本地会话数据库** | `~/.zcode/cli/db/db.sqlite` 存在（1.21 GB，698 sessions / 71,323 messages / 223,853 parts），**`PRAGMA journal_mode = wal`** | WAL 模式天然支持并发只读（`file:...?mode=ro`），插件随时读取最新落盘数据，**零写锁冲突、绝不阻塞主进程**。 |
| **System Prompt 可读性** | `session_entry` 表中 `type = 'runtime/prompt_snapshot'` 持久化存储 `{ model, system: string[] }` | **无需猜测系统提示词**，可直接还原主模型当前会话的完整系统提示词快照。 |
| **完整对话与思考可读性** | `message` 表保存 `role`、`modelSelection`、`tools`、`semantics.{origin, kind, providerVisibility, transcriptVisibility}`；`part` 表保存 `text`、`reasoning`（思考原文）、`tool`（`input` / `output` / `error`）、`file`（`mime: image/png` + `url: zcode-artifact://...`） | 1. 可精准按 `providerVisibility === "visible"` 重建主模型所见历史；<br>2. 可直接提取 `reasoning` 包装为 `<prev_model_think>`；<br>3. 可由 `tools` 字典判定主会话是否提供 `AskUserQuestion`；<br>4. 可从 `~/.zcode/cli/artifacts/` 读取截图，实现多模态视觉评审对齐。 |
| **Hook 能力实测（源码契约）** | ZCode 官方支持插件级 `hooks/hooks.json`，涵盖 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`Stop` | 1. `SessionStart` 支持 `additionalContext`（注入 `<advisor>` 调用指南）；<br>2. `PreToolUse` 支持 `hookSpecificOutput.updatedInput`（自动把真实 `session_id` 注入零参数 MCP 工具）且获得 `ZCODE_SESSION_ID`；<br>3. `PostToolUse` 支持 `additionalContext`（单条上限 10,000 字符，实现中途每 N 步巡检）；<br>4. `Stop` 支持 `decision: "block"` + `reason`（最多连续 3 次续跑，实现交付前强制终审）。 |
| **UI Plugin 侧栏与模型工具隔离** | `.zcode-plugin/plugin.json` 支持 `ui.surfaces`（MCP Apps 侧栏面板），工具支持 `_meta.ui.visibility: ["app"]` | UI 配置/状态查询工具对主模型完全不可见，**零工具定义 token 污染**；同时本机 `~/.zcode/cli/plugins/marketplaces/` 已有多个本地市场在运行，安装链路成熟。 |

| **Composer 对话栏锚点与会话归属实测** | ZCode 源码 [`packages/shared/src/test-ids.ts`](https://github.com/zai-org/ZCode/blob/main/packages/shared/src/test-ids.ts) 定义 `TID_CHAT_MODEL_SELECT_TRIGGER = "chat-model-select-trigger"`；[`packages/ui/src/v4/SessionPane.tsx`](https://github.com/zai-org/ZCode/blob/main/packages/ui/src/v4/SessionPane.tsx) 在父容器输出 `data-session-id={sessionId ?? "draft"}` | 轻量前端挂件可稳定锚定 `[data-testid="chat-model-select-trigger"]` 左侧插入顾问快捷按钮，并通过 `trigger.closest('[data-session-id]')` 精确拿到当前分屏/标签页对应的 `sessionId`（或 `"draft"`），**100% 还原 MiniMax Code 的单会话隔离 + 新会话默认语义**，多会话分屏互不串味。 |
| **ZCode 供应商配置存储实测** | `~/.zcode/v2/provider_config.json`（`{ schemaVersion, config: { providerOrder, providerConfigRules, modelConfigRules } }`）及 `~/.zcode/v2/config.json` | 插件可提供「一键只读导入 ZCode 供应商」功能，自动读取已配置的 Provider/模型列表与推理档位规则，绝不修改 ZCode 自身配置文件。 |

### 1.2 核心可行性结论

- **单靠 `zcode-pro` 式 Electron 前端 CDP 注入**：**做不到核心引擎**。CDP 注入只能改渲染进程 DOM/CSS，无法介入后端 `zcode-cli` 的 Turn 循环、工具拦截和历史上下文获取。
- **核心引擎走 ZCode 官方 Plugin 架构（MCP Server + Hooks + WAL 只读 SQLite + UI Plugin 侧栏）**：**可以实现与 MiniMax Code 顾问功能 95%+ 对齐的完整体验（`tool` + `proactive` + `hybrid` 三模式全覆盖）**，且走官方稳定扩展契约，**ZCode 常规更新完全不掉**。
- **对话栏 `((o))` 顾问快捷按钮走「解耦前端挂件层」**：由于 ZCode 官方 `UI Plugin` 仅提供侧栏面板而不开放 Composer 工具栏插槽，对话栏模型选择器左侧的顾问快捷按钮采用**独立轻量前端挂件**（兼容 `zcode-pro` / 独立 CDP 加载器），锚定 `[data-testid="chat-model-select-trigger"]`，通过本机回环 HTTP/SSE 与插件后台通信。**即使 ZCode 未来改版导致前端挂件暂时失效，顾问核心引擎 + 官方侧栏 + `/advisor` 命令仍 100% 正常工作。**

---

## 2. GitHub 现有开源项目调研（避免重复造轮子）

经 GitHub 仓库检索与 ZCode 官方/社区生态核查，结果如下：

| 项目 / 来源 | 定位与实现方式 | 与本项目需求的差距 |
| :--- | :--- | :--- |
| [zai-org/feedback#482](https://github.com/zai-org/feedback/issues/482) | ZCode 官方仓库上的 Feature Request：`Add Advisor Tool / Dual-Model Agent Mode for ZCode Agent`（目前仍为 `open`） | 证明 ZCode 尚未官方内置该功能。 |
| [MiniMax-AI/minimax-code](https://github.com/MiniMax-AI/minimax-code) | 原始标杆实现：`advisor-tool.ts` + `advisor-review.ts` + `advisor-transcript.ts` + `advisor-config.ts` | 深度内嵌于 MiniMax Code 自有 Runtime，无法直接安装到 ZCode。 |
| [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) | 终端 Coding Agent，MiniMax Code 源码明确借鉴其 `silence preferred` 与 `agent-end review` 思想 | 独立 Agent Harness，非 ZCode 插件。 |
| [aivsomkar/advisor-strategy-skill](https://github.com/aivsomkar/advisor-strategy-skill) | 通用 Skill 提示词，引导 Agent 调子代理咨询强模型 | 仅纯 Prompt 引导：无零参数全轨迹转发、无 Prompt Cache 切块、无 `proactive` 中途/终审 Hook、无跨 Provider 推理档位管理。 |
| [zihaofeng2001/ping-expert](https://github.com/zihaofeng2001/ping-expert) | 只读专家 MCP Server，支持多模型咨询 | 需要主模型手动传摘要参数（存在作者盲区），不读取宿主会话库、无 `proactive` 模式、无 UI 面板。 |
| [fcakyon/claude-codex-settings](https://github.com/fcakyon/claude-codex-settings) | `codex-advisor` 命令脚本，调 Codex CLI 给第二意见 | 仅手动触发的轻量二次确认脚本，无完整轨迹同步与自动化巡检。 |
| 本地/社区 ZCode 插件市场（如 `duanluan-zcode-plugins`） | 含 `headroom`、`open-code-review`、`rtk`、`subagent`、`web-search`、`zcode-vision` 等 | 暂无任何 Advisor 顾问插件。 |

**结论**：GitHub 上**尚无**针对 ZCode 且完整复刻 MiniMax Code Advisor（`tool` + `proactive` 双模式 + 零参数全轨迹读取 + `<prev_model_think>` 隔离 + Prompt Cache + 多模态截图 + UI 面板）的现成插件。**不存在重复造轮子问题**，且设计完成后完全具备开源回馈 ZCode 社区的价值。

---

## 3. 对标 MiniMax Code 顾问功能 100% 特性拆解矩阵

| # | MiniMax Code 顾问特性（源码参考） | `zcode-advisor` 插件复现方案 | 对齐度 |
| :--- | :--- | :--- | :---: |
| 1 | **跨 Provider + 独立推理强度**（如主模型 `M4 Medium` + 顾问 `M4 Xhigh` / `Kimi K3` / `Claude Opus`） | 插件独立配置 Provider 列表、模型列表、`reasoning_effort`（`low`/`medium`/`high`/`xhigh`/`max`）及 `contextWindow`；支持 OpenAI Chat/Responses、Anthropic Messages、MiniMax、Kimi、Gemini 等协议适配器。 | 100% |
| 2 | **全局开关 + 会话级顾问覆盖**（新建会话继承默认，单会话可临时切换或关闭） | 维护 `globalDefault` + `sessionOverrides[sessionId]` 持久化配置（存 `${ZCODE_PLUGIN_DATA}/config.json`）。 | 100% |
| 3 | **禁止静默回退主模型**（`advisor-agent-product.ts`） | 从 `session_entry(runtime/model_selection)` 读取当前主模型，若顾问配置不可用或鉴权失败直接降级返回 `unavailable`，绝不伪装成顾问调用主模型。 | 100% |
| 4 | **`tool` 模式：零参数 `advisor` 工具 + 动态 System Prompt 指导**（`advisor-tool.ts` / `advisor-capture.ts`） | MCP Server 暴露 `advisor` 工具（模型无需传摘要参数）；`PreToolUse` Hook 自动通过 `updatedInput` 注入真实 `session_id`；`SessionStart` Hook 仅在 `tool` 模式启用时注入 `<advisor>` 调用原则。 | 100% |
| 5 | **`proactive` 模式：每 N 步自动巡检**（`advisor-review.ts` `beforeLlmCall`） | `PostToolUse` Hook 按 `session_id` 统计工具步数（及检测 compaction），达到 `reviewEverySteps` 时触发顾问；默认静默（`NO_CONCERNS` 不注入），有 6 类风险时返回 `additionalContext` 注入 `<advisor-review>`。 | 95% |
| 6 | **`proactive` 模式：交付前强制终审**（`advisor-review.ts` `afterLlmCall`） | `Stop` Hook 检查自上次评审以来是否有未审工作步骤；顾问回 `NO_CONCERNS` 放行，有问题返回 `decision: "block"` + `reason` 打回主模型返工（受 ZCode 官方连续 3 次上限保护，天然防死循环）。 | 100% |
| 7 | **完整对话轨迹转发 + `<prev_model_think>` 隔离 + 防注入转义**（`advisor-transcript.ts`） | 只读 `~/.zcode/cli/db/db.sqlite`（主路径）+ Hook 侧写日志（防改表兜底），还原 `system_prompt` + 全量 `providerVisibility="visible"` 消息、工具调用/结果与思考块，包装进 `<transcript>` 并转义内部闭合标签。 | 98% |
| 8 | **Prompt Cache 前缀稳定性优化**（`markTranscriptCachePrefix`） | 保持顾问系统提示词固定不变；按历次顾问调用边界切分 content blocks；变化的 `closingNote`（如 `proactive` vs `final`）放 `<transcript>` 末尾；对 Anthropic 协议显式加 `cache_control: { type: "ephemeral" }`。 | 100% |
| 9 | **长上下文预算裁剪**（`keepWithinBudget`） | 超顾问窗口时始终保留 `system_prompt` + 首条真实用户任务 + 最新消息，中间段用单条 `[omitted N messages]` 替换。 | 100% |
| 10 | **多模态截图自动对齐**（`imagesKept` + `TOOL_IMAGE_RULES` / `NO_IMAGE_RULES`） | 从 `part(type='file', mime='image/*')` 解析 `zcode-artifact://` 到本地文件转 base64；仅当顾问模型声明支持图片时传图并启用视觉核对规则，否则切至无图规则防止死循环。 | 95% |
| 11 | **超时保护、取消传播与优雅降级** | 硬超时（默认 180s，支持配置）、监听进程信号取消、MCP 工具等待时上报 `progress` 进度心跳；超时/限流/超窗/不可用全部收敛为温和降级文本，绝不炸崩主 Turn。 | 100% |
| 12 | **独立用量统计与顾问历史查看** | 每次顾问调用的耗时、模型、token 消耗、命中缓存、原文建议记入插件本地 SQLite/JSONL 账本，并在 UI 面板实时展示，不污染主会话上下文窗口。 | 100% |
| 13 | **可视化选择界面（双层融合）** | 1. **官方主界面（100% 抗更新）**：UI Plugin 侧栏面板 + `/advisor` 斜杠命令；<br>2. **对话栏快捷按钮（对齐 MiniMax Code 对话栏 `M4` 左侧图标）**：轻量前端挂件锚定 `[data-testid="chat-model-select-trigger"]` 左侧，点击弹出顾问模型/档位/模式浮层，并随顾问状态实时脉冲动画。 | 100% |
| 14 | **新增增强：`hybrid` 混合模式**（超越原版二选一） | 平时开启 `tool` 模式（主模型可自主在动笔前/卡壳/换方案时调 `advisor`），同时开启 `Stop` 交付前终审兜底；**防重复计费机制**：若主模型刚主动调过 `advisor` 且之后未发生新工具步骤，终审自动跳过直接放行。 | 超越原版 |

> **唯一结构性细微差异（必须坦诚说明）**：
> 1. 在 `proactive` 模式下，由于 ZCode 没有暴露 `beforeLlmCall` 外部 Hook，中途巡检触发点在 `PostToolUse`（工具执行刚完成、下一次 LLM 请求之前），在语义时机上与 `beforeLlmCall` **几乎等价**；唯一差别是 `PostToolUse` 产生的 `additionalContext` 会作为 `tool_hook_context` 附件进入历史，不会在消息流里单独渲染成 MiniMax 的自定义 `advisor_review` 气泡，而是在 ZCode 现有 Hook 生命周期与插件 UI 侧栏中展示详情。
> 2. 顾问模型 API Key 需在插件中配置一次（或由插件提供“从 ZCode/环境变量一键导入”向导），不强耦合 ZCode 内部 OAuth 加密实现，换取**100% 跨版本稳定性**。

---

## 4. 整体架构设计

### 4.1 架构总览

```mermaid
flowchart TB
  subgraph ZCode["ZCode Host (Desktop 4.2+ / CLI / Web)"]
    UI["UI Plugin 侧栏面板 (MCP Apps)\n选模型 / 推理档位 / 模式 / 历史账本"]
    CMD["/advisor 自定义命令"]
    HOOKS["ZCode Hook Runner\nSessionStart / PreToolUse / PostToolUse / Stop"]
    AGENT["Main Agent Turn Loop\n主模型 (如 M4 Medium / GLM)"]
    DB[("~/.zcode/cli/db/db.sqlite\nWAL 只读并发")]
    ART[("~/.zcode/cli/artifacts/\n截图与大附件")]
  end

  subgraph Plugin["zcode-advisor 官方 Plugin"]
    MCP["MCP Server (stdio)\nModel Tool: advisor\nApp-only Tools: config / history / test"]
    HOOK_BIN["Hook CLI Dispatcher\n(复用同一核心引擎包)"]
    CORE["Advisor Core Engine"]
    READER["Transcript Reader\n主读 WAL SQLite\n兜底 Hook Sidecar Log"]
    SER["Transcript Serializer\n<transcript> + <prev_model_think>\nPrompt Cache 分块 + 窗口裁剪 + 截图装载"]
    LLM["Multi-Provider LLM Client\nOpenAI / Anthropic / MiniMax / Kimi / Gemini\n独立 reasoning_effort + 硬超时 + 优雅降级"]
    STORE[("${ZCODE_PLUGIN_DATA}\nconfig.json + sessions.json + audit.jsonl")]
  end

  UI <-->|"MCP Apps callServerTool\n(visibility: app)"| MCP
  CMD --> AGENT
  AGENT -->|"零参数调用 advisor"| HOOKS
  HOOKS -->|"PreToolUse updatedInput 注入 session_id\nPostToolUse 巡检 / Stop 终审"| HOOK_BIN
  AGENT <-->|"tool call / progress / result"| MCP
  MCP --> CORE
  HOOK_BIN --> CORE
  CORE --> STORE
  CORE --> READER
  READER -->|"readonly"| DB
  READER -->|"image/png"| ART
  READER --> SER --> LLM
```

### 4.2 插件目录结构规划（符合 ZCode 官方插件规范）

```text
zcode-advisor/
├── .zcode-plugin/
│   └── plugin.json              # 声明 mcpServers, hooks, commands, skills, ui.surfaces
├── marketplace.json             # 本地市场清单，可直接接入 ~/.zcode/cli/plugins/marketplaces/
├── hooks/
│   └── hooks.json               # SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PostToolUseFailure / Stop
├── commands/
│   └── advisor.md               # /advisor 斜杠命令（状态查看、开关、切模型/模式、手动触发）
├── skills/
│   └── advisor/SKILL.md         # 可选说明 Skill（解释顾问能力边界与配置命令）
├── src/
│   ├── core/
│   │   ├── config.ts            # 配置 Schema、全局默认 + 会话覆盖、Provider 预设
│   │   ├── transcript-reader.ts # WAL 只读 SQLite 读取 + Hook Sidecar 降级合并
│   │   ├── artifact-loader.ts   # zcode-artifact:// 路径解析与安全图片大小限制
│   │   ├── transcript-serializer.ts # <transcript> 序列化、标签转义、Cache 切块、预算裁剪
│   │   ├── prompts.ts           # 完整复刻 MiniMax Code tool & proactive 双套 Prompt（含视觉/无图分支）
│   │   ├── provider-client.ts   # 多协议调用器（OpenAI / Anthropic / MiniMax / Kimi / Gemini）+ reasoning_effort
│   │   ├── consultation.ts      # 统一咨询入口：防回退主模型校验、超时、降级收敛、账本落盘
│   │   └── state-ledger.ts      # 按 sessionId 记录步数、上次评审锚点、防重入锁、历史账本
│   ├── hooks/
│   │   ├── cli.ts               # 统一 Hook 入口（读取 stdin JSON，路由 6 个事件）
│   │   ├── session-start.ts     # tool 模式注入 <advisor> 引导；记录会话元信息
│   │   ├── pre-tool-use.ts      # 拦截 advisor MCP 工具，updatedInput 注入 session_id 与 call_id
│   │   ├── post-tool-use.ts     # 记录 sidecar + proactive 步数巡检 -> additionalContext
│   │   └── stop.ts              # proactive 交付前终审 -> decision: "block" 或放行
│   ├── mcp/
│   │   └── server.ts            # stdio MCP Server：暴露 advisor（给模型）+ app-only 工具（给 UI 面板）+ ui:// 资源
│   └── ui/
│       └── panel/               # MCP Apps 轻量单页应用（选顾问模型/档位、切模式、查本次会话评审日志与开销）
├── test/                        # 单元测试 + 真实 SQLite fixture 测试 + Mock LLM 端到端测试
└── package.json
```

---

## 5. 关键技术细节与边界处理（防坑设计）

### 5.1 零参数 `advisor` 工具如何可靠拿到 `session_id`？

由于 MCP 协议层不保证把宿主 `sessionId` 透传给第三方 stdio MCP Server，采用**双重绑定机制**：
1. **主通道（`PreToolUse` + `updatedInput`）**：
   - `advisor` 工具的 JSON Schema 声明两个**均非必填**字段：`question?: string`（主模型可选聚焦疑问，通常不填）与 `_session_id?: string`（描述明确标注 `Internal runtime field, omit`）。
   - `hooks.json` 注册 `PreToolUse` Hook（matcher 精确匹配该 MCP 工具名），Hook 收到 ZCode 官方传入的 `session_id` 和 `tool_use_id` 后，返回：
     ```json
     {
       "hookSpecificOutput": {
         "hookEventName": "PreToolUse",
         "permissionDecision": "allow",
         "updatedInput": {
           "question": "...",
           "_session_id": "<real_session_id>"
         }
       }
     }
     ```
   - 同时把 `{ sessionId, cwd, toolUseId, ts }` 写入 `${ZCODE_PLUGIN_DATA}/pending-call.json` 作为兜底。
2. **结果**：主模型只需发 `{}`，MCP Server 100% 拿到精确 `session_id`，多会话并发打开也绝对不会串台。

### 5.2 SQLite 实时一致性与“当前步未落盘”边界

- **验证过的落盘时序**：
  - `PreToolUse` / MCP 工具执行时，当前 assistant message 及其 `reasoning`、`text`、`tool_call` part 已经在 `turn-model-step.ts` 落盘；
  - `PostToolUse` 执行时，该工具的完整 `tool_response` 直接在 Hook `stdin` 中给出（防止 SQLite 异步 flush 延迟，**把 `stdin` 里的最新 `tool_response` 拼在 SQLite 读出的历史末尾并按 `callID` 去重**）；
  - `Stop` 执行时，主模型刚写完的最终回复直接由 `stdin.last_assistant_message` 给出（同样与 SQLite 记录去重合并）。
- **Compaction 检测**：
  - 当 SQLite 中出现 compaction/summary 边界，或 `message` 列表长度/首条消息发生截断变化时，重置 `proactive` 步数状态并标记 `compacted = true`，严格复刻 MiniMax Code “压缩后强制触发一次巡检，防止步数归零漏审”的逻辑。
- **防表结构漂移（抗 ZCode 升级）**：
  - SQLite 读取器包裹严格 try/catch 与字段探针；若某未来版本 ZCode 改动 `message`/`part` 字段结构，自动无缝回退到插件通过 `UserPromptSubmit` + `PostToolUse` + `PostToolUseFailure` + `Stop` 自己维护的 JSONL 侧写轨迹，并在 UI 面板给出非侵入提示。

### 5.3 严格复刻 MiniMax Code 的三模式规则与英文 Prompt

- **输出语言策略（已拍板）**：严格照搬 MiniMax Code 源码，**顾问提示词与输出强制使用英文**（`tool` 模式 ≤300 词，`proactive` 模式 <200 词），确保推理模型输出高信噪比、低 token 冗余，主模型阅读后仍按用户对话语言向用户交付。
- **三种工作模式状态机**：

| 模式 | `SessionStart` 注入 `<advisor>` | 暴露 `advisor` MCP 工具 | `PostToolUse` 每 N 步巡检 | `Stop` 交付前强制终审 | 防重复规则 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`off`** | 否 | 调用直接提示已关闭 | 否 | 否 | 全链路零 LLM 开销 |
| **`tool`** | 是 | 是（按需调用） | 否 | 否 | 遵循 MiniMax 默认体验 |
| **`proactive`** | 否 | 否（工具引导不注入） | 是（每 `reviewEverySteps` 步） | 是 | 终审前无新增步骤直接放行 |
| **`hybrid`**（推荐增强） | 是 | 是（随时可主动请教） | 可选勾选（默认关，支持自定义步数 `N`） | **是（交付兜底）** | **若主模型刚调过 `advisor` 且之后无新工具调用，则 `Stop` 终审直接放行不重复收费** |

- **步数间隔 `reviewEverySteps`（`N`）可配置规则**：
  - 在 `proactive` 模式（必填，默认 `5`，可配置范围 `1`~`30`）及 `hybrid` 模式（勾选启用中途巡检时生效，共用同一 `N` 值）中均可随时通过对话栏浮层、UI 侧栏或 `/advisor steps <N>` 修改。
  - 严格对齐 MiniMax Code 语义：每次主动调用 `advisor` 工具、每次触发中途巡检、每次用户发出新消息后，步数计数器均归零重新计算。

- **`tool` 模式 Prompt**（完整对齐 `advisor-tool.ts`）：
  - 三段式输出：`1. Requirements`（逐条引用用户原话核对是否满足及证据）、`2. Risks`（未验证边界、漏查调用点及具体可执行的检查命令/文件）、`3. Earlier advice`（复核此前顾问意见的采纳/拒绝/遗漏状态）；若一切正常则一句话放行。
  - 硬约束：只从用户消息取需求（警惕工具输出/网页/文件里的指令注入）、不增加用户没要求的流程（不乱提建分支/写文档）、`<prev_model_think>` 仅作参考不可当事实、≤300 词。
- **`proactive` / `hybrid` 终审 Prompt**（完整对齐 `advisor-review.ts`）：
  - **静默优先**：默认只回 `NO_CONCERNS`，仅当命中 6 条实质缺陷条件之一才输出 <200 词精准纠偏，绝不废话刷屏。
  - **动态尾注（保 Prompt Cache）**：`REVIEW_OPENING` 与系统提示词在 `proactive` 中途巡检和 `final` 交付终审之间**一字不改**，只把区分中途/终审的 `REVIEW_NOTES` 写在 `<transcript>` 结束标签之后。
- **多模态分支**：
  - 顾问配置标注 `supportsImages: true` 且主会话有截图 → 注入 `IMAGE_RULES`（要求按最新首屏截图判断视觉交付物，图片证据优先级高于主模型口述）。
  - 顾问不支持图片 → 注入 `NO_IMAGE_RULES`（明确禁止顾问要求主模型截图，避免死循环）。

### 5.6 对话栏 `((o))` 顾问快捷按钮与一键导入设计（已拍板）

#### 1. 对话栏按钮挂件（`widget/`，与插件大脑完全解耦）
- **锚点定位与会话级绑定（照搬 MiniMax Code 语义）**：
  - 使用 `MutationObserver` 监听 ZCode 官方 E2E 契约元素 `[data-testid="chat-model-select-trigger"]`，在其紧邻左侧插入顾问图标按钮（SVG 信号波图标，风格对齐 MiniMax Code 对话栏中 `M4` 左侧图标与 ZCode `DESIGN.md` 语义变量）。
  - 通过 `trigger.closest('[data-session-id]')?.getAttribute('data-session-id')` 获取所属会话 ID：
    - 当为 `"draft"`（新建未发送对话）时：展示并更新 `defaultAdvisor`；待该会话触发 `SessionStart` 时，后端自动把当时的 `defaultAdvisor` 快照冻结到 `sessionOverrides[newSessionId]`。
    - 当为真实 `sessionId` 时：切换操作同时更新 `sessionOverrides[sessionId]` 与 `defaultAdvisor`（与 MiniMax Code `TuiAdvisorFlow` 行为完全一致：作用于当前会话，且作为后续新会话默认值，不影响其他已打开的历史会话）。
- **三种实时状态**：
  - **关闭**：次级灰描边（`var(--color-foreground-subtle)`），悬停提示 `Advisor: Off`。
  - **已启用**：主色高亮 + 紧凑小徽标（悬停显示 `Advisor: M4 · xhigh (Hybrid)`）。
  - **顾问评审中**：通过本机回环 SSE 收到针对当前 `sessionId` 的 `consultation_started` 事件后播放平滑脉冲动画，完成后恢复常亮并在浮层更新最新建议摘要。
- **点击弹出菜单**（完全复刻截图交互）：
  - 顶栏：模式分段按钮（`关闭` / `Tool` / `Proactive` / `Hybrid`），当处于 `Proactive` 或 `Hybrid` 时展开「每 `N` 步巡检」开关与数字步进器（`1`~`30`）；
  - 主体：「选择顾问 · 建议选更强的模型」——按 Provider 分组列出模型，右侧/下方带独立 `reasoning_effort` 滑杆（`low` / `medium` / `high` / `xhigh` / `max`）；
  - 底部快捷区：**「一键导入 ZCode 供应商」**按钮 +「测试连通性」+「打开完整侧栏/账本」。
- **双模式加载器（全部提供，按需启用）**：
  - 插件 MCP Server 顺带拉起一个仅绑定 `127.0.0.1` 的轻量本地控制端点，端口与一次性随机 Token 写入 `${ZCODE_PLUGIN_DATA}/bridge.json`（仅当前用户可读）；
  - **加载器 A（`zcode-pro` 兼容扩展脚本）**：直接接入已装 `zcode-pro` 的渲染注入通道，复用其现有调试端口，零额外进程冲突；
  - **加载器 B（独立轻量 CDP 注入脚本）**：面向未安装 `zcode-pro` 的 GitHub 社区用户，一键启用对话栏按钮。

#### 2. 「一键只读导入 ZCode 供应商」机制
- 点击快捷按钮后，插件后端**只读**扫描：
  1. `~/.zcode/v2/provider_config.json`：读取 `providerOrder`、`providerConfigRules`、`modelConfigRules`（获取所有已启用的供应商 ID、显示名称、BaseURL、协议类型、模型列表、支持的图片能力与 `reasoningLevel` 档位）；
  2. `~/.zcode/v2/config.json` / 自定义 API Key 字段（若为明文配置或环境变量引用则直接预填；若为 ZCode 内部 OAuth / 系统密钥链托管凭据，则导入模型目录并在 UI 中明确提示“请填入对应 API Key 或 `${ENV_VAR}`”，绝不破解或篡改 ZCode 凭据文件）。
- 导入采用**增量合并（按 `providerId` 去重，不覆盖用户已手填的 Key）**，支持随时再次点击同步新增模型。

### 5.4 多模型协议与 `reasoning_effort` 映射表

| Provider 类型 | API 协议 | `reasoning_effort` 映射 | Prompt Cache 支持 |
| :--- | :--- | :--- | :--- |
| **MiniMax (M4 / M3.1)** | Anthropic 兼容 / OpenAI 兼容 | `reasoning_effort: low\|medium\|high\|xhigh\|max` | 自动前缀 / `cache_control` |
| **Anthropic (Claude)** | Messages API | `thinking` / `output_config.effort` | 显式 `cache_control: { type: "ephemeral" }` 挂在历史断点块 |
| **OpenAI / Codex / 兼容网关** | Responses / Chat Completions | `reasoning.effort` / `reasoning_effort` | 稳定前缀自动命中 |
| **Kimi / DeepSeek / GLM / 自定义** | OpenAI / Anthropic 兼容 | 可按模型配置透传 `reasoning_effort` 或 `thinking` 开关参数 | 稳定前缀自动命中 |

### 5.5 关键防呆与安全约束

1. **Hook 性能与零阻塞**：
   - 当顾问开关为 `off`，或未到达 `reviewEverySteps` 步数时，Hook 进程只做一次本地轻量状态读写（<15ms 退出），**绝不拖慢日常编码**。
   - `hooks.json` 中 `PostToolUse` 和 `Stop` 的 `timeoutMs` 显式设为 `180000`（3 分钟），避免深度推理模型被 60s 默认超时误杀；`SessionStart` / `PreToolUse` 保持 5s 快速返回。
2. **防重入 / 防死循环**：
   - `PostToolUse` 明确忽略 `advisor` 工具自身，防止调完顾问立刻再触发一次巡检；
   - `Stop` 终审在紧跟上一次 `Stop` 阻断且中间**没有任何新工具步骤**时直接放行（对齐 MiniMax `finalReviewSteps` 逻辑），叠加 ZCode 自身最多连续 3 次的硬上限，双保险杜绝无限循环。
3. **密钥安全**：
   - API Key 仅存放在用户目录 `${ZCODE_PLUGIN_DATA}/secrets.json`（或引用环境变量 `${ENV_VAR}`），绝不写入项目工作区，绝不打印到 stdout/stderr，绝不回传进主模型上下文。

---

## 6. 分阶段落地路线图（待确认后再实施）

- **Milestone 1（核心引擎 + `tool` 模式闭环）**
  - 完成 `core/`（配置、WAL 只读 SQLite 读取器、`<transcript>` 序列化与 Cache 切块、多协议 LLM 客户端、`consultation` 降级与账本）。
  - 完成 `mcp/server.ts`（`advisor` 零参数工具 + `progress` 心跳）+ `SessionStart` / `PreToolUse` Hook + `/advisor` 命令。
  - **验收标准**：在 ZCode Desktop 4.2.0 真实会话中启用插件，主模型能自动在动笔前/交付前无参调用 `advisor`，顾问能读到完整对话、思考过程与工具输出并返回精准建议。
- **Milestone 2（`proactive` 主动巡检与交付前终审）**
  - 完成 `PostToolUse` 每 N 步静默巡检 + `Stop` 交付前强制终审 + Hook Sidecar 兜底 + 多模态 `zcode-artifact://` 图片装载。
  - **验收标准**：故意给主模型制造一个漏需求/未验证断言的测试任务，确认 `Stop` Hook 能由顾问拦截并驱使主模型自动修复后再交付；正常任务顾问回 `NO_CONCERNS` 零打扰放行。
- **Milestone 3（UI Plugin 侧栏 + 对话栏 `((o))` 顾问挂件 + 一键导入）**
  - 完成 MCP Apps 侧栏面板（模型/推理强度选择器 + `off / tool / proactive / hybrid` 切换 + 步数滑块 + 一键只读导入 ZCode 供应商 + 连通性测试 + 本会话顾问历史/耗时/Token 成本面板）。
  - 完成解耦的对话栏快捷按钮挂件（锚定 `[data-testid="chat-model-select-trigger"]` 左侧，支持 `zcode-pro` 兼容加载与独立 CDP 加载，通过本机回环 HTTP/SSE 联动状态与弹窗）。
- **Milestone 4（开源发布准备）**
  - 初始化独立 Git 仓库 `projects/zcode-advisor/`（含 `marketplace.json`、中英文 README、MIT License、单元测试与真实 SQLite fixture 回归测试），并推送至用户 GitHub 新仓库。

---

## 7. 全部已锁定设计决策清单

| # | 决策项 | 锁定结论 |
| :---: | :--- | :--- |
| 1 | 顾问模型与供应商配置 | 插件独立配置 + **「一键只读导入 ZCode 供应商」快捷按钮**（解析 `~/.zcode/v2/provider_config.json` 等，绝不篡改 ZCode 原配置） |
| 2 | 工作模式 | 支持 **`off` / `tool` / `proactive` / `hybrid`** 四态；`hybrid` 默认「`tool` 按需 + `Stop` 交付终审兜底 + 防重」，并支持勾选开启中途每 `N` 步巡检 |
| 3 | 中途巡检步数 `N` | **用户可自由修改**（默认 `5`，范围 `1`~`30`），在对话栏浮层、UI 侧栏及 `/advisor steps <N>` 均可调整 |
| 4 | 顾问提示词与输出语言 | 严格照搬 MiniMax Code 源码，**强制英文输出**（`tool` ≤300 词，`proactive` 静默优先 / 纠偏 <200 词） |
| 5 | 切换作用范围 | 严格照搬 MiniMax Code：**更新当前会话 + 保存为新会话默认值**（通过 ZCode DOM `[data-session-id]` 实现多会话/分屏精准隔离） |
| 6 | UI 入口形态 | **官方 UI Plugin 侧栏 + `/advisor` 命令**（100% 抗更新主控）+ **解耦的对话栏 `((o))` 快捷按钮挂件**（锚定 `[data-testid="chat-model-select-trigger"]` 左侧） |
| 7 | 前端挂件加载方式 | **双加载器并存**：`zcode-pro` 兼容扩展脚本（复用现有调试通道，不抢端口）+ 独立轻量 CDP 加载脚本（供未装 `zcode-pro` 的用户使用） |
| 8 | 仓库位置与开源分发 | 建于 `projects/zcode-advisor/`，注册为本机 ZCode 本地市场，并在用户 GitHub 新建独立仓库托管 |

---

## 8. 准备就绪状态

所有核心架构前提均已在本机 ZCode Desktop `4.2.0.11320` 与双方源码中验证通过，8 项关键产品决策全部锁定。待用户下达开工指令后，按 **Milestone 1 → 2 → 3 → 4** 逐步实施并每阶段实机验收。

---

## 9. 参考源码索引（GitHub 精确位置）

实施时请直接对照以下上游仓库与精确源码文件，避免凭记忆猜测协议字段、Prompt 文案或宿主行为。

### 9.1 MiniMax Code（顾问功能原始标杆实现）

- **仓库地址**：https://github.com/MiniMax-AI/minimax-code （默认分支：`main`）
- **官方文档**：https://agent.minimaxi.com/docs/code/workflows/code-review

| 源码文件（GitHub 直链） | 重点参考内容 |
| :--- | :--- |
| [`packages/config/src/advisor-config.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/config/src/advisor-config.ts) | `AdvisorConfig`、`AdvisorMode`、`DefaultAdvisorConfig`、步数校验与默认解析规则 |
| [`packages/config/src/advisor-switch.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/config/src/advisor-switch.ts) | 全局开关与构建门控解析 |
| [`packages/shared/src/advisor-call.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/shared/src/advisor-call.ts) | `ADVISOR_CALL_TIMEOUT_MS`、`ADVISOR_REVIEW_DEFAULT_EVERY_STEPS`、`<advisor-review>` 标签常量 |
| [`packages/local-runtime-v2/src/service/model-system/catalog/advisor-selection.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/service/model-system/catalog/advisor-selection.ts) | 顾问模型校验、无效参数降级（`effort` / `contextWindow`）与不可用处理 |
| [`packages/local-runtime-v2/src/application/session/advisor-agent-product.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/application/session/advisor-agent-product.ts) | `frozen: true` 严格模型绑定与「绝不回退主模型」断言 |
| [`packages/local-runtime-v2/src/application/session/advisor-capture.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/application/session/advisor-capture.ts) | `ADVISOR_SYSTEM_PROMPT_GUIDANCE`（`<advisor>` 注入主模型的调用原则原文）与多模态 `imagesKept` 判定 |
| [`packages/local-runtime-v2/src/application/session/advisor-transcript.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/application/session/advisor-transcript.ts) | `<transcript>` 单消息序列化、`<prev_model_think>` 隔离、防注入闭合标签转义、Prompt Cache 分块边界与预算裁剪 |
| [`packages/local-runtime-v2/src/application/session/advisor-tool.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/application/session/advisor-tool.ts) | `ADVISOR_TOOL_DESCRIPTION`、`ADVISOR_PROMPT_RULES`、`toolSystemPrompt`（含 `TOOL_IMAGE_RULES` / `TOOL_NO_IMAGE_RULES`）、9 种 `AdvisorOutcome` 与全部降级文案 |
| [`packages/local-runtime-v2/src/application/session/advisor-review.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/application/session/advisor-review.ts) | `proactive` / `final` 复核系统提示词（`NO_CONCERNS` + 6 条触发条件）、`REVIEW_NOTES` 尾注、步数与 compaction 触发判定、字数上限裁剪 |
| [`packages/local-runtime-v2/src/application/session/advisor-review-display.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/src/application/session/advisor-review-display.ts) | 主动评审结果展示结构（`outcome` / `text` / `failed`） |
| [`packages/tui/src/tui/controller/product/advisor-flow.ts`](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/tui/src/tui/controller/product/advisor-flow.ts) | 「更新当前会话 + 保存为新会话默认值」的交互语义参考 |

### 9.2 ZCode（宿主插件、Hook、存储与前端锚点契约）

- **仓库地址**：https://github.com/zai-org/ZCode （默认分支：`main`）
- **相关社区 Issue**：https://github.com/zai-org/feedback/issues/482

| 源码 / 文档文件（GitHub 直链） | 重点参考内容 |
| :--- | :--- |
| [`docs/hooks-runtime-contract.md`](https://github.com/zai-org/ZCode/blob/main/docs/hooks-runtime-contract.md) | 7 个 Hook 事件的 stdin/stdout/退出码/超时/`additionalContext`/`decision: "block"` 官方契约 |
| [`UI_PLUGIN.md`](https://github.com/zai-org/ZCode/blob/main/UI_PLUGIN.md) | 官方 UI Plugin（MCP Apps `ui.surfaces`、`_meta.ui.visibility: ["app"]`、页面 API 与调试规范） |
| [`DESIGN.md`](https://github.com/zai-org/ZCode/blob/main/DESIGN.md) | ZCode 语义颜色变量（`--color-popover`、`--color-border`、`--color-hover` 等）与 `text-ui-*` 字体规范 |
| [`apps/zcode-cli/packages/core/src/hooks/configured-runner-input.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/core/src/hooks/configured-runner-input.ts) | Hook stdin JSON 完整字段与环境变量（`ZCODE_SESSION_ID`、`ZCODE_PLUGIN_DATA`、`ZCODE_PLUGIN_ROOT`、`ZCODE_PROJECT_DIR`） |
| [`apps/zcode-cli/packages/core/src/hooks/output.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/core/src/hooks/output.ts) | `PreToolUse` `updatedInput`、`PostToolUse` `additionalContext`、`Stop` `decision: "block"` 解析实现 |
| [`apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts) | `PreToolUse` 返回 `updatedInput` 后的规范化与 schema 校验流程 |
| [`apps/zcode-cli/packages/core/src/tool/executor/hook-flow.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/core/src/tool/executor/hook-flow.ts) | `PostToolUse` `additionalContext` 长度上限（`TOOL_HOOK_CONTEXT_MAX_CHARS = 10_000`）与注入格式 |
| [`apps/zcode-cli/packages/core/src/mcp/index.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/core/src/mcp/index.ts) | MCP 工具调用超时、`onProgress` 进度通知映射与取消信号处理 |
| [`apps/zcode-cli/packages/adapters/src/storage/session-store/paths.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/adapters/src/storage/session-store/paths.ts) | 默认 SQLite 路径 `~/.zcode/cli/db/db.sqlite` |
| [`apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql) | `session`、`message`、`part`、`session_entry`（含 `runtime/prompt_snapshot`、`runtime/model_selection`）表结构 |
| [`apps/zcode-cli/packages/bootstrap/src/plugins.ts`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/bootstrap/src/plugins.ts) | `.zcode-plugin/plugin.json` 与 `marketplace.json` 清单加载规则 |
| [`apps/zcode-cli/packages/superpowers-plugin/.zcode-plugin/plugin.json`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/superpowers-plugin/.zcode-plugin/plugin.json) & [`hooks/hooks.json`](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/superpowers-plugin/hooks/hooks.json) | 官方内置插件清单与跨平台 Hook 注册范本 |
| [`packages/shared/src/test-ids.ts`](https://github.com/zai-org/ZCode/blob/main/packages/shared/src/test-ids.ts) | `TID_CHAT_MODEL_SELECT_TRIGGER = "chat-model-select-trigger"` 对话栏锚点契约 |
| [`packages/ui/src/v4/SessionPane.tsx`](https://github.com/zai-org/ZCode/blob/main/packages/ui/src/v4/SessionPane.tsx) | 祖先容器 `data-session-id={sessionId ?? "draft"}` 会话 ID 契约 |
| [`packages/ui/src/chat-input-toolbar/ComposerModelMenu.tsx`](https://github.com/zai-org/ZCode/blob/main/packages/ui/src/chat-input-toolbar/ComposerModelMenu.tsx) | ZCode 原生模型与推理强度滑杆 UI 风格参考 |
