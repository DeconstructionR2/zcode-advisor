# ZCode Advisor

[English](README.en.md) · [MIT License](LICENSE) · [第三方许可说明](THIRD_PARTY_NOTICES.txt)

给 [ZCode](https://github.com/zai-org/ZCode) 用的双模型顾问插件，思路参考自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code)。

平时让快模型写代码，遇到拿不准的设计决策、排查卡壳，或者准备交活前，把完整上下文交给更强的独立模型帮你把一遍关。

完全基于 ZCode 官方插件接口（Hooks + MCP + 侧栏面板）实现，**不修改 ZCode 本体**，安装后默认关闭（`off`），支持 **Windows x64 和 Linux x64 桌面端**（Windows 实测 4.2.0，Linux 实测 4.2.1 `/opt/ZCode` 布局）；**macOS** 提供实验性核心支持（Hooks + MCP + 侧栏面板复用 `linux-x64` 包，暂不含对话栏快捷按钮；尚未经过 macOS CI 与真机端到端验收，Apple Silicon 与 Intel 均无原生组件，欢迎 macOS 用户反馈）。

> 独立社区开源插件，不是 ZCode 官方内置功能或官方市场上架条目。

---

## 为什么装它

- **完整上下文直传，不靠主模型转述**：主模型只需调一下 `advisor({})`，插件会自动带上当前会话的对话、思考过程、工具输出和截图，避免主模型自己总结漏掉关键细节。
- **主流模型都能接**：支持 OpenAI（Chat / Responses）、Anthropic、MiniMax（Chat / Anthropic）、Kimi、Gemini 七种协议，可以一键只读导入 ZCode 已有供应商，并按协议传对推理档位或思考开关。
- **省 Token、账目透明**：尽量复用 Prompt Cache；手动请教时先给明确结论（`proceed` / `proceed with changes` / `stop`），侧栏账本直接显示次数、耗时、Token、缓存命中率和脱敏后的原文。
- **有护栏、不卡主流程**：自带调用上限、超时歇息和鉴权异常自动暂停；就算插件自身出故障也默认放行，不会卡死你正在干的活。
- **开箱即用**：装好就能用右侧 **Advisor** 面板和 `/advisor` 命令，也可以按需在输入框模型选择器旁边挂一个状态快捷按钮。

---

## 安装与上手

### 方式一：直接下载 Release（推荐）

只要 ZCode Desktop 能找到 **Node.js 22.16+**（Linux 用 nvm 时，桌面会话的 `PATH` 也要带上；macOS 仍需在登录 shell 或 Homebrew `PATH` 中安装 Node.js 22.16+——ZCode 自带的 Node 回退仅覆盖 MCP，不覆盖 Hooks），不需要装任何编译器：

1. 去 [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) 下载对应平台的 **`zcode-advisor-vX.Y.Z-win-x64.zip`** 或 **`zcode-advisor-vX.Y.Z-linux-x64.zip`**（macOS 直接复用 `linux-x64` 包，不含原生二进制；可对照 `SHA256SUMS.txt` 校验），解压到一个固定目录（如 `D:\zcode-plugins\zcode-advisor` 或 `~/zcode-plugins/zcode-advisor`）。
2. 在 ZCode Desktop 里打开 **插件市场 → 添加 → 添加插件市场**，填入解压目录的绝对路径（目录里直接有 `marketplace.json`）。
3. 在 **个人 → dev-zcode-advisor → 顾问 · Advisor** 安装 `zcode-advisor@dev-zcode-advisor`。
4. 去 **设置 → 插件** 确认已经启用。

> **升级方式**：直接覆盖解压后，先在 **插件市场 → 市场源** 点刷新，再回个人市场更新或重装（只点刷新不会自动替换已装版本）。

### 方式二：从源码构建

需要 Node.js 22.16+（跑测试需要 22.22.2+，如 22.x / 24.x / 26.x；`npm test` 会先自动构建）和 npm。Windows 编译原生中继 `native/relay.c` 还需 `x86_64-w64-mingw32` MinGW-w64 GCC（可用 `CC` 指定 `gcc.exe` 路径）；Linux 与 macOS 不需要编译器（macOS 测试套兼容修复与 CI 尚在待办中，见 [docs/roadmap.md](docs/roadmap.md)）：

```bash
npm ci
npm run typecheck
npm run build
npm test
```

构建完成后，把 **`dist/marketplace/`** 的绝对路径加进插件市场（注意不是仓库根目录），其余步骤同上。Windows 上还可以跑 `npm run bench` 测独立 Hook 耗时。

### 首次配置

1. 新建一个本地会话，打开右侧 **Advisor** 面板并允许首次读取。
2. 点 **导入 ZCode 供应商**（只读合并，不会改 ZCode 原配置），或在 **供应商与凭据** 里手动添加。
3. 核对接口地址、协议、上下文窗口、图片支持和推理选项。OAuth 和系统密钥链不会自动提取，缺 Key 时直接填 API Key（RSA-OAEP 加密传输）或 `${ENV_VAR}`。
4. 选好顾问模型和推理档位，点 **测试连通性** 通过后再开启模式。

---

## 模式选择与常用命令

大多数人日常直接用 **`hybrid`**（平时按需问，交活前顺手把关）或 **`tool`**（完全按需问）就够了：

| 模式 | 主模型按需问 | 干活中途每 N 步抽查 | 交活前终审 | 适合场景 |
|---|---|---|---|---|
| `off` | 关 | 关 | 关 | 默认状态，零额外模型开销 |
| `tool` | 开 | 关 | 关 | 遇到难决策或卡壳时手动问 |
| `proactive` | 关 | 开（1–30 步，默认 5） | 开 | 全自动中途抽查 + 交活把关 |
| `hybrid` | 开 | 可选（默认关） | 开 | 按需请教 + 交活兜底；刚问过且没新改动就不重复审 |

### `/advisor` 命令

支持 `/advisor`、`/zcode-advisor:advisor` 和 `/zcode-advisor/advisor`：

```text
/advisor                          # 查看当前模式、模型、状态和步数
/advisor status                   # 同上
/advisor on                       # 开启（off -> tool）
/advisor off                      # 关闭并立即取消正在跑的评审
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # 设置中途抽查间隔（1–30）
/advisor mid on|off               # 开关 Hybrid 中途抽查
/advisor model providerId/modelId [effort]
/advisor ask                      # 在 tool / hybrid 模式下立刻问一次（同时重置本轮额度）
```

> 查询状态和改配置的命令不会清掉未审步数、不会触发终审，也不会写进本地侧写日志。

### 平时会遇到的自动保护机制

- **配置范围与超时**：在真实会话里改设置会同时存成新会话默认值，不影响其他已打开的会话；在 `draft` 里改只改默认值。默认请求超时 3 分钟（面板最高可调到 10 分钟），切回 `off` 或换模型会立刻取消正在进行的评审。
- **防刷爆与防死循环**：
  - `tool` 模式每回合最多问 4 次（没做新动作连问 2 次或连败 3 次会暂停，新回合或 `/advisor ask` 重置）。
  - 交活前终审每轮最多打回 2 次（如果已有其他钩子触发续跑，会预留 1 次额度）；中途抽查失败的工作也不会丢，交活前照样会终审。
  - 多个会话同时跑时，全局最多并发 4 个顾问请求，满了直接跳过，不扣费也不卡主流程。
- **卡壳提醒与报错指引**：
  - 同一个工具连续报一样的错（2 次以上）时，`tool`/`hybrid` 模式会免费给主模型一条简短提示（每段最多 2 次，零模型开销），提醒它换思路或问顾问。
  - 自动评审连续失败多了（连续 3 次，或近 10 次失败 ≥ 6 次且占比 ≥ 50%），面板和 `/advisor status` 会实时显示故障分类和修法，后续对话里也会按 `1h / 3h / 6h / 24h` 逐步放慢频率提醒。
- **限流、超时与鉴权暂停**：
  - 偶发的 HTTP 429 / 408 / 502 / 503 / 504 会自动退避重试一次（尊重并封顶 `Retry-After`）。
  - 老超时（3 / 10 / 30 分钟）或持续限流（1 / 5 / 15 分钟）会跨回合暂停自动评审，但不影响你手动问。
  - 遇到 HTTP 401 / 403 / 404 会暂停该会话的自动评审。修好配置后，通过 **测试连通性**、点面板 **恢复自动评审** 或运行 `/advisor on`（或先关再开）即可恢复；`tool`/`hybrid` 模式下手动问通一次也能自动恢复。
- **按需补看文件与子智能体支持**：
  - `tool` 模式下，如果长对话里关键上下文被折叠了，顾问可以向插件申请补看一小段历史消息或工作区内的普通源码/配置文件（最多 1 轮，先脱敏再截取，拒绝 `.env`、私钥、不支持的文件类型和工作区外路径）。
  - `tool`/`hybrid` 模式下，ZCode 子智能体也可以在受限额度内调用顾问（单子智能体最多 2 次、连败 2 次止损，单父回合所有子智能体合计最多 8 次），统一记在父会话账本里并标为「子智能体咨询」。

---

## 快速验证

配好模型并测通连通性后，两步就能确认装好了：

1. **验证 `hybrid` 不重复审**：切到 `hybrid`，发一句「请用 Read 查看 README.md，告诉我默认工作模式是什么，然后调用一次 advisor，之后不要再调其他工具，用中文回答」。账本里应该只有 1 条 `tool` 记录，不会再多跑一次 `final`。
2. **验证 `proactive` 巡检和终审**：切到 `proactive`、步数设 `2`，让主模型连续读两个文件，第 2 步后应触发一次中途抽查；如果漏了要求或没验证就宣称完成，交活前终审会打回并给出英文纠偏建议。

---

## 对话栏快捷按钮（可选）

不装挂件也能完整使用侧栏和 `/advisor`。如果想在主模型选择器左边加一个带状态动画的快捷按钮（窄栏自动缩成图标，点开直接看账本；目前仅支持 Windows x64 与 Linux x64，macOS 暂不支持）：

- **已经装了 `zcode-pro`**：会自动复用 `127.0.0.1:9333`（可用 `ZCODEPRO_CDP_PORT` 改端口）。想手动试挂跑 `node dist/zcode-pro.mjs --once`，不想自动挂设 `ZCODE_ADVISOR_COMPOSER=0`。
- **独立启动（没装 `zcode-pro`）**：先完全退出 ZCode（含托盘），运行 **`dist/start-advisor.cmd`**（Windows）或 **`dist/start-advisor.sh`**（Linux），会用 `127.0.0.1:9335` 拉起并挂载（已有可信实例则直接复用；Linux 9335 冷启动路径目前尚未在真机端到端验收）。手动常驻跑 `node dist/cdp.mjs --port=9335`（支持 `--once`）。
- **本机校验**：挂载前会校验监听进程归当前用户且是真实 ZCode 安装（Windows 查 `ZCode.exe`，Linux 只读 `/proc` 查 `zcode` 且相邻存在 `resources/app.asar`），校验不过绝不挂载。

---

## 隐私、安全与数据清理

- **会发给外部模型什么**：开启后，所选顾问供应商会收到对话内容、思考过程、工具输入输出和截图（仅勾选支持图片时）；测试连通性不发对话历史。发出前和落盘前会自动打码已配置密钥、常见服务商令牌/JWT、PEM 私钥、认证头、常见凭据字段（含 YAML 列表和配置文件里的裸 `token`）、URL 密码和内嵌 base64 媒体，并转义伪造的评审标签。**注意**：脱敏基于模式与字段名规则，没法穷尽所有自定义字段名，仍请不要在聊天、命令或明文仓库文件里存放真实生产密钥。
- **本地存在哪、怎么清理**：所有插件数据都在 `${ZCODE_PLUGIN_DATA}`（开发默认 `~/.local/share/zcode-advisor`），包括配置、SQLite 状态/账本和会话侧写。`secrets.json` 仅限当前用户可读但**没有磁盘加密**，请勿分享这个目录。插件每天最多自动清理一次：超过 **30 天**没动过的旧会话和侧写会被回收，活跃会话的账本保留最新 **500 条**，超 24 小时的孤儿临时文件也会自动清掉。
- **不改 ZCode 数据**：只以只读模式读取 `~/.zcode/cli/db/db.sqlite`，绝不写入；读不到时自动回退到本地侧写日志并提示顾问上下文可能不全。
- **绝不暗中降级 & 回复语言**：不会静默退回主模型——顾问和主模型相同时，必须配更高的推理档位（纯思考开关不算）。顾问固定用英文回复（方便保留原文引用），主模型仍然用你的语言答复。

<details>
<summary>展开查看完整技术边界、接口规则与排障说明</summary>

- **上下文与图片上限**：
  - 读取上限单行 8 MiB / 总计 48 MiB；默认按 200k Token 自动裁剪（必要时扩到模型窗口），超预算时优先保留中途真实用户要求，并维持 Prompt Cache 前缀稳定。
  - 超 128k 字符的单条工具结果会先脱敏再保留首尾（溢出时收紧到 32k），`<prev_model_think>` 原样保留。
  - 单次最多附带 12 张图（单张 5 MiB、总计 16 MiB）；顾问回复限 300 词（自动评审 199 词）。
  - `off` 模式下本地侧写仍会记录（已脱敏），方便中途开启时补上上下文。
- **占位符 Key 守卫**：导入或保存凭据时会自动拦截 `sk-REPLACE-ME`、`YOUR API KEY`、`change me`、`api-key-here` 等常见占位符，同时放行 `local`、`test`、`none` 这类本地网关短密钥。
- **接口地址与网络代理**：
  - Base URL：Chat / Responses 一般带 `/v1`；Anthropic / MiniMax Messages 填服务根或 `/anthropic`（自动补 `/v1/messages`）；Gemini 默认 `/v1beta`。已存密钥的供应商想换地址，请新建 ID 或先删旧项。
  - 支持 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`；显式本机网关（`127.0.0.1` / `localhost` / `[::1]`）直连，拦截未放行私网、云元数据地址和 HTTP 重定向。代理本身也必须是回环或公网地址：指向局域网或内网主机名的代理会被直接拒绝，不会回退直连。
- **中继与排障**：
  - Windows 用私有命名管道 `relay.exe` 转发 Hook（MCP 未就绪时自动退回 Node CLI）；Linux 与 macOS 直接走 Node CLI（Linux 实测每事件约 80 ms；短 Hook 超时 5 秒，评审 Hook 超时 10 分钟）。`PreToolUse` 仅对 `advisor` 工具自动放行。
  - 排障设 `ZCODE_ADVISOR_DEBUG=1`，只在 `stderr` 输出错误码与标识符，不打印密钥、正文或本机路径。

</details>

---

## 路线图与开发记录

- 权威总账（已闭环功能、产品裁决、测试债、发版前真机验收项与已否决方案）：[docs/roadmap.md](docs/roadmap.md)
- 架构评估与性能优化建议：[docs/2026-12-27-architecture-and-performance-assessment.md](docs/2026-12-27-architecture-and-performance-assessment.md)；阶段 1 脱敏修复批次的验收标准与已知限制：[docs/2026-12-28-phase1-acceptance.md](docs/2026-12-28-phase1-acceptance.md)。
- 历史工作记录已归档清理：`2026-12-16` 至 `2026-12-17` 的记录可用 `git show da10583:docs/<文件名>` 查看；`2026-12-22` 至 `2026-12-27` 的代码复核、生态调研、阶段记录与工程调优交接记录可用 `git show ec310d4:docs/<文件名>` 查看（清单见路线图第 7.4 与 7.5 节）。

---

## 致谢与许可

基于 [MIT License](LICENSE) 开源。提示词与轨迹序列化参考并改编自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2)，宿主集成对照 [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b) 实现。完整第三方声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
