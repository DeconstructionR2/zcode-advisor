# ZCode Advisor

[English](README.en.md) · [更新日志](CHANGELOG.md) · [MIT License](LICENSE) · [第三方许可说明](THIRD_PARTY_NOTICES.txt)

给 [ZCode](https://github.com/zai-org/ZCode) 用的双模型顾问插件，思路参考自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code)。

平时让快模型写代码，遇到拿不准的设计决策、排查卡壳，或者准备交活前，让更强的独立模型带着**完整上下文**帮你把一遍关。

完全基于 ZCode 官方插件接口实现，**不修改 ZCode 本体**，安装后默认关闭（`off`）。支持 **Windows** 与 **Linux** 桌面端；**macOS**（Apple Silicon / Intel）提供实验性核心支持（独立提供 `macos.zip` 发布包，暂不含对话栏快捷按钮）。

> 独立社区开源插件，不是 ZCode 官方内置功能或官方市场上架条目。

---

## 它能帮你做什么

- **完整上下文直传，不怕转述漏细节**：主模型只需调用 `advisor`，插件会自动把当前会话的对话、思考过程、工具输出和截图一并交给顾问，不用主模型自己写摘要。
- **自由混搭主流模型**：支持 OpenAI（Chat / Responses）、Anthropic、MiniMax（Chat / Anthropic）、Kimi、Gemini；一键导入 ZCode 已有供应商，快速配好模型和推理档位。
- **省 Token、账目清清楚楚**：尽量复用 Prompt Cache；手动请教时先给明确结论（`proceed` / `proceed with changes` / `stop`），侧栏账本直接看调用次数、耗时、Token、缓存命中率和脱敏后的顾问原文。
- **不卡主流程**：自带防刷爆、自动重试与异常歇息机制；即便网络或插件自身出故障，也默认放行主会话，不会卡死你正在干的活。

---

## 三分钟上手

前提：系统里已安装 **Node.js 22.16+**，且 ZCode Desktop 启动时能找到它（macOS 需装在登录 shell 或 Homebrew `PATH`，Linux 用 nvm 时需确保桌面会话带上 `PATH`；不需要任何编译器）。

### 1. 下载并安装

1. 去 [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) 下载对应平台的压缩包：
   - Windows：`zcode-advisor-vX.Y.Z-win-x64.zip`
   - Linux：`zcode-advisor-vX.Y.Z-linux-x64.zip`
   - macOS（Apple Silicon / Intel 通用）：`zcode-advisor-vX.Y.Z-macos.zip`（无原生二进制，与 Linux 包内容一致）
2. 解压到一个固定目录（如 `D:\zcode-plugins\zcode-advisor` 或 `~/zcode-plugins/zcode-advisor`）。
3. 在 ZCode Desktop 打开 **插件市场 → 添加 → 添加插件市场**，填入刚才解压目录的绝对路径。
4. 在 **个人 → dev-zcode-advisor → 顾问 · Advisor** 点击安装，并到 **设置 → 插件** 确认已启用。

> **如何升级**：把新版压缩包覆盖解压到同一目录，先到 **插件市场 → 市场源** 点刷新，再回个人市场点击更新或重装（只点刷新不会自动替换已装版本）。

### 2. 配置顾问模型

1. 新建一个本地会话，打开右侧 **Advisor** 面板并允许首次读取。
2. 点 **导入 ZCode 供应商**（只读导入，不会改 ZCode 原配置），或在 **供应商与凭据** 里手动添加。
3. OAuth 和系统密钥链不会自动提取，缺 Key 时直接填 API Key 或 `${ENV_VAR}`。
4. 选好顾问模型与推理档位，点 **测试连通性** 通过后再开启工作模式。

### 3. 挑个模式开始用

大多数人直接选 **`hybrid`**（平时按需问，交活前顺手兜底）或 **`tool`**（完全按需问）就够了。

---

## 工作模式与常用命令

| 模式 | 主模型按需问 | 干活中途抽查 | 交活前终审 | 适合场景 |
|---|---|---|---|---|
| `off` | 关 | 关 | 关 | 默认状态，零额外模型开销 |
| `tool` | 开 | 关 | 关 | 遇到难决策或排查卡壳时主动问 |
| `proactive` | 关 | 开（默认每 5 步） | 开 | 全自动中途抽查 + 交活把关 |
| `hybrid` | 开 | 可选（默认关） | 开 | 按需请教 + 交活兜底；刚问过且没新改动就不重复审 |

在输入框里可以直接用 `/advisor` 快捷控制（也支持 `/zcode-advisor:advisor`）：

```text
/advisor                          # 查看当前模式、模型、状态和未审步数
/advisor on                       # 开启（默认切到 tool）
/advisor off                      # 关闭并立即取消正在跑的评审
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # 设置中途抽查步数（1–30）
/advisor mid on|off               # 开关 hybrid 的中途抽查
/advisor model providerId/modelId [effort]
/advisor ask                      # 立刻请顾问看一次（tool / hybrid 模式）
```

> 查状态和改配置的命令不会打乱步数、不会触发终审，也不会写入对话记录。

---

## 日常体验与省心保护

- **不会互相死磕**：单回合提问次数、交活前打回次数和多会话并发数都有合理上限；关掉插件或切换模型会立刻中止正在跑的请求。
- **卡壳免费提醒**：如果主模型用同一个工具反复报一样的错，`tool` / `hybrid` 模式会免费给它一条简短提示，提醒它换思路或问顾问（不消耗顾问 Token）。
- **异常自动应对**：遇到偶发限流或网关波动会自动重试一次；频繁超时或限流会自动短暂歇息，不影响你手动问；遇到密钥或权限错误会暂停自动评审并在面板里给出修复建议，修好测通即可恢复。
- **长对话也能看清重点**：对话太长自动裁剪时，会优先保住你中途提的新要求；在 `tool` 模式下，顾问还能向插件申请补看一小段被折叠的历史或工作区内的普通源码/配置文件（自动拒绝 `.env`、私钥与工作区外路径）。
- **支持子智能体**：在 `tool` / `hybrid` 模式下，ZCode 派出的子智能体也能在受限额度内向顾问请教，账目统一汇总在父会话面板里。
- **可选：对话栏快捷按钮**：不装挂件也能完整使用侧栏与 `/advisor`。如果希望输入框模型选择器旁边多一个带状态动画的小按钮（支持 Windows / Linux，暂不支持 macOS）：
  - 已装 `zcode-pro` 会自动接入；
  - 没装 `zcode-pro` 时，彻底退出 ZCode（含托盘），运行解压目录里的 **`dist/start-advisor.cmd`**（Windows）或 **`dist/start-advisor.sh`**（Linux）即可拉起并挂载。

---

## 隐私、安全与数据清理

- **会发给外部模型什么**：开启后，仅向你选定的顾问模型发送当前会话内容、思考过程、工具输出和截图（仅在勾选图片支持时）；测试连通性不发任何对话历史。
- **自动脱敏与边界**：发送和本地保存前会自动打码常见厂商密钥、令牌/JWT、PEM 私钥、认证头、`Cookie` / `Set-Cookie`、常见凭据字段（含 YAML 列表，以及顾问按需补看配置文件时的裸 `token`）、URL 密码与内嵌 Base64 图片。脱敏基于规则，没法穷尽所有自定义字段名，**仍请不要在聊天、命令或明文文件里直接存放真实生产密钥**。
- **只读不改宿主、定期自动清理**：只以只读方式读取 ZCode 会话数据库，绝不写入；插件自身配置、账本和侧写保存在本地插件数据目录（`secrets.json` 仅限当前用户可读，但**没有磁盘加密**，请勿分享此目录）。后台每天最多清理一次，超过 30 天未活跃的旧会话记录会自动回收。
- **不暗中降级 & 回复语言**：不会悄悄退回主模型——顾问和主模型相同时，必须配更高的推理档位。顾问固定用英文回复（方便精确引用原文和代码），主模型仍按你的语言回答。

---

## 进阶与开发者说明

<details>
<summary>从源码构建、运行测试与两步快速验证</summary>

### 从源码构建

需要 **Node.js 22.16+**（运行全量测试需 **22.22.2+**，如 22 / 24 / 26；`npm test` 会先自动构建）与 npm。Windows 编译原生中继 `native/relay.c` 需 `x86_64-w64-mingw32` MinGW-w64 GCC（可用 `CC` 指定 `gcc.exe` 路径）；Linux 与 macOS 无需编译器：

```bash
npm ci
npm run typecheck
npm run build
npm test
```

构建完成后，在 ZCode 插件市场中添加 **`dist/marketplace/`** 的绝对路径（注意不是仓库根目录），其余安装步骤相同。Windows 上还可运行 `npm run bench` 测试独立 Hook 耗时。

### 两步快速验证

配好真实供应商并测通连通性后：

1. **验证 `hybrid` 不重复审**：切到 `hybrid`，发一句「请用 Read 查看 README.md，告诉我默认工作模式是什么，然后调用一次 advisor，之后不要再调其他工具，用中文回答」。账本应只有 1 条 `tool` 记录，不会再多跑一次 `final`。
2. **验证 `proactive` 抽查与终审**：切到 `proactive`、步数设 `2`，让主模型连续读两个文件，第 2 步后应触发中途抽查；若遗漏要求或未验证就宣称完成，交活前终审会打回并给出英文纠偏建议。

</details>

<details>
<summary>完整技术参数、平台边界、网络代理与排障</summary>

- **平台验证状态**：
  - Windows x64（实测 ZCode 4.2.0）与 Linux x64（实测 4.2.1 `/opt/ZCode` 布局；Linux 9335 独立冷启动路径尚未在真机端到端验收）。
  - macOS：核心功能（Hooks + MCP + 侧栏面板）已通过 Apple Silicon 与 Intel CI 门禁，尚未经真机桌面端端到端验收；需在登录 shell 或 Homebrew `PATH` 安装 Node.js 22.16+（ZCode 自带的 Node 回退仅覆盖 MCP，不覆盖 Hooks）。Linux 使用 nvm 时同样需保证桌面会话 `PATH` 可找到 Node。
- **配置范围与保护阈值**：
  - 在真实会话里改设置会同步保存为新会话默认值，不影响其他已打开的会话；在 `draft` 里改只改默认值。请求默认超时 3 分钟（面板最高可调至 10 分钟）。
  - `tool` 每回合最多问 4 次（连续零工具步 2 次或连败 3 次暂停，新回合或 `/advisor ask` 重置）；`Stop` 终审每轮最多打回 2 次；全局并发上限 4；子智能体单实例上限 2 次 / 连败 2 次止损 / 单父回合合计上限 8 次；卡关免费提示每段最多 2 次。
  - 瞬时 HTTP 429 / 408 / 502 / 503 / 504 自动退避重试一次（尊重并封顶 `Retry-After`）；超时冷却 `3 / 10 / 30` 分钟、限流冷却 `1 / 5 / 15` 分钟；连续失败 `≥ 3` 次或近 10 次失败 `≥ 6` 次且占比 `≥ 50%` 触发 `1h / 3h / 6h / 24h` 节流健康告警；HTTP 401 / 403 / 404 停机可通过「测试连通性」、面板「恢复自动评审」、`/advisor on` 或手动问通恢复。
- **上下文、图片与本地清理上限**：
  - 读取上限单行 8 MiB / 总计 48 MiB；默认按 200k Token 自动裁剪（必要时扩到模型窗口），超 128k 字符单条工具结果先脱敏再首尾截断（溢出时收紧到 32k），`<prev_model_think>` 原样保留。
  - 单次最多附带 12 张图（单张 5 MiB、总计 16 MiB）；顾问回复限 300 词（自动评审 199 词）；`off` 模式下本地侧写仍会记录（已脱敏）以便中途开启时衔接上下文。
  - 插件数据位于 `${ZCODE_PLUGIN_DATA}`（开发默认 `~/.local/share/zcode-advisor`）；面板提交的 API Key 在传输时经 RSA-OAEP 加密封装；自动清理保留活跃会话最新 500 条账本并清理 30 天超龄会话与 24 小时孤儿 `.tmp` 文件。
- **占位符 Key、接口地址与代理**：
  - 自动拦截 `sk-REPLACE-ME`、`YOUR API KEY`、`change me`、`api-key-here` 等占位符，放行 `local`、`test`、`none` 等本地网关短密钥。
  - Base URL：Chat / Responses 一般带 `/v1`；Anthropic / MiniMax Messages 填服务根或 `/anthropic`（自动补 `/v1/messages`）；Gemini 默认 `/v1beta`。已存密钥的供应商想换地址，请新建 ID 或先删旧项。
  - 支持 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`；本机回环（`127.0.0.1` / `localhost` / `[::1]`）直连，拦截未放行私网、云元数据地址和 HTTP 重定向；代理本身必须位于回环或公网地址，局域网/内网代理直接拒绝且不回退直连。
- **快捷按钮与中继排障**：
  - `zcode-pro` 默认复用 `127.0.0.1:9333`（`ZCODEPRO_CDP_PORT` 覆盖；手动试挂 `node dist/zcode-pro.mjs --once`，禁用自动挂设 `ZCODE_ADVISOR_COMPOSER=0`）；独立模式用 `127.0.0.1:9335`（手动常驻 `node dist/cdp.mjs --port=9335`）。挂载前强制校验监听进程归属当前用户且为真实 ZCode 安装（Windows 查 `ZCode.exe`，Linux 只读 `/proc` 查 `zcode` 且相邻存在 `resources/app.asar`）。
  - Windows 用私有命名管道 `relay.exe` 转发 Hook（未就绪时自动退回 Node CLI）；Linux 与 macOS 直接走 Node CLI（Linux 实测约 80 ms/事件；短 Hook 超时 5 秒，评审 Hook 超时 10 分钟）；`PreToolUse` 仅对 `advisor` 自动放行。
  - 排障可设 `ZCODE_ADVISOR_DEBUG=1`，只在 `stderr` 输出错误码与标识符，不打印密钥、正文或本机路径。
- **路线图与开发文档**：
  - 权威路线图与产品裁决：[docs/roadmap.md](docs/roadmap.md)
  - 架构评估与性能优化记录：[docs/2026-12-27-architecture-and-performance-assessment.md](docs/2026-12-27-architecture-and-performance-assessment.md)
  - 阶段 1 脱敏验收清单与已知限制：[docs/2026-12-28-phase1-acceptance.md](docs/2026-12-28-phase1-acceptance.md)
  - 历史归档记录：`2026-12-16` 至 `12-17` 可用 `git show da10583:docs/<文件名>` 查看，`2026-12-22` 至 `12-27` 可用 `git show ec310d4:docs/<文件名>` 查看（清单见路线图第 7.4 与 7.5 节）。

</details>

---

## 致谢与许可

基于 [MIT License](LICENSE) 开源。提示词与轨迹序列化参考并改编自 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2)，宿主集成对照 [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b) 实现。完整第三方声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
