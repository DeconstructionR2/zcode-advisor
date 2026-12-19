# ZCode Advisor

[English](README.en.md) · [MIT License](LICENSE) · [第三方许可说明](THIRD_PARTY_NOTICES.txt)

为 [ZCode](https://github.com/zai-org/ZCode) 打造的双模型顾问插件，思路参考自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) 的 Advisor 工作流：平时用响应快的主模型写代码，关键决策、卡壳或交付前由更强的独立顾问模型审一遍完整上下文。

插件基于 ZCode 官方扩展接口（Hooks + MCP Server + MCP Apps 侧栏）实现，**不修改 ZCode 本体代码**，默认关闭（`off`），主要面向 **Windows x64 与 Linux x64 上的 ZCode Desktop**（Windows 实测 4.2.0，Linux 实测 4.2.1 的 `/opt/ZCode` 安装布局）。

> 注意：这是独立的本地开源插件，并非 ZCode 官方内置功能或官方市场上架条目。

---

## 核心特性

- **零参数全轨迹转发**：主模型只需调用 `advisor({})`，插件自动绑定当前会话，只读拉取完整对话、`<prev_model_think>` 思考过程、工具输入输出及截图（支持已落盘的 `zcode-artifact://` 与实时 Hook / 侧写截图），无需主模型口述摘要。
- **多供应商与协议级推理控制**：支持 OpenAI Chat / Responses、Anthropic Messages、MiniMax、Kimi、Gemini 七种协议适配器，可从 ZCode 一键只读导入供应商，并按协议自动区分推理控制方式（不传参数 / 协议默认 / 思考开关 / 独立档位）。
- **Prompt Cache、结构化结论与会话账本**：按稳定边界切块复用缓存（图片预算与滑动省略计数保持稳定前缀）；`tool` 模式建议带单行 `Verdict: proceed | proceed with changes | stop`（含 `unknown` 非阻塞容错）；侧栏账本展示结论统计、耗时、Token 与缓存命中率，并可按需展开脱敏原文。
- **护栏、超时退避与 fail-open**：内置每回合咨询软上限（4 次）、连续零工具步守卫（2 次）、连续失败熔断（含发送前失败，3 次）及意图空转拦截；终审未完成时面板与快捷按钮提示原因并在下回合告知主模型一次；自动评审超时按 3 / 10 / 30 分钟跨回合冷却（不影响手动咨询，成功咨询或修正配置即清除）；hybrid 工具咨询失败会返还未审步骤，仅压缩无工具步也会进入终审；Hook 鉴权通过后的运行时异常默认 fail-open（`{}` / exit 0）。
- **自动评审恢复**　巡检失败的工作仍待终审，后续巡检保持原有步数间隔。供应商返回 HTTP 401、403 或 404 时，该会话暂停自动评审。检查面板中的凭据、访问权限、模型和服务地址。修正相关配置、重新启用顾问或成功手动咨询后可恢复。
- **官方侧栏 + 可选对话栏按钮**：官方侧栏与 `/advisor` 命令开箱即用；另提供解耦前端挂件，可在主模型选择器左侧挂载顾问快捷按钮。

---

## 快速开始

### 方式一：下载预构建 Release（推荐，免编译）

只需确保 ZCode Desktop 启动环境的 `PATH` 中有 **Node.js 22.16+**（Linux 上用 nvm 时，桌面会话的 `PATH` 也要包含它），无需 GCC 或克隆源码：

1. 从 [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) 下载对应平台的 **`zcode-advisor-vX.Y.Z-win-x64.zip`** 或 **`zcode-advisor-vX.Y.Z-linux-x64.zip`**（可按 `SHA256SUMS.txt` 校验；若当前最新 Release 尚未附带 `linux-x64.zip`，请改用下方源码构建），解压到本地固定目录（如 `D:\zcode-plugins\zcode-advisor` 或 `~/zcode-plugins/zcode-advisor`）。
2. 在 ZCode Desktop 打开 **插件市场 → 添加 → 添加插件市场**，填入解压目录的绝对路径（目录内需直接包含 `marketplace.json`）。
3. 在 **个人 → dev-zcode-advisor → 顾问 · Advisor** 中安装 `zcode-advisor@dev-zcode-advisor`。
4. 在 **设置 → 插件** 确认插件已启用。

> **升级**：覆盖解压新版本后，先在 **插件市场 → 市场源** 刷新，再回到个人市场点击更新或重装（仅刷新市场源不会自动替换已安装副本）。

### 方式二：从源码构建

需要 Node.js 22.x、npm；Windows 上编译原生中继 `native/relay.c` 需 `x86_64-w64-mingw32` MinGW-w64 GCC（可用 `CC` 指定 `gcc.exe` 绝对路径），Linux 无需编译器：

```bash
npm ci
npm run typecheck
npm run build
npm test
```

构建后将 **`dist/marketplace/`** 的绝对路径添加到 ZCode 插件市场（勿填源码根目录，以免宿主复制开发文件），其余安装步骤同上。可选运行 `npm run bench` 测 Windows 独立 Hook 进程耗时。

### 首次配置

1. 新建本地会话，打开右侧 **Advisor** 面板并允许首次读取。
2. 点击 **导入 ZCode 供应商**（只读增量合并，不修改 ZCode 配置），或在 **供应商与凭据** 中手动维护。
3. 核对接口地址、协议、上下文窗口、图片与推理能力。OAuth 和系统密钥链凭据不会被自动提取，缺密钥时请填写 API Key（经 RSA-OAEP 加密传输）或环境变量引用 `${ENV_VAR}`。
4. 选择模型与推理强度，点击 **测试连通性** 通过后再切换工作模式。

---

## 工作模式与命令

### 四种模式对比

| 模式 | 主动调用 `advisor` | 中途每 N 步巡检 | 交付前 `Stop` 终审 | 说明 |
|---|---|---|---|---|
| `off` | 关闭 | 无 | 无 | 默认模式，零模型开销 |
| `tool` | 开启 | 无 | 无 | 首轮注入 `<advisor>` 指南，按需咨询 |
| `proactive` | 关闭 | 开启（1–30 步，默认 5） | 开启 | 自动巡检与交付终审，压缩上下文后优先复查 |
| `hybrid` | 开启 | 可选（默认关闭） | 开启 | 按需咨询 + 交付终审；咨询后无新步骤则跳过重复终审 |

- **作用范围**：在真实会话中修改会同时更新当前会话与新会话默认值（不影响其他已开会话）；在 `draft` 中修改仅更新默认值。
- **超时与取消**：默认 `180000` ms（3 分钟），面板「请求超时」最高可调至 `600000` ms（10 分钟，Hook / 中继 / MCP 同步放大）；切回 `off` 或更换模型/档位会立即中止并作废在途评审。

### `/advisor` 斜杠命令

兼容 `/advisor`、`/zcode-advisor:advisor` 和 `/zcode-advisor/advisor`：

```text
/advisor                          # 查看当前模式、模型、可用性状态与步数
/advisor status                   # 同上
/advisor on                       # 开启顾问（off -> tool）
/advisor off                      # 关闭顾问并中止在途评审
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # 设置巡检步数间隔（1–30）
/advisor mid on|off               # 开关 Hybrid 模式的中途巡检
/advisor model providerId/modelId [effort]
/advisor ask                      # 在 tool / hybrid 模式下立即触发一次咨询（重置本回合额度）
```

> 查看或改配置的控制命令不会清空未审步骤、不会触发紧随的 `Stop` 终审，也不会写入侧写轨迹。

---

## 对话栏快捷按钮（可选）

官方侧栏和 `/advisor` 命令无需挂件即可使用。如需在主模型选择器左侧挂载快捷按钮（支持评审脉冲与窄栏自动折叠为 `28×28` 图标）：

- **已使用 `zcode-pro`（自动挂载）**：自动复用 `127.0.0.1:9333`（可用 `ZCODEPRO_CDP_PORT` 覆盖）；单次测试执行 `node dist/zcode-pro.mjs --once`，停用请设 `ZCODE_ADVISOR_COMPOSER=0`。
- **独立启动（无 `zcode-pro`）**：完全退出 ZCode（含托盘）后运行 **`dist/start-advisor.cmd`**（Windows）或 **`dist/start-advisor.sh`**（Linux），以 `127.0.0.1:9335` 启动并自动挂载（若已有可信 `9335` / `9333` 实例则复用；Linux 冷启动依次查找 `/opt/ZCode/zcode`、`/usr/bin/zcode` 与 `/usr/sbin/zcode`，并要求解析后的真实可执行文件相邻存在 `resources/app.asar`；Linux 9335 冷启动路径尚未在真实环境端到端验证）；手动常驻可用 `node dist/cdp.mjs --port=9335`（支持 `--once`）。
- **本机校验**：连接 CDP 或发送桥接凭据前会校验监听进程。Windows 上要求 `127.0.0.1` 唯一监听进程属于当前用户的 `ZCode.exe`；Linux 上通过只读的 `/proc` 要求该端口唯一监听在 `127.0.0.1`、进程属于当前用户；校验只要求可执行文件名为 `zcode` 且相邻存在 `resources/app.asar`（`/opt/ZCode` 只是安装位置示例之一，不是代码约束）；若同一 socket 被多个当前用户进程共享，则每个持有者都必须是这样的安装，不满足则不挂载。浮层底部的账本入口直接在浮层内展开完整账本。

---

## 快速验证

配置并测通真实供应商后，可按两步确认链路：

1. **Hybrid 与防重复计费**：切到 `hybrid`，发送「请用 Read 查看 README.md，告诉我默认工作模式是什么，然后调用一次 advisor，之后不要再调其他工具，用中文回答」。账本中应仅出现 1 条 `tool` 记录，无多余 `final` 终审。
2. **Proactive 巡检与终审**：切到 `proactive`、步数设 `2`，让主模型连续读取两个文件，第 2 步后应触发巡检；若遗漏需求或存在未验证的完成宣称，`Stop` 终审会返回 `decision: "block"` 与英文纠偏建议（每轮最多打回 2 次，若其他钩子已启动续跑则预留 1 次额度。没有待审工作时直接放行，达到上限后仅记录跳过原因）。

---

## 隐私、安全与技术限制

- **数据披露与脱敏**：开启后外部供应商会收到系统提示词、可见对话、思考块、工具输入输出及截图（仅勾选支持图片时）。发送前、侧写日志和账本原文均经统一脱敏（已存长密钥、常见认证头、结构化工具载荷中的复合/带前缀凭据键、URL 凭据、base64 媒体 URL 与隐藏图片 JSON），同时保留 `local`/`test` 等短占位密钥；仅真实运行时评审包装保留标签，非运行时来源中的 `<advisor-review>` / `<advice>` / `<system-reminder>` 标签会被转义。`PreToolUse` 对 `advisor` 工具自动放行；测试连通性不携带对话历史。请勿在聊天或命令参数中粘贴密钥。
- **本地存储**：数据存于 `${ZCODE_PLUGIN_DATA}`（开发默认 `~/.local/share/zcode-advisor`），含 `config.json`、仅限当前用户可读的 `secrets.json`（非磁盘加密）、`state.sqlite`、会话侧写 JSONL、`bridge.json` 和 `relay/`。`off` 模式下仍会本地记录侧写以便恢复且目前无自动过期，请勿公开分享该目录。
- **只读宿主库与回退**：以 `mode=ro` 并发只读 `~/.zcode/cli/db/db.sqlite`，绝不写宿主库；不可读或表结构变更时自动回退至末尾 16 MiB 侧写日志，并向顾问显式声明可能缺少完整系统提示词与思考块。
- **上下文、图片与语言**：单行/总历史硬上限 8 MiB / 48 MiB；默认按 200k token 预算裁剪（必留内容超限时扩展至模型窗口），中间省略标为 `[omitted N messages]`；超 128k 字符的 `tool_result` 先脱敏再做稳定首尾截断（16k+16k，小窗口溢出时收紧至 32k），`<prev_model_think>` 原样保留。单次最多 12 张图、单张 5 MiB、合计 16 MiB；图片预算保持既有前缀槽位不变，滑动窗口省略计数做滞回量化以降低 Prompt Cache 前缀抖动。顾问输出强制英文（保留引号与代码原语），会话内限 300 / 199 词，主模型仍按用户语言回复。
- **协议、代理与防回退**：
  - Base URL 约定：Chat / Responses 通常带 `/v1`；Anthropic / MiniMax Messages 填服务根或 `/anthropic`（自动补 `/v1/messages`）；Gemini 默认 `/v1beta`。已存凭据的供应商换端点需新建 ID 或先删除旧供应商。
  - 支持 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`；`127.0.0.1` / `localhost` / `[::1]` 显式网关直连；拒绝未放行的私网地址、云元数据地址与重定向。
  - 绝不静默回退到主模型：同供应商同模型必须具备并发送独立推理档位（仅思考开关不算；主模型档位未知时需显式选 `high` / `xhigh` / `max`）。
- **Hook 中继与诊断**：Windows 通过私有命名管道 `relay.exe` 转发，MCP 未就绪时自动回退 Node CLI；Linux 不使用原生中继，Hook 直接由 Node CLI 处理（实测每个事件约 80 ms；SessionStart / UserPromptSubmit / PreToolUse 超时 5000 ms，PostToolUse / PostToolUseFailure / Stop 为 600000 ms）。排障可设 `ZCODE_ADVISOR_DEBUG=1`，仅向 `stderr` 输出白名单标识符与错误码，不记录密钥、正文或路径。

---

## 审计与修复记录

2026-12-17 的完整只读审计与两轮跨模型修复记录见 [2026-12-17-full-audit.md](docs/2026-12-17-full-audit.md) 与 [2026-12-17-fix-review-record.md](docs/2026-12-17-fix-review-record.md)。

---

## 致谢与许可

基于 [MIT License](LICENSE) 开源。提示词与轨迹序列化参考并改编自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2)，宿主集成对照 [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b) 实现。完整声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
