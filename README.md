# ZCode Advisor

[English](README.en.md) · [MIT License](LICENSE) · [第三方许可说明](THIRD_PARTY_NOTICES.txt)

为 [ZCode](https://github.com/zai-org/ZCode) 打造的双模型顾问插件，思路参考自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) 的 Advisor 工作流：平时用响应快的主模型写代码，关键决策、卡壳或交付前由更强的独立顾问模型审一遍完整上下文。

插件基于 ZCode 官方扩展接口（Hooks + MCP Server + MCP Apps 侧栏）实现，**不修改 ZCode 本体代码**，默认处于关闭（`off`）状态，主要面向 **Windows x64 上的 ZCode Desktop 4.2.0**。

> 注意：这是独立的本地开源插件，并非 ZCode 官方内置功能或官方市场上架条目。

---

## 核心特性

- **四种工作模式**：`off`（关闭）、`tool`（按需咨询）、`proactive`（每 N 步巡检 + 交付前终审）、`hybrid`（按需咨询 + 交付前终审，防重复计费）。
- **零参数全轨迹转发**：主模型只需调用 `advisor({})`，插件自动绑定当前会话并只读拉取完整对话、`<prev_model_think>` 思考过程、工具输入输出及截图，不依赖主模型口述摘要。
- **多供应商与协议级推理控制**：支持 OpenAI Chat / Responses、Anthropic Messages、MiniMax、Kimi、Gemini 七种协议适配器，可从 ZCode 配置一键只读导入供应商，并按协议自动区分「不传参数 / 协议默认 / 思考开关 / 独立档位」。
- **多模态视觉评审**：支持读取已落盘的 `zcode-artifact://` 截图，也支持还原实时 Hook 与侧写日志中的工具截图。
- **Prompt Cache、结构化结论与会话账本**：通过稳定的前缀切块复用缓存；`tool` 模式建议带单行 `Verdict: proceed | proceed with changes | stop`（含 `unknown` 非阻塞容错），账本实时展示每条结论徽标、整会话结论统计、耗时、Token 用量与缓存命中率，并独立保存脱敏后的完整顾问原文供按需展开。
- **反滥用护栏与运行稳定性**：`tool` 模式内置每回合咨询软上限（默认 4 次）、连续零工具步防循环守卫（最多 2 次）与连续咨询失败熔断器（含发送前失败，最多 3 次），`/advisor ask` 自动开启新回合重置额度；内置意图空转（stub）拦截与细粒度配置预检提示；Hook 在鉴权通过后的运行时异常默认 fail-open（返回 `{}` 且退出码 0），不阻塞主流程。
- **终审提示与超时恢复**　终审因忙碌或请求失败未完成时，面板和快捷按钮显示原因，下次用户发言时向主模型提示一次。无新增工作时继续静默。巡检或终审超时后，本会话暂停自动评审 3 分钟，再次超时延长到 10 分钟、最长 30 分钟。新回合保留冷却，手动咨询仍可用。成功咨询或修正相关配置会清除冷却。
- **对话栏快捷入口（可选）**：可在主模型选择器左侧挂载顾问按钮，支持评审中脉冲动画与窄工具栏自动折叠为图标。不装挂件时，官方侧栏和 `/advisor` 命令同样完整可用。

---

## 快速开始

### 方式一：直接下载预构建 Release（推荐，免编译）

只需确保启动 ZCode Desktop 的 `PATH` 中有 **Node.js 22.16+**，无需安装 GCC 或克隆源码：

1. 前往本仓库 [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) 页面，下载最新版的 **`zcode-advisor-vX.Y.Z-win-x64.zip`**（可按 `SHA256SUMS.txt` 校验）并解压到本地固定目录（例如 `D:\zcode-plugins\zcode-advisor`）。
2. 打开 ZCode Desktop：**插件市场 → 添加 → 添加插件市场**，填入刚才解压出来的目录绝对路径（目录内应直接包含 `marketplace.json`）。
3. 在 **个人 → dev-zcode-advisor → 顾问 · Advisor** 中安装 `zcode-advisor@dev-zcode-advisor`。
4. 前往 **设置 → 插件** 确认插件已启用。

> **升级插件**：覆盖解压新版本后，在 **插件市场 → 市场源** 刷新该市场，再回到个人市场点击更新或重新安装（仅刷新市场源不会自动替换已安装副本）。

### 方式二：从源码本地构建

如果你需要自行修改源码或开发调试：

- **构建要求**：Node.js 22.x、npm；在 Windows 上编译原生 Hook 中继 `native/relay.c` 需要 `x86_64-w64-mingw32` MinGW-w64 GCC（可通过环境变量 `CC` 指定 `gcc.exe` 绝对路径）。

```bash
npm ci
npm run typecheck
npm run build
npm test
```

> 可选：运行 `npm run bench` 可在 Windows 上实测 200 次独立 Hook 进程的耗时分布。

构建完成后，将 **`dist/marketplace/`** 的绝对路径添加到 ZCode 插件市场（不要填整个源码根目录，否则宿主会复制全部开发文件），其余安装步骤同上。

### 首次配置

1. 新建一个本地会话，打开右侧插件面板 **Advisor** 并允许首次读取。
2. 点击 **导入 ZCode 供应商**（只读增量导入，不会修改 ZCode 原配置），或在 **供应商与凭据** 中手动新增、编辑、删除供应商或清除已存凭据。
3. 核对接口地址、协议、模型上下文窗口、图片支持及推理能力。OAuth 或系统密钥链里的凭据不会被自动提取，缺少密钥时可直接填入 API Key（经 RSA-OAEP 加密传输）或填写环境变量引用 `${ENV_VAR}`。
4. 选择顾问模型和推理强度，点击 **测试连通性**（同时会提示是否存在与主模型冲突的问题），确认通过后再开启工作模式。

---

## 工作模式与命令

### 四种模式对比

| 模式 | 主模型主动调用 `advisor` | 中途每 N 步巡检 | 交付前 `Stop` 终审 | 说明 |
|---|---|---|---|---|
| `off` | 关闭 | 无 | 无 | 默认模式，零模型开销 |
| `tool` | 开启 | 无 | 无 | 首轮注入 `<advisor>` 调用指南，按需咨询 |
| `proactive` | 关闭 | 开启（1–30 步，默认 5） | 开启 | 自动巡检并在交付前兜底，压缩上下文后优先复查 |
| `hybrid` | 开启 | 可选（默认关闭） | 开启 | 平时按需请教，交付前终审兜底；咨询后无新步骤则跳过重复终审 |

- **作用范围**：在真实会话中切换设置，会同时更新当前会话并保存为后续新会话的默认值（不影响其他已打开的历史会话）；在新建草稿（`draft`）中修改仅更新默认值。
- **请求超时**：默认 `180000` 毫秒（3 分钟），可在面板「请求超时」中按需调高至最高 `600000` 毫秒（10 分钟，Hook、中继与 MCP 工具超时全链路同步放大），适配慢速深度推理模型。
- **实时生效与取消**：切回 `off` 或更换顾问模型/档位时，正在进行的评审会被立即中止并作废，不会再打断当前交付。

### `/advisor` 斜杠命令

同时兼容 `/advisor`、`/zcode-advisor:advisor` 和 `/zcode-advisor/advisor`：

```text
/advisor                          # 查看当前模式、模型、可用性状态与已执行步数
/advisor status                   # 同上
/advisor on                       # 开启顾问（从 off 切到 tool）
/advisor off                      # 关闭顾问并中止在途评审
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # 设置巡检步数间隔（1–30）
/advisor mid on|off               # 开关 Hybrid 模式的中途巡检
/advisor model providerId/modelId [effort]
/advisor ask                      # 在 tool / hybrid 模式下让主模型立即咨询一次
```

> 查看状态或修改配置的控制命令不会清空未审步骤、不会触发紧随其后的 `Stop` 终审，也不会写入侧写轨迹。

---

## 对话栏快捷按钮（可选）

官方侧栏和 `/advisor` 命令开箱即用。如果你希望像 MiniMax Code 一样，在对话栏主模型选择器左侧直接看到顾问按钮并快速切换，可以使用解耦的前端挂件：

### 方式 A：已使用 `zcode-pro`（自动挂载）

通过 `zcode-pro` 启动 ZCode Desktop 后，插件服务会自动复用 `127.0.0.1:9333`（可用 `ZCODEPRO_CDP_PORT` 覆盖端口），在主模型选择器左侧自动挂载按钮，窗口刷新或新开分屏也会自动恢复。

- 手动单次测试：`node dist/zcode-pro.mjs --once`
- 停用自动挂载：启动 Desktop 前设置环境变量 `ZCODE_ADVISOR_COMPOSER=0`

### 方式 B：独立一键启动（不依赖 `zcode-pro`）

1. 先完全退出正在运行的 ZCode Desktop（包括托盘图标）。
2. 双击或运行 **`dist/start-advisor.cmd`**（内部调用 `dist/standalone.mjs`），以本机可信端口 `127.0.0.1:9335` 启动 ZCode 并自动挂载按钮；如果已在受信任的 `9335` / `9333` 端口运行，则直接复用。
3. 如需手动常驻监听，也可运行 `node dist/cdp.mjs --port=9335`（支持 `--once`）。

- **方式 A / 方式 B 安全校验**：Windows 上在建立 CDP WebSocket 连接或发送桥接凭据前，加载器会校验本机 `127.0.0.1` 唯一监听进程为当前用户的 `ZCode.exe` 安装（支持自定义安装目录并按存活 PID 缓存），拒绝未验证的本机监听者。

> 挂件支持按工具栏剩余宽度自适应：空间宽裕时显示顾问模型名，空间紧凑时自动折叠为 `28×28` 图标按钮防止与左侧按钮重叠。由于 ZCode 尚未开放从对话栏唤起原生侧栏的公开 API，点击浮层底部的账本入口会直接在浮层内展开完整账本。

---

## 快速体验与验收

配置好真实供应商后，可以按下面两步快速确认整条链路已跑通：

1. **验证 Hybrid 按需咨询与防重复计费**：切到 `hybrid`，发送「请用 Read 查看 README.md，告诉我默认工作模式是什么，然后调用一次 advisor，之后不要再调其他工具，用中文回答」。完成后打开账本，应看到 1 条 `tool` 记录且没有多余的 `final` 终审。
2. **验证 Proactive 巡检与 Stop 终审**：切到 `proactive` 并将步数设为 `2`，让主模型连续读取两个文件，第 2 步后应触发一次巡检；若主模型遗漏需求或声称做了未执行的验证，`Stop` 终审会拦截并给出英文纠偏建议（连续续跑上限由宿主决定，无新步骤时插件直接放行）。

---

## 隐私、安全与技术说明

使用前请了解以下边界：

- **数据披露、脱敏与防注入**：开启顾问后，所选外部供应商会收到系统提示词、可见对话历史、模型思考、工具输入输出以及截图（仅在模型勾选支持图片时发送）。请仅在允许披露的会话中启用。`PreToolUse` 按设计对 `advisor` 工具自动放行；测试连通性会发送一次不含会话历史的真实小请求。发送前与落盘原文均经过统一脱敏（覆盖 ≥ 8 字符的已存密钥、常见认证头 scheme、`password`/API Key 字段（含多词引号与 JSON 转义引号形态）、URL 内嵌凭据及带参数 `data:...;base64,...`），同时避免短占位本地密钥（如 `local`/`test`）误杀普通词汇；非运行时来源（工具输出、模型回复等）中的 `<advisor-review>`/`<advice>`/`<system-reminder>` 标签会被转义防止伪造历史建议。切勿把密钥粘贴进聊天或命令参数。
- **本地存储**：插件数据保存在 `${ZCODE_PLUGIN_DATA}`（本地开发默认 `~/.local/share/zcode-advisor`），包含 `config.json`、`secrets.json`（仅限制当前用户权限，非磁盘加密）、`state.sqlite`（启用外键级联与短锁竞争重试）、按会话哈希命名的侧写 JSONL、`bridge.json` 和 `relay/`。即使处于 `off` 模式也会本地记录侧写日志以便后续恢复，不自动过期，请勿公开分享数据目录。
- **只读访问宿主数据库**：插件以 `mode=ro` + `readOnly: true`（带短暂锁等待）并发读取 `~/.zcode/cli/db/db.sqlite`，绝不写宿主库。数据库不可读或结构变动时自动回退至 JSONL 侧写（回放末尾 16 MiB），并在轨迹开头向顾问显式声明降级状态（实时 Hook 和侧写均保留图片，但侧写无法还原完整系统提示词与全部思考）。
- **上下文、超大工具输出、图片与语言**：单行与总历史仅保留保护性安全上限（8 MiB / 48 MiB），正常长文本优先按顾问窗口预算裁剪（默认 200k token 软上限，超窗时按模型窗口自动扩展），中间省略段标记为 `[omitted N messages]`。单条超 128k 字符的超大 `tool_result` 会先完成凭据脱敏再做确定性首尾截断（保留 16k 头 + 16k 尾，跨回合稳定不破 Prompt Cache；小窗口溢出时自动收紧至 32k 兜底），`<prev_model_think>` 思考块原样保留。单次最多 12 张图、单张 5 MiB、合计 16 MiB。顾问输出要求英文并校验正文语言（保留引号与代码块原语），工具/自动建议本地分别限 300/199 词，脱敏完整原文保留在账本中，主模型仍按用户语言回复。
- **协议、代理与防回退**：
  - Chat（含 MiniMax、Kimi）和 Responses 的 Base URL 通常带 `/v1`；Anthropic / MiniMax Messages 填服务根或 `/anthropic`（自动补 `/v1/messages`）；Gemini 默认 `/v1beta`。已保存凭据的供应商如需更换地址，请新建 ID 或先删除旧供应商。
  - 支持 `HTTP_PROXY` / `HTTPS_PROXY`（HTTPS 走 CONNECT 并校验证书）及 `NO_PROXY`；`127.0.0.1` / `localhost` / `[::1]` 显式网关直连（`localhost` 在 `127.0.0.1` 握手被拒时自动回退重试一次 `[::1]`）。直连 DNS 支持 `198.18.0.0/15` IPv4 Fake-IP（以及伴随全假 IPv4 答案时的 `fc00::/18`、`fdfe:dcba:9876::/48` IPv6 Fake-IP 池），拒绝其他私网、云元数据地址和重定向；代理模式下仍先本地拦截私网/元数据字面量与保留域名，合法目标域名按正向代理标准由代理侧解析。
  - 绝不静默回退到主模型：同供应商同模型时，必须具备且实际发送独立推理档位（仅思考开关不算独立档位；主模型档位未知时需显式选择 `high` / `xhigh` / `max`）。
- **Hook 性能与可选诊断**：Windows 上通过当前用户私有命名管道（`relay.exe`，并对既有 `relay/` 目录同样收紧独占 ACL）转发给常驻进程，MCP 未就绪时自动回退到 Node CLI。`15 ms` 是设计目标而非绝对硬上限，实际耗时会受系统进程调度和磁盘 I/O 影响。排障时可设置环境变量 `ZCODE_ADVISOR_DEBUG=1`，仅向 `stderr` 输出白名单标识符与错误码，不污染 `stdout` 协议通道，也不记录密钥、提示词、路径或 URL。

---

## 致谢与许可

本项目以 [MIT License](LICENSE) 开源，提示词与轨迹序列化逻辑参考并改编自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2)，宿主插件与 Hook 契约对照 [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b) 实现。完整上游许可与依赖声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
