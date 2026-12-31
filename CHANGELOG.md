# 更新日志（Changelog）

本文件记录 ZCode Advisor 每个公开版本的用户可见变更与重要安全/稳定性修复，按时间倒序排列，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

---

## [Unreleased]

---

## [v0.3.1] - 2027-01-01

> 对应 [#4](https://github.com/DeconstructionR2/zcode-advisor/pull/4)–[#14](https://github.com/DeconstructionR2/zcode-advisor/pull/14)，聚焦脱敏专项闭环与冻结、macOS 实验性核心支持、工程门禁加固及文档焕新。

### 新增
- **macOS 实验性核心支持与三端 CI**（[#10](https://github.com/DeconstructionR2/zcode-advisor/pull/10)、[#11](https://github.com/DeconstructionR2/zcode-advisor/pull/11)）：
  - 核心功能（Hooks + MCP + 侧栏面板）支持 macOS（Apple Silicon / Intel 通用，无原生二进制），同步提供独立安装包 `zcode-advisor-v0.3.1-macos.zip`（与 `linux-x64.zip` 内容一致）；对话栏快捷按钮暂不支持，真机桌面端端到端验收待社区反馈。
  - 修复测试中的平台路径与自签名证书生成（兼容 Apple LibreSSL / OpenSSL / Windows Git OpenSSL），将 CI 扩展至 Windows / Linux / macOS arm64（Node 22 / 24 / 26）与 macOS Intel（Node 24），并统一设置 20 分钟作业超时。

### 修复与安全加固（脱敏专项闭环，脱敏新特性至此冻结）
- **常见现实密钥与 `.env` 脱敏补缺**（[#12](https://github.com/DeconstructionR2/zcode-advisor/pull/12)）：
  - 补齐 11 类常见厂商密钥前缀：Stripe 下划线形态（`sk_live_` / `sk_test_`）、Hugging Face（`hf_`）、Tavily（`tvly-` / `tvly-dev-` / `tvly-prod-`）、Groq（`gsk_`）、Perplexity（`pplx-`）、Webhook（`whsec_`）、Notion（`secret_` / `ntn_`）、Vercel（`vercel_`）、Firecrawl（`fc-`）、Replicate（`r8_`），同时收紧短前缀长度与字符集以防误伤代码标识符。
  - 补齐 `.env` 与配置中常见的 `*_SECRET`、`*_TOKEN`、`*_KEY` 后缀变量名，并显式放行 `sort_key`、`public_key`、`primary_key`、`foreign_key`、`partition_key`、`cache_key`、`idempotency_key`、`routing_key`、`storage_key`、`next_token`、`page_token`、`max_tokens`、`input_tokens`、`output_tokens` 等非凭据字段。
  - 补齐 `curl -v` 调试输出里的 `> Cookie:` 与 `< Set-Cookie:` 头脱敏，并改准 README 中关于「顾问按需补看配置文件时打码裸 `token`」的说明。
- **`Cookie` / `Set-Cookie` 三通道脱敏**（[#9](https://github.com/DeconstructionR2/zcode-advisor/pull/9)）：覆盖结构化字段、带引号值与 JSON 数组、以及显式 HTTP 头行（含折行与 JSON 转义续行），并维持单遍线性扫描。
- **折行认证头与多层转义修复**（[#6](https://github.com/DeconstructionR2/zcode-advisor/pull/6)、[#7](https://github.com/DeconstructionR2/zcode-advisor/pull/7)、[#8](https://github.com/DeconstructionR2/zcode-advisor/pull/8)）：
  - 覆盖 `Digest` / `OAuth` / `AWS4-HMAC-SHA256` / `Hawk` 参数化 `Authorization` 头的折行续行，并消除跨块拼接处的人为空行；
  - 将转义引号解析升级至嵌套深度 0–4，修复兜底重扫误吞 `</tool_call>` 标签的问题；
  - 消除媒体脱敏在超长连续反斜杠串上的平方级耗时卡顿（20 万反斜杠由 ~24 秒降至 < 1 毫秒）。
- **脱敏架构统一与特性冻结**（[#13](https://github.com/DeconstructionR2/zcode-advisor/pull/13)）：
  - 将单串 `redactCredentials` 从七遍串行切换为与多块路径一致的并行并集收集，修复多类前序收集器吞键导致的下一行漏脱敏，并在合并重叠区间时保持引号配平与两遍幂等；补齐历史存活守卫测试锚点，脱敏器新特性至此冻结。

### 工程与文档
- **工程门禁与版本源统一**（[#4](https://github.com/DeconstructionR2/zcode-advisor/pull/4)、[#5](https://github.com/DeconstructionR2/zcode-advisor/pull/5)）：以 `package.json` 作为唯一手写版本号来源（构建与 `npm version` 自动同步插件清单），支持 `ZCODE_ADVISOR_DIST` 构建输出隔离，固定 GitHub Actions 至 commit SHA，新增路线图锚点校验与大小写敏感发布标签守卫。
- **文档焕新**：重写中英文 README 以更贴近日常阅读，新增本 `CHANGELOG.md` 并补全历史 GitHub Releases 说明，清理归档早期一次性工作记录（[#10](https://github.com/DeconstructionR2/zcode-advisor/pull/10)、[#14](https://github.com/DeconstructionR2/zcode-advisor/pull/14)）。

---

## [v0.3.0] - 2026-12-24

> 对应 [#3](https://github.com/DeconstructionR2/zcode-advisor/pull/3)，聚焦多会话稳定性、长对话上下文与子智能体支持。

### 新增
- **子智能体受限咨询**：`tool` / `hybrid` 模式下允许 ZCode 子智能体在受控频次与并发额度内调用顾问，继承父会话模式与模型配置，并统一记入父会话账本（标注为「子智能体咨询」）。
- **顾问按需补看上下文**：`tool` 模式下，当长对话历史被折叠时，顾问可向插件申请最多 1 轮只读补料（一小段历史消息，或工作区内允许的源码/配置文件片段，先脱敏再截取，拒绝 `.env`、私钥与越界路径）。
- **跨会话全局并发名额**：多会话同时工作时全局限制并发顾问请求数（上限 4），超限时直接跳过、不计费不阻塞。
- **卡关免费提醒与失败诊断**：同一工具连续相同报错时，在 `tool` / `hybrid` 模式下免费提醒主模型换思路或请教顾问；自动评审连续失败时在面板与 `/advisor status` 实时显示故障分类与修法，并按节流节奏提醒。
- **本地数据自动清理**：后台每日最多清理一次，自动回收超过 30 天未活跃的旧会话与侧写日志、将活跃会话账本保留在最新 500 条以内，并清理超 24 小时的孤儿临时文件。
- **占位符 API Key 守卫**：导入与保存供应商凭据时拦截 `sk-REPLACE-ME`、`YOUR API KEY` 等常见占位符，同时放行 `local` / `test` / `none` 等本地网关短密钥。

### 改进
- **网络韧性与恢复机制**：瞬时 HTTP 429 / 408 / 502 / 503 / 504 自动退避重试一次（尊重并封顶 `Retry-After`）；持续限流独立冷却；HTTP 401 / 403 / 404 自动暂停后支持通过「测试连通性」、面板「恢复自动评审」按钮、`/advisor on` 或手动问通一次恢复。
- **长对话裁剪与缓存前缀稳定**：超预算时优先保留中途真实用户要求，采用静态省略标记加非缓存尾注，解决极小窗口下的 Prompt Cache 前缀失效问题。
- **账本与 `off` 状态口径统一**：`off` 模式下状态优先显示为关闭，账本汇总统一区分真实咨询与连接测试。

### 修复
- **跨块脱敏结构性重写**：支持跨文本块与夹图场景的原位脱敏，消除长对话下偶发的假 `overflow` 误判。
- **Linux 与跨平台收口**：对齐 Linux 安装路径校验、媒体脱敏与侧写回放逻辑，修复 Windows 测试清理阶段未先关闭 SQLite 句柄的问题。

---

## [v0.2.9] - 2026-12-17

### 新增
- **Linux x64 桌面端支持**：补齐基于 `/proc` 的进程归属校验、独立启动脚本 `start-advisor.sh`、POSIX 文件权限处理以及 Linux x64 CI 与 Release 自动打包。

### 修复
- **深层嵌套防爆栈**：为侧写输入的递归序列化补齐迭代裁剪与 200 层深度上限，修复深嵌套负载在 Node 22 下触发 `RangeError` 的问题。
- **脱敏与评审可靠性修复**（2026-12-17 审计收口）：
  - 补齐结构化工具输出与侧写中复合/带前缀凭据键和内嵌 Base64 媒体的脱敏；
  - 修复 `hybrid` 模式下手动咨询失败误清未审步数、导致跳过交活终审的问题；
  - 收紧合成用户消息的标签信任边界，防止伪造 `<advisor-review>` / `<advice>` 标签；
  - 将图片预算改为最老稳定前缀 + 最新图回填以提升缓存命中，为省略计数增加滞回步进，修复缩进代码围栏后的 `Verdict` 解析，并统一 Windows 中继与 Linux CLI 的事件参数校验。

---

## [v0.2.8] - 2026-12-16

> 对应 [#2](https://github.com/DeconstructionR2/zcode-advisor/pull/2)。

### 修复
- **限制 `Stop` 终审最大打回次数**：每轮最多打回 2 次，到顶后记零计费记录并告知主模型，防止无限续跑循环。
- **巡检失败不丢终审**：中途抽查失败后保留交活前终审任务，不打乱原有步数间隔。
- **鉴权与模型错误自动暂停**：优先依据供应商 HTTP 状态码归类失败；遇到 401 / 403 / 404 等确定性错误时自动暂停该会话的自动评审。
- **结论解析修复**：修复引用块内未闭合代码围栏后 `Verdict` 结论无法恢复解析、以及后文引用示例互相干扰的问题。

---

## [v0.2.7] - 2026-12-16

> 对应 [#1](https://github.com/DeconstructionR2/zcode-advisor/pull/1)。

### 改进
- **超时冷却与未完成终审告知**：自动评审反复超时后触发阶梯式跨回合冷却；终审失败或跳过时在下一次真实用户消息中一次性告知主模型。
- **配置修复与导入体验**：将预检失败纳入重试计数并在修好供应商配置后重新开放重试；批量导入供应商时不再误重置其他无关会话的状态。
- **解析性能**：英文正文校验改为按行扫描并在达到阈值后提前终止。

### 修复
- **终审放行与进度回复判别**：避免把带限定词的 `NO_CONCERNS` 误判为无问题静默放行，区分简短进度汇报与实质建议，过滤围栏内的结论示例并拦截标题与标签冲突的 `Verdict`。
- **标签与接口边界**：修复运行时闭合标签斜杠周围空白的解析歧义，统一事件校验并修复 Hook CLI 关闭异常时的输出行为，补齐核心生命周期与资源上限回归测试。

---

## [v0.2.6] - 2026-12-16

### 新增与改进
- **结构化结论与防空转护栏**：在手动咨询中引入 `Verdict:`（`proceed` / `proceed with changes` / `stop`）结论契约，新增单回合调用次数上限、连续零工具步与连续失败拦截、以及意图空转降档重试机制。
- **超大工具结果裁剪**：单条超长工具输出支持先脱敏再做确定性首尾截断，兼顾上下文长度与缓存稳定。
- 更新第三方许可声明与提示词纪律约束。

---

## [v0.2.5] - 2026-12-15

### 修复
- **思考耗尽空回复修复**：提高 Anthropic / MiniMax 自适应思考档位的 `max_tokens` 余量并在序列化中预留输出空间；将 HTTP 200 但无可见正文的响应独立归类为 `empty_response`（保留用量并清晰展示），在遇到空回复或 `max_tokens` 报错时自动降档重试一次。
- **中英混排建议兼容**：放宽英文校验以接受含英文标题或足够英文正文的结构化建议，同时继续拒绝纯非英文回复。
- **上下文窗口收口**：多轮转录默认按 200k Token 裁剪（仅必需上下文溢出时才扩至模型窗口），并将导入时的默认回退窗口对齐为 128k。

---

## [v0.2.4] - 2026-12-15

### 改进
- **界面视觉对齐 ZCode 桌面端**：优化侧栏与挂件的弹出浮层、思考档位滑块、悬浮提示框、滚动状态标签与下拉列表滚动条样式。

---

## [v0.2.3] - 2026-12-15

### 修复
- **消除 JSON 容器脱敏 O(N²) 扫描**：避免深层或畸形 JSON 容器引起脱敏卡顿，并进一步加固多类 JSON 脱敏保留结构。
- **面板连接测试并发修复**：防止并发连接测试互相覆盖，测试失败或取消时及时刷新忙碌态，并支持中止锁重试等待。

---

## [v0.2.2] - 2026-12-15

### 修复
- **消除 `data:` Base64 URL 正则回溯（ReDoS）**：将媒体 URL 脱敏重写为单遍线性扫描，并扩展覆盖 JSON 转义引号、更多认证头方案与 URL 用户密码脱敏。
- **面板队列解耦**：将连接测试从控件串行队列中拆出，长耗时连接测试不再阻塞面板状态刷新与模式切换，被取消的测试明确标为已取消。
- **资源与权限细节**：缓存被拒的 CDP 端口检测结果（15 秒）避免频繁拉起进程；在无凭据变更的删除/导入操作中跳过准备 `secrets.json`；为自动评审截断补充提示。

---

## [v0.2.1] - 2026-12-14

### 新增与改进
- **超时上限提升至 10 分钟**：面板可配置请求超时上限由 3 分钟提高到 10 分钟（默认仍为 3 分钟），同步放宽 Hook 与 MCP 通道超时。
- **可选诊断日志与工程化**：新增 `ZCODE_ADVISOR_DEBUG=1` 脱敏诊断输出（仅打印标识符与错误码，不输出密钥与正文）；拆分模块化面板代码并上线 Windows x64 CI 流水线。

### 修复
- **独立脱敏与防伪标签**：抽出零依赖引号感知脱敏模块覆盖常见认证方案、密码字段与带参 Base64 URL，并转义非运行时来源伪造的评审标签。
- **本机挂载与存储加固**：Windows CDP 挂件挂载前校验 127.0.0.1 监听进程确为当前用户的真实 `ZCode.exe` 安装；增加 SQLite 事务锁重试、外键约束、延迟生成加密密钥以及更严格的网络代理/IPv6 与 `localhost` 回退校验。
- **协议与转录修复**：修复 `anthropic` 协议开关型思考模型的 `budget_tokens` 兼容，以及普通工具 JSON（含外链图片与 WebFetch 摘要）被误判为附件丢弃的问题。

---

## [v0.2.0] - 2026-12-14

> 首个公开发布版本（整合 `v0.1.1` 初始实现与 Windows x64 GitHub Release 自动打包）。

### 新增
- **核心双模型顾问能力**：基于 ZCode 官方插件接口（Hooks + MCP + 侧栏面板）实现，不修改 ZCode 本体，安装后默认关闭（`off`），支持 `off` / `tool` / `proactive` / `hybrid` 四种模式与 `/advisor` 全套命令。
- **七种模型协议与一键导入**：支持 OpenAI（Chat / Responses）、Anthropic、MiniMax（Chat / Anthropic）、Kimi、Gemini，可只读导入 ZCode 已有供应商并统一处理思考开关与推理档位。
- **会话生命周期与账本**：支持关闭或切换模型时即时取消在途评审、控制命令跳过终审、会话压缩检测、实时与侧写截图提取、侧栏脱敏原文账本与会话级用量统计，以及供应商删除与凭据清理。
- **可选对话栏快捷按钮**：提供带自适应宽度的状态快捷按钮，支持自动复用 `zcode-pro` 或通过 `start-advisor.cmd` 独立启动。

---

[Unreleased]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.3.1...HEAD
[v0.3.1]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.3.0...v0.3.1
[v0.3.0]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.9...v0.3.0
[v0.2.9]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.8...v0.2.9
[v0.2.8]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.7...v0.2.8
[v0.2.7]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.6...v0.2.7
[v0.2.6]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.5...v0.2.6
[v0.2.5]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.4...v0.2.5
[v0.2.4]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.3...v0.2.4
[v0.2.3]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.2...v0.2.3
[v0.2.2]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.1...v0.2.2
[v0.2.1]: https://github.com/DeconstructionR2/zcode-advisor/compare/v0.2.0...v0.2.1
[v0.2.0]: https://github.com/DeconstructionR2/zcode-advisor/commits/v0.2.0
