# zcode-advisor 路线图与裁决记录

> **定位**：本文件是仓库后续改进的唯一权威待办清单，统一记录未完成事项、实现约束、验收标准、产品决策裁决、宿主行为约束和已否决方案。
> **维护规则**：某一项落地并通过验收后，把它移入第 1 节的「已闭环索引」（一行简述即可）或直接从待办中删除；新产生的提案必须先对照第 6 节「已否决 / 不吸收清单」，避免重复论证已经否决的方案。
> **当前基线**：`main` @ `ec310d4`（2026-12-31），阶段 1 的四批脱敏修复已全部合入，最新门禁见第 0 节末尾。此前的批次 1–3、D1 与三轮复验于 2026-12-23 收口（当时两版 Node 均为 **355 tests / 346 pass / 0 fail / 9 skipped**），详录见 git 提交 `ec310d4` 中的 `docs/2026-12-23-round3-review-backlog.md`，该文件已于 2026-12-31 清理，见第 7.5 节。
> **历史回溯**：2026-12-22 文档清理删除了 8 份旧文档（完整清单见第 7.4 节）。它们的原文仍保存在 git 提交 `da10583` 中，但其中的待办状态和测试计数大多已经过期，**不要**用 `git show` 把它们恢复进 `docs/` 继续当排期依据。

## 0. 证据分级与验证门禁

本文使用以下证据标签：

- **【实测】**：直接阅读当前源码，或在临时数据目录中运行最小只读探针、测试命令核实；标签旁注明的日期以当次为准，探针临时目录均已清理。
- **【子代理直读】**：外部仓库源码或 API 元数据由只读调研子代理读取核对，未在本机执行外部代码；外部结论附带精确 commit SHA 或 permalink。
- **【静态推断】**：根据当前代码分支、调用顺序或定时器语义推导，未在对应平台或真实宿主中复现。
- **【未核实】**：尚未取得足够一手证据，实施或引用前必须先核实。

每次代码改动的本地确定性门禁：

```bash
npm run typecheck
npm run build
npm test
```

- 涉及深度嵌套、序列化、解析器或正则的改动，必须额外用 Node `22.24.0` 跑一轮全量测试（nvm 路径通常为 `~/.local/share/nvm/versions/node/v22.24.0/bin/node`）。Node 22 输出 TAP 汇总（`# pass`），Node 26 输出 spec 汇总（`ℹ pass`），过滤汇总行时两种格式都要匹配。
- `npm test` 会先经 `pretest` 自动构建；`npm run test:coverage` 在此之外输出 `src/` 与 `widget/` 的覆盖率。CI 在 Windows、Linux 与 macOS arm64 的 Node 22 / 24 / 26 上跑 typecheck、build 与带覆盖率的测试，并在 macOS Intel 的 Node 24 上跑 typecheck、build 与 `npm test`。运行测试的 Node 下限是 `22.22.2`（jsdom 31 的 engines 要求），高于插件运行时的 22.16。
- 每条新增逻辑测试必须包含至少一个反向误伤用例（不该触发的场景不触发）和一个边界或绕过用例。安全守卫与资源上限守卫建议做局部变异验证（手动删除或反转守卫条件，确认测试会变红）。
- 当前门禁（`main` @ `ec310d4`，2026-12-31）【实测】：`npm run typecheck` 通过；Node `26.3.0` 与 `22.24.0` 下 `npm test` 均为 **374 项测试 / 365 通过 / 0 失败 / 9 平台跳过**（9 项为 Linux 下跳过的 Windows 专属用例，由 CI 的 Windows 作业覆盖）。测试数从 `da10583` 的 329 项，经 `v0.3.0`（355）、2026-12-27 工程门禁加固（360）与阶段 1 四个 PR（361、364、369、374）增至当前，每轮新增用例的说明见第 1 节对应行。Windows x64 在 `da10583` 批次的全量通过记录（329 项 / 316 通过 / 13 项 POSIX 跳过 / 0 失败）见提交 `da10583` 中的 `docs/2026-12-17-fix-review-record.md`。

---

## 1. 已闭环索引（已实现，不再排期）

以下事项经常被旧文档列为「待办」或「缺口」，但当前源码已经实现。后续会话不要重复施工：

| 事项 | 当前实现与测试锚点 |
|---|---|
| 工具模式限次三闸与意图空转拦截 | 每回合软上限 4、连续零工具步 2、连续失败 3（含发送前预检失败），`/advisor ask` 与真实新回合重置预算：常量 `src/core/consultation.ts:MAX_TOOL_CONSULTS_PER_TURN`、`src/core/consultation.ts:MAX_CONSECUTIVE_TOOL_CONSULTS`、`src/core/consultation.ts:MAX_CONSECUTIVE_TOOL_FAILURES`，准入检查在 `src/core/consultation.ts:consult`，预算重置在 `src/hooks/dispatch.ts:dispatch`。`isIntentStub` 与降档重试：`src/core/prompts.ts:isIntentStub`、`src/core/consultation.ts:retryPlan`。 |
| `Verdict:` 三态结论与 `unknown` 容错、防伪造 | `parseVerdict` 双通道（标签行 + 标题节）交叉校验、矛盾降 `unknown`、代码围栏与引用块排除、Pass C 首行裸词：`src/core/prompts.ts:parseVerdict`。`test/transcript.test.ts` 有对应测试。 |
| review 模式哨兵放宽与防伪（旧 P1-7 / L2） | `reviewText` 接受精确 `NO_CONCERNS` 及 `NO_CONCERNS. All verified.` 等完整无问题短答，`NO_CONCERNS but verify this.` 仍按建议处理；截断与限定词不静默：`src/core/prompts.ts:reviewText`。 |
| 细粒度预检文案与侧写降级提示 | `PreFlightReason` 12 种原因分别给出可操作提示；`toolFallback` 只对工具模式的无建议结局追加「不得声称已复核」；侧写回退时在 `opening` 写入 `SIDECAR_NOTE`：`src/core/prompts.ts:preflightFallback`、`src/core/prompts.ts:toolFallback`、`src/core/transcript-serializer.ts:SIDECAR_NOTE`。 |
| 巡检失败后漏终审修复（旧 1.1 / P0-4 前置） | `State.pendingFinal` 与统一的 `finalDue(state)`（含 `steps`、`pendingFinal`、`compacted`）；非中断的 `proactive` 失败设置 `pendingFinal=true`，不干扰步数间隔；失败的 `tool` 咨询返还未审 `reserved.steps`：`src/core/consultation.ts:finalDue`、`src/core/consultation.ts:pendingFinal`。 |
| 终审打回上限与到顶告知（旧 P0-1） | `MAX_STOP_BLOCKS = 2`、`stopBlocks` 计数与 `stop_hook_active` 双拼写防御、`final_capped` 零计费审计与一次性 UPS 告知：`src/core/consultation.ts:MAX_STOP_BLOCKS`、`src/hooks/dispatch.ts:dispatch`。 |
| 超时冷却与确定性停机（旧 P0-2、B1-1、B1-2） | `timed_out` 触发 3 / 10 / 30 分钟跨回合冷却，`rate_limited` 触发 1 / 5 / 15 分钟跨回合限流冷却（带 `reason` 字段同步面板/浮层文案与 `reviewEverySteps` 清除）；HTTP 429/408/502/503/504 及限流业务码单次请求内退避重试（解析并封顶 `Retry-After`、共享 `signal` deadline）；HTTP 401/403/404 停机支持通过连接测试成功（`resetProviderFailures` 同步撤销过期 `testing` 租约防迟到覆盖）、`/advisor on`、面板「恢复自动评审」按钮、修改目标配置或 `tool`/`hybrid` 手动咨询恢复，且按模式渲染文案。 |
| 占位符 API Key 守卫（旧 P1-3 / B1-3） | `src/core/credential.ts` 提供共享线性占位符判定（不按长度拦截，保留 `local`/`test`/`none`），直接用于 `importer.ts`、`config.ts`（`saveProvider` 与 `usableKey`）和前端 `provider-editor.ts`，并经 `usableKey()` 间接作用于 `consultation.ts` 与 `actions.ts`。 |
| 会话绑定错误区分与匿名兜底收紧（B1-4） | `src/hooks/binding.ts` 的 `consume()` 要求明确 `_session_id`（移除匿名兜底），保持一次性票据与防重放；`src/mcp/server.ts` 将绑定失败拆为独立 `session_unbound` 提示文案，明确说明未发送模型请求。 |
| `off` 状态优先、账本口径统一与撤回规则（B1-5） | `eligibilityOf` 优先返回 `'off'`，同时 `actions.ts` 的 `test` 改用 `canAdvise` 保持 `off` 模式下 `same_model` 提示；`Store.summary()` 与前端 `ledger.ts` 统一排除 `kind === 'test'` 与 `final_capped` 并单列 `tests` 计数（`entries` 保持总行数）；`reviewSystemPrompt` 补充新证据推翻旧建议时明确撤回/修正规则。 |
| 极小窗口 `keptTail === 1` 滑窗缓存稳定（B3-0） | 正文省略标记改为静态 `[... earlier messages omitted ...]` 并仅在末段省略空隙 `lastGapStart` 处显式 `endBlock()`（若前一条消息在 `boundaries` 内则推迟至该省略标记处合并切块，避免双切块），精确省略数移入非缓存 `trailer`，保证 `keptTail === 1` 跨追加首块逐字节不变且 Anthropic `cache_control` 命中。 |
| 版本号一致性测试门禁 | `test/package.test.ts` 核对五处版本号彼此一致：`package.json`、`package-lock.json`（2 处）以及暂存后的 `.zcode-plugin/plugin.json` 与 `marketplace.json`；对 `src/mcp/server.ts` 与 `src/ui/panel.ts` 断言的是不得手写版本号字面量，版本只从 `src/core/version.ts` 取。 |
| 状态、审计账本与侧写自动回收（旧 P1-4 / B2-1） | `Store` 新增 `PRAGMA user_version = 2` 一次性迁移（v1 给 `sessions` 补 `updated_at` 并同步 `update`/`deleteProvider`/`resetProviderFailures`；v2 经 `json_valid(s.state)` 守卫防坏行启动崩溃，为已有历史审计记录的老会话初始化 `healthSinceSeq` 避免升级后误告警）、SQLite `meta` 表 24 小时节流与 `Store.prune()`/`pruneSafe()`：回收 30 天超龄无租约会话及级联 `audit`/`audit_original`/`seen`/侧写 `.jsonl`、活跃会话按最新 500 条裁剪 `audit`、按 `digest(id)` 匹配关闭缓存 fd 后清理孤儿 `<64hex>.jsonl`（`lstatSync` 不跟随 symlink）与 24h 孤儿 UUID `.tmp`；在 MCP 启动与 `SessionStart` 静默调用。 |
| 卡关检查点（旧 P0-3 / B2-2） | `src/hooks/dispatch.ts` 新增线性时间 `failureSignature()`（兼容对象/字符串/details 形态，归一化 ISO 时间戳、8+ 位十六进制、数字与空白，截断 512 字符）与 `State.fail` 计数；在 `tool`/`hybrid` 模式下同签名连续失败 `>= 2` 次注入简短 `<advisor-hint>`（上限 2 次、不含原始错误、不 `deny`、零付费调用），与 `hybrid` 同一步巡检结果合并返回；同工具成功、新用户回合清零，跳过中断与插件自身工具。 |
| 失败分类统计与滑窗告警（旧 P0-5 / B2-3） | 新增共享分类模块 `src/core/failure-health.ts` 与 `Store.reviewHealth()`（SQL 先过滤非供应商中断/短路白名单再 `LIMIT 10`，并按 `State.healthSinceSeq` 随配置修复重置水位而不删账本）；连续失败 `>= 3` 或近 10 次失败 `>= 6` 且占比 `>= 50%` 时按主因类别给出修复指引，经 `UserPromptSubmit` 按 `1h / 3h / 6h / 24h` 每会话 SQLite 节流提醒，并同步 `/advisor status`、面板与快捷按钮。 |
| 超预算保留真实用户消息与非缓存完整性自述（旧 P1-1 + P1-2 / B3-1） | `src/core/transcript-serializer.ts` 改为 O(N) 增量成本与空隙计量：超预算时按优先级钉住中途真实用户消息（最新优先、先脱敏再代理对安全限幅、固定预算份额回填），每段省略空隙输出静态 `[... earlier messages omitted ...]` 并在末段空隙后切出稳定缓存前缀块，在非缓存 `trailer` 输出 `Transcript coverage`（含收录数、省略数、空隙数、省略 ID 区间、截断用户消息数、来源与 200k/窗口/overflow 预算档位）；区分 `completeCoverage` 快速路径并按实际最大可能空隙数构造 `worstRanges`，最终 `overflow` 在真实 `system` + `blocks` 组装后按实际成本重算，彻底消除假 `overflow` 且 4 项包络变异测试全杀；`redact.ts`/`config.ts`/`transcript-serializer.ts` 已完成跨块脱敏结构性重写（`redactParts` + `redactMessageSlots`，覆盖 `user`/`assistant`/`tool` 及夹图跨槽原位投影，不乱序、不误转义合法包装、线性时间 O(N)）。 |
| 宿主侧单轮 `Context request` 补料（旧 P2-4 / B3-3） | 新增 `src/core/context-request.ts` 并在 `tool` 模式下开放最多 1 轮非递归补料：支持从已读 `Transcript` 切片的 `message_range`（与主路径共用 `formatMessageLines`/`redactMessageSlots`）与经 `realpath` 严格限定在会话 `cwd` 内、扩展名白名单、敏感路径/文件名黑名单（支持空格/复数 `service-accounts`、`kubeconfig*`/`htpasswd` 一律拦截，`credential`/`secret`/`vault`/`tokens.*`/`auth.*` 拦截配置与数据文件并放行 `.ts`/`.js`/`.py` 等源码且读出仍全量脱敏）、`fstatSync` 与 64 KiB 读上限保护的 `file` 补料（`<=256 KiB` 整文件、`>256 KiB` 经 `MAX_PEM_SPAN + 1024`（33 KiB）前后补读 + 最多 32 KiB 行首回溯并严格校验行首锚定，落在超长单行内部或无头多行 PEM 内部时 fail-closed 拒读；`collectPemSpans` 改为无 32 KiB 截断悬崖的 O(N) 线性扫描；`diffSpans` 按标记游标缓存保持 O(N) 并合并相邻替换标记，仅从 `cleanText` 映射原文字节区间实现零漂移切片；`truncateSurrogateSafe` 对 `NaN`/非有限数 fail-closed；围栏按 CommonMark 字符与长度严格匹配；围栏外存在 `## Context request` 且缺少正式 `1. Requirements`/`2. Risks` 建议节时一律按 `withheld` 拒答；二轮重复补料使用独立 `context_request_recursive` 文案；`toolSystemPrompt` 明确 1–3 条上限、可选参数与白名单）；补料追加为新的非缓存块不破坏既有缓存前缀，越界或敏感请求零二次请求直接拒答；`binding.ts` 新增 `consumeBinding()` 将会话 `cwd` 传入 `consult()`。 |
| 跨会话全局并发名额（旧 P2-5 / B3-4） | `Store` 新增 SQLite `leases` 表与 `acquireLease()`/`releaseLease()`（默认上限 `4`），在 `Store.atomic()`（`BEGIN IMMEDIATE`）内原子清理过期租约并准入；正常 `finalize` 及 `config.ts`（`select`/`deleteProvider`）与 `dispatch.ts`（`UserPromptSubmit`）三处提前释放路径同步删除租约行；超限非计费降级为 `busy`/`global_busy` 且不丢步数。 |
| 子智能体受限双通道咨询（决策 D1） | 保留主会话 `PreToolUse` 一次性 `pending` 票据防重放语义不变；新增 `readSessionLineage()` 与 `resolveSubagentBinding()` 面向不跑 `PreToolUse` 的子智能体，严格区分宿主 DB 正常/缺失/损坏异常（DB 异常、缺 `parent_id`、悬空 `parent_id`、根会话、环链、无有效 `rootId`、带 `_session_id` 参数或 `runtime_scope: 'main'`、重复 `span_id` 一律 fail-closed；无 DB 父链回退路径强制要求 `runtime_scope: 'subagent'`、已校验 `root_session_id` 与一次性 `span_id`；注：当前本机宿主打包产物 `zcode.cjs` 仅在 `db.sqlite` 先行落库 `parent_id` 走 `ok` 态，MCP `trace` 暂不下发 `root_session_id`，因此 `missing`/`db_unavailable` 回退路径对当前宿主保持 fail-closed）；子智能体仅读取自身转录、继承顶层父会话配置（`off`/`proactive` 拒答）、受单子智能体上限 2 次、真实失败连败上限 2 次（0-HTTP 预检失败不计连败，且父会话经 `select`/`saveProvider`/`importProviders` 递增 `configGen` 时自动解锁，无关 `defaultAdvisor` 修改不会误清子连败）、父回合所有子智能体合计上限 8 次（新回合重置）与全局并发租约上限 4 重约束，审计入账父会话并标注 `subagent: true`（面板展示「子智能体咨询」），父会话改配置或关闭时即时撤销在途子智能体咨询。 |
| 终审失败/跳过一次告知通道（旧 P0-4 主通道） | `finalNotice` 在真实 `UserPromptSubmit` 注入一次并删除，控制命令轮不消费，面板 `reviewWarning` 同步提示：`src/hooks/dispatch.ts:dispatch`、`src/ui/ledger.ts:reviewWarning`。 |
| 标签伪造与合成消息信任收紧（旧 M1） | 合成消息只有在去掉前导 reminder 后精确匹配真实评审包装 `reviewTagOffsets` 时才保留外层四个标签，其余标签一律转义；非运行时来源转义 `runtimeTag`：`src/core/transcript-serializer.ts:reviewTagOffsets`、`src/core/transcript-serializer.ts:quote`。 |
| 图片预算与 Prompt Cache 前缀稳定（旧 M2） | 图片槽位保留最老稳定前缀（最多 `MAX_IMAGES - 1` 张）加最新一张，失败槽位从新图回填：`src/core/transcript-reader.ts:imageQueue`。 |
| 滑动窗口省略计数滞回主体（旧 L5 + B3-0） | `keptTail > 1` 时超预算窗口对 `omitted` 计数按 2–4 的量子向上取整并校验不溢出；正文省略分隔文本已改为静态 `[... earlier messages omitted ...]` 并在 `omitted > 0` 时独立切块，精确省略数移至非缓存 `trailer`，彻底解决 `keptTail === 1` 缓存前缀失效：`src/core/transcript-serializer.ts`、`test/transcript.test.ts`、`test/provider.test.ts`。 |
| 单条超大 `tool_result` 截断与先脱敏后裁剪（旧 M5 等） | 工具结果先经 `redactMessageSlots` 脱敏，再由 `truncateToolResult` 做确定性首尾截断，代理对安全：`src/core/transcript-serializer.ts:redactMessageSlots`、`src/core/transcript-serializer.ts:truncateToolResult`。 |
| `parseVerdict` 围栏边界（旧 L8、L10 等） | 缩进代码块不开围栏、引用块未闭合围栏退出块后恢复解析、后文引用独立、先标题后标签冲突降 `unknown`；其中未闭合引用块围栏问题由提交 `350bf4a` 修复，后续引号隔离由 `92a6a2b` 修复。对应测试均在 `test/transcript.test.ts` 且已通过【实测】。 |
| 深嵌套侧写输入与序列化爆栈 | `sanitizePlain` 改为迭代遍历并在 200 层截断为 `[depth omitted]`；`sanitizeMedia` 深度上限 16 且节点预算 4096（`src/hooks/dispatch.ts:sanitizePlain`）。200 层边界断言已存在于 `test/hooks.test.ts`【实测】，不再需要为旧交接简报补测试。 |
| Linux Node Hook 回退、CI 与发布包（旧 P1-6 主体） | Linux 构建将 Hook 改写为 `node dist/hook.mjs`；`.github/workflows/ci.yml:test-linux-x64` 已有 Linux 任务，并与 Windows、macOS arm64 任务一样在 Node 22 / 24 / 26 上各跑一遍；`.github/workflows/release.yml:release-linux-x64` 已有打包任务。`v0.3.0` 的 Windows zip、Linux zip 和 `SHA256SUMS.txt` 均已发布（2026-12-24），该提交与之后各提交的 CI 均为 `success`【实测·gh 查询】。macOS 走同一非 Windows 路径并复用 `release-linux-x64` 产物，第一档测试适配与 CI 补齐已随 PR #11 闭环（见本节「macOS 第一档测试适配、Node 24 矩阵与 CI 超时」行），暂缓项与真机验收仍见第 2 节、第 3.3 节与第 5 节第 8 条。 |
| 提示词快照锁形式 | 早期针对 MiniMax Code 提示词的 `SHA-256` 哈希锁已替换为行为与结构断言：`test/transcript.test.ts:guidance`。其中断言 `proactive` 与 `final` 共享相同的 `system` 与 `trailer` 之前的全部 `blocks`（同 `system` 的连续自动评审可复用缓存前缀；未发生裁剪时 `tool` 的正文块结构也一致，触发裁剪或升档时允许按模式独立预算重切）。 |
| `retryLocked` 退避后信号复查与面板世代校验 | `retryLocked` 在循环开头执行 `signal?.throwIfAborted()`，且 `node:timers/promises` 的 `delay` 传入 `{ signal }`，中止会在退避中立即抛出：`src/core/consultation.ts:retryLocked`【实测】。面板 `run()` 用 `version` 与 `edits` 防止过期连接测试结果覆盖新编辑：`src/ui/controls.ts:mount`【实测】。旧 TODO 中的这两条残留已关闭。 |
| 工程门禁加固（2026-12-27） | CI 在 Node 22 与 26 上各跑 typecheck、build 与带覆盖率的测试（`npm run test:coverage`）；两个工作流的 Actions 固定到 commit SHA；Release 的 bash 与 PowerShell 两个守卫都拒绝与 `package.json` 版本不一致的 tag，并且都区分大小写；构建输出根目录可由 `ZCODE_ADVISOR_DIST` 覆盖，构建脚本、源码态运行分支（`widget/loader.ts:connector`、`src/hooks/relay.ts:startRelay`）和全部测试统一从 `scripts/output-root.mjs` 取解析后的绝对路径，设置之后 `npm test` 的构建与读取都落在该目录，仓库的 `dist/` 不被触碰（`scripts/bench.mjs` 只测仓库的 `dist/`，遇到该变量会直接报错）；「空树暂存」用例在检出的临时副本里用落后一个版本的清单与预置 `dist/` 哨兵构建，校验暂存清单由构建盖上 `package.json` 的版本并保留原有排版、暂存产物来自声明的输出根目录，且通过构建前后跳过符号链接的全树快照比对确保输出根目录之外无任何新增或改动；版本号以 `package.json` 为唯一手写来源（`src/core/version.ts`；构建与 `npm version` 生命周期脚本 `scripts/sync-version.mjs` 共用 `scripts/manifest-version.mjs` 做最小替换；npm 的发布提交只收 `package.json` 与锁文件，所以该脚本改写清单之后会把它们一并 `git add`），发布产物握手时上报的版本号由 `test/mcp.test.ts` 从 `initialize` 结果里读回核对；本文件改用「文件:符号」锚点并由 `test/docs.test.ts` 守住（词法剥离 JS/TS/C 注释、字符串/模板散文与正则字面量以及 YAML/Shell `#` 注释与引号串，覆盖带 `.` 的符号段、`#` 分隔锚点、工作流带连字符作业 id 与任意扩展名行号锚点）；`src/mcp/bridge.ts:bridge` 的 Host 头精确校验有负向用例；依赖升至当时最新（`@modelcontextprotocol/ext-apps` 2.2.0、`typescript` 7.1.2、`jsdom` 31.3.0 等）。门禁结果：Node `26.3.0` 与 Node `22.24.0` 均为 360 项测试 / 351 通过 / 0 失败 / 9 平台跳过。 |
| 阶段 1 PR 1：`redactMedia` 线性扫描与 README 口径对齐（2026-12-28，P0-1 / P0-5） | **P0-1**：`src/core/redact.ts:escapedJsonBinaryHead` 与 `src/core/redact.ts:collectEscapedJsonBinarySpans` 改以键字面量为锚点线性计数反斜杠，20 万连续裸反斜杠串耗时由本机实测 ~24.0 秒降至 < 1 毫秒（预算 < 250 ms），保持大小写不敏感与 `k = 2^L - 1` 极大串语义（`k = 4` 直接拒绝不退化重试），并通过新旧实现逐字节差分与定向变异验证（`test/reader.test.ts`）；**P0-5**：`README.md` 第 66 行改为「默认状态，零额外模型开销」（`off` 侧写行为不变）与 `README.en.md` 对齐，并完成 `docs/2026-12-27-engineering-tuning-handoff.md`（已于 2026-12-31 清理，见第 7.5 节）勘误补录与阶段 1 四批拆 PR 增补登记（验收标准见 [2026-12-28-phase1-acceptance.md](./2026-12-28-phase1-acceptance.md)）。Node `26.3.0` 与 `22.24.0` 隔离门禁均为 361 项测试 / 352 通过 / 0 失败 / 9 平台跳过。 |
| 阶段 1 PR 2：`</tool_call>` 边界、多层转义引号栈与块尾边界修复（2026-12-28，P0-4 / P0-6） | **P0-4**：`src/core/redact.ts:isJsonValueBoundaryAfter` 新增 `}`/`]` 后水平空白紧跟 `</` 闭合标签边界（普通 `<` 不误截断）与 `compactText` 块尾边界识别；结合 `src/core/redact.ts:createQuoteTracker` 的多层引号层级栈与 `src/core/redact.ts:collectParameterizedSpans` 活动层级加更浅层级回退，经真实两遍 `serialize` 加兜底重扫验证六种参数形态、S5 双引号 shell 头、数组 `]` 及 `"C:\\"` 前置路径均保留 `</tool_call>`（`test/transcript.test.ts`）。**P0-6**：`src/core/redact.ts:quoted`、`src/core/redact.ts:scanQuotedEnd`、`src/core/redact.ts:scanBareEnd`、`src/core/redact.ts:scanJsonContainer`、`src/core/redact.ts:isBalancedLaterChunkQuote`、`src/core/redact.ts:collectNamedSpans`、`src/core/redact.ts:collectBearerSpans` 与 `src/core/redact.ts:diffSpans` 升级至深度 0–4（深度 1–4 `JSON.stringify` 阶梯、0–8 反斜杠穷举、跨块反斜杠串切分一致性、深度 2–4 嵌套凭据键与内引号容器的让位，`test/reader.test.ts`）。通过新旧全量差分、相对深度穷举差分、分块差分与定向变异验证；所有者带限制接受（独立评审不通过但无高危）。已知限制五条见 [验收清单](./2026-12-28-phase1-acceptance.md) 第 5.5 节。Node `26.3.0` 与 `22.24.0` 隔离门禁均为 364 项测试 / 355 通过 / 0 失败 / 9 平台跳过。 |
| 阶段 1 PR 3：参数化 `Authorization` 折行续行与无人工空行拼接（2026-12-29，P0-3，方案 B） | **P0-3**：`src/core/redact.ts:collectParameterizedSpans`、`src/core/redact.ts:foldedHeaderEnd`、`src/core/redact.ts:nestedAuthHeadAt`、`src/core/redact.ts:scanFoldedLine`、`src/core/redact.ts:isEnclosingDoubleClosedOnLine1`、`src/core/redact.ts:opensParameterValueBefore`、`src/core/redact.ts:isClosedEnclosingDouble` 与 `src/core/redact.ts:createLineIndentTracker` 在单串与 `nlText` 路径覆盖 `Digest`/`OAuth`/`AWS4-HMAC-SHA256`/`Hawk` 的折行续行（兼容 `\n`/`\r\n`/`\r`、空格与制表符缩进、带与不带外层引号；首行值域非空时遇空行、纯空白行、非缩进行、闭合引号或缩进的 `Authorization` 族头行即停），并把 `isClosedEnclosingDouble` 的参数键检查改为有界线性回扫 `opensParameterValueBefore`；`src/core/redact.ts:buildPartCoords`、`src/core/redact.ts:nlJoinSeparator`、`src/core/redact.ts:isBreakBefore` 与 `src/core/redact.ts:redactParts` 消除 `nlText` 拼接处的人为空行，并显式约定 `afterBreak` 只支持长度 `parts.length` 与 `parts.length - 1` 两种形式；`compactText` 按方案 B 保持单块截断。测试覆盖单串正反向矩阵、嵌套 `Authorization` 族头与两遍 `serialize`、Plan B 分块切点矩阵、谓词等价表、11 组翻倍序列线性门禁与侧写落盘（`test/transcript.test.ts`、`test/hooks.test.ts`）。经两轮返工，所有者带限制接受（独立评审两轮均不通过但无高危）。已知限制七条与一条补登记见 [验收清单](./2026-12-28-phase1-acceptance.md) 第 5.3 节末。Node `26.3.0` 与 `22.24.0` 隔离门禁均为 369 项测试 / 360 通过 / 0 失败 / 9 平台跳过。 |
| 阶段 1 PR 4：Cookie / Set-Cookie 三通道脱敏与单遍 O(N) 线性门禁（2026-12-31，P0-2，增强版方案 A + 方案 C） | **P0-2**：按 [验收清单](./2026-12-28-phase1-acceptance.md) 第 2.2、5.2 与 5.4 节实现三通道正向文法与单遍有界线性扫描（按所有者 2026-12-31 裁决不带 PR 3 遗留的原型 C，不改 PR 3 `nestedAuthHeadAt`）：① 通道 1（结构化叶子）——`src/core/redact.ts:COOKIE_KEY_CORE` 并入 `src/core/redact.ts:secretKey`；② 通道 2（带引号值与 JSON 数组）——`src/core/redact.ts:collectNamedSpans` 对 `cookie`/`set-cookie` 键仅脱敏带引号值（深度 0–4）与 JSON 数组值；③ 通道 3（显式 HTTP 头行）——新增 `src/core/redact.ts:collectCookieHeaderSpans`、`src/core/redact.ts:resolveCookieHeaderAnchor`、`src/core/redact.ts:scanCookieLine`、`src/core/redact.ts:foldedCookieEnd` 与 `src/core/redact.ts:isCookieHeaderValue`，对行首或紧贴开引号内、值为 `name=value`、RFC 6265 属性或单令牌的 `Cookie:`/`Set-Cookie:` 头整段脱敏（含折行与 JSON 转义续行），接入 `src/core/redact.ts:redactCredentials` 与 `src/core/redact.ts:redactParts`；方案 C 线性门禁覆盖 9 组翻倍序列，未覆盖的平方级形态见已知限制 ②。测试见 `test/reader.test.ts`、`test/transcript.test.ts` 与 `test/hooks.test.ts`。独立评审 run `dwfrun-a555ea90-1031-478b-8266-8139ade812fd` 判不通过（两条高危经第二道复证成立），所有者声明本插件只供个人使用、按真实触发概率评估后带八条已登记限制接受（决策账本第 56 至 61 行）；已知限制、修法方向与真实语料对比见验收清单第 5.2 节末，后续处置见第 2 节「阶段 1 PR 4 遗留」与「2026-12-31 收口审视发现」。Node `26.3.0` 与 `22.24.0` 隔离门禁均为 374 项测试 / 365 通过 / 0 失败 / 9 平台跳过。 |
| 2026-12-23 三轮复验收口（v0.3.0 之前，P0–P3） | 三轮独立复验遗留的 P0–P2 阻塞项与外部三模型复核的 16 项成立缺陷已于 2026-12-23 全部修复并通过独立安全复验，随 `v0.3.0` 发布：跨块脱敏结构性重写（`redactParts` 加 `redactMessageSlots`，见上文「超预算保留真实用户消息」行）、残留假 `overflow` 根治（同上）、大文件补读窗口对齐与超长安全边界（见上文「宿主侧单轮 `Context request` 补料」行）以及补料契约、围栏匹配、YAML 列表项凭据脱敏等收尾修复。完整实施记录见 git 提交 `ec310d4` 中的 `docs/2026-12-23-round3-review-backlog.md`（已于 2026-12-31 清理，见第 7.5 节）。 |
| macOS 第一档测试适配、Node 24 矩阵与 CI 超时（2026-12-31，PR #11） | 不改 `src/` 与 `widget/` 生产代码，完成 macOS 测试兼容与三端 CI 扩展：① `test/standalone.test.ts` 将冷启动 `cwd` 与大写路径复用两处判断改为按 `process.platform === 'win32'`；② `test/network.test.ts:selfSignedCert` 将两处 `openssl req ... -addext` 抽为共享辅助函数，经临时 `-config` 文件写入 `CA:TRUE` / `serverAuth` / `subjectAltName`（保留 Windows Git `openssl.exe` 回退并随测试目录清理）且用 `X509Certificate` 断言 SAN 与 CA 扩展，兼容 OpenSSL 1.1/3/4、Apple LibreSSL 3.3.6 与 Windows Git OpenSSL；③ `.github/workflows/ci.yml:test-win-x64` 与 `.github/workflows/ci.yml:test-linux-x64` 扩至 Node `22 / 24 / 26`，新增 `.github/workflows/ci.yml:test-macos-arm64`（`macos-latest` × `22 / 24 / 26`）与 `.github/workflows/ci.yml:test-macos-x64`（`macos-26-intel` × `24`），四作业统一设 `timeout-minutes: 20`（其中 `test-macos-x64` 因共享 Intel VM 开 V8 覆盖率插桩触发计时门禁抖动而改跑 `npm test`，其余 9 作业保持 `npm run test:coverage`）。实测：PR #11 CI 10/10 全绿（macOS arm64 与 Intel 均为 374 项测试 / 353 通过 / 0 失败 / 21 平台跳过，`test/debug.test.ts` 在 macOS 下的 `EISDIR` 与 LibreSSL 扩展断言均通过），本地 Node `22.24.0` / `24.16.0` / `26.3.0` 隔离门禁均为 374 / 365 / 0 / 9。 |
| 高概率现实脱敏补缺与裸 `token` 口径对齐（2026-12-31，PR #12） | 按 2026-12-31 收口审视优先级补齐高概率现实凭据脱敏并收紧防误伤边界：① **厂商密钥前缀**（`src/core/redact.ts:KNOWN_SECRET_CORE`）：保留既有连字符 `sk-ant-`/`sk-proj-`/`sk-live-`/`sk-test-` 并新增 11 个前缀分支——Stripe 下划线形态 `sk_live_`/`sk_test_`、`hf_`、`tvly-`（含 `tvly-dev-`/`tvly-prod-`）、`gsk_`、`pplx-`、`whsec_`、Notion `secret_` 与新版 `ntn_`、`vercel_`、`fc-`、`r8_`，对短前缀收紧长度下限并禁止主体含 `_`/`-` 以防误伤普通标识符；② **通用后缀与非凭据排除**（`src/core/redact.ts:CREDENTIAL_KEYS`、`src/core/redact.ts:secretKey`、`src/core/redact.ts:NON_CREDENTIAL_SECRET_SEGMENTS`、`src/core/redact.ts:NON_CREDENTIAL_TOKEN_SEGMENTS`、`src/core/redact.ts:NON_CREDENTIAL_KEY_SEGMENTS`）：补齐 `.env` / 配置常见 `*_SECRET`、`*_TOKEN`、`*_KEY` 后缀形态（仅 `_`/`-` 分隔，排除 `.` 属性访问、复数 `*_tokens`/`*_keys` 与数字前缀，保持结构化 `secretKey` 与文本 `CREDENTIAL_KEYS` 口径一致），并通过三份显式非凭据排除表放行 `sort_key`/`public_key`/`primary_key`/`foreign_key`/`partition_key`/`cache_key`/`idempotency_key`/`routing_key`/`storage_key`/`next_token`/`page_token`/`max_tokens`/`input_tokens`/`output_tokens` 等常见字段；③ **`curl -v` Cookie 头**（`src/core/redact.ts:resolveCookieHeaderAnchor`、`src/core/redact.ts:foldedCookieEnd`、`src/core/redact.ts:nestedCookieHeadAt`）：通道 3 补齐 `> Cookie:` 与 `< Set-Cookie:`（含行首缩进与 JSON 深度 0–4 转义换行/引号，缩进块遇同层或更浅 `> ` / `< ` 兄弟头行即停）；④ **选项 B 口径对齐**：所有者拍板不把裸 `token` 接入转录主路径，保持 `CONFIG_BARE_TOKEN_RE` 仅作用于 `src/core/context-request.ts:redactFileText`（顾问按需补看配置文件），同步改准 `README.md` 与 `README.en.md` 隐私段表述。测试覆盖正反向、`.env` Read 转录端到端、3 组方案 C 线性新形态及两处历史夹具调整（`test/reader.test.ts`、`test/transcript.test.ts`、`test/hooks.test.ts`）。本地实测：Node `22.24.0` / `24.16.0` / `26.3.0` 隔离门禁均为 379 项测试 / 370 通过 / 0 失败 / 9 平台跳过；对 `main`（`9e5fda1`）新旧差分 6 万条样本（Node 26 与 Node 22）零泄漏回归；11 项定向变异 11/11 杀死；方案 C（12 组）、PR 3 线性门禁与 `secretKey` 病理长串（< 3 ms）均通过。 |
| 脱敏器行为锚点、单串并集统一与脱敏特性冻结（2026-12-31，PR #13） | **脱敏器新特性至此冻结**（不再为低概率畸形边角形态投入返工，仅在出现高概率现实泄漏或明确回归时例外）：① **行为锚点补齐与历史存活守卫清零**（`test/reader.test.ts`、`test/transcript.test.ts`）：为 `src/core/redact.ts:validCloseQuote` 偶反斜杠拒绝、`src/core/redact.ts:nestedQuotedCredentialDeferPos` Case 2 闭合值守卫、`src/core/redact.ts:collectCookieHeaderSpans` 接受后推进 `lastIndex`、`src/core/redact.ts:collectNamedSpans` 的 `hasNlBeforeVal` 门控与 `src/core/redact.ts:resolveCookieHeaderAnchor` 转义制表符缩进回扫补齐行为断言，修正 PR 2 切分用例 `custom`/`keys` 同义反复与 PR 4 `redactParts` 首槽自反断言，并钉住 PR 2 / PR 3 / PR 4 已登记已知限制当前基线；② **单串路径切换为并集收集并保留配平引号**：抽出 `src/core/redact.ts:collectCredentialSpans`（由 `src/core/redact.ts:collectBuiltinSpans` 复用），将 `src/core/redact.ts:redactCredentials` 改为与 `redactParts` 一致的并行并集收集并删除 5 个冗余串行包装函数；`src/core/redact.ts:mergeSpans` 与 `src/core/redact.ts:parseReplacement` 在同起止区间碰撞时按优先级保留带方案前缀或对称引号替换（压过裸 `[REDACTED]`），在部分重叠拉长右端时严禁拼出单侧未闭合引号（仅左右同形引号配对，或既有尾引号形态且右端原文无闭合引号时保留，否则回落裸 `[REDACTED]`），配套补齐两遍幂等、`src/core/redact.ts:diffSpans` 与确定性差分形态矩阵用例（验证 PR 3 限制 ③④⑥ 与 PR 4 限制 ①b 的串行漏脱敏修复及单/多块一致）。本地实测：Node `22.24.0` / `24.16.0` / `26.3.0` 隔离门禁均为 383 项测试 / 374 通过 / 0 失败 / 9 平台跳过；10 项定向变异 10/10 杀死（含原第 3.1 节全部历史存活守卫与串行/并集切换、引号配平约束）；对 `main`（`da1a742`）的双 Node 结构化新旧差分 4 万条（3 万单串 + 1 万多块）0 独有泄漏、0 误伤、0 未闭合引号并修复 7,221 处串行漏脱敏，171 KB 文本约 10.7 ms（串行 9.8 ms），PR 3 与方案 C 线性门禁全通过。 |

---

## 2. 未完成事项与暂缓保留项

> 批次 1（`B1-1` 至 `B1-5`）、`B3-0`、批次 2（`B2-1` 至 `B2-3`）、批次 3 的 `B3-1`/`B3-3`/`B3-4`、决策 `D1`（子智能体受限双通道）、三轮复验遗留的 **P0–P2 全部阻塞与收尾项**以及外部三模型复核发现的 **16 项成立问题（1 High / 7 Medium / 8 Low）**均已于 2026-12-23 完成落地、双版本门禁（Node 26 / 22）及独立安全复验（见第 1 节索引与「2026-12-23 三轮复验收口」行）。2026-12-27 整体 review 检出的三项脱敏缺陷（P0-2、P0-3、P0-4）与编码深度断层（P0-6）已随阶段 1 的四个 PR 于 2026-12-28 至 12-31 闭环并移入第 1 节，带限制接受的已知限制全文在 [2026-12-28-phase1-acceptance.md](./2026-12-28-phase1-acceptance.md) 第 5.2、5.3、5.5 节；该次 review 的其余遗留与之后的登记项见本节「2026-12-27 整体 review 遗留与后续登记项」。同日的性能实测基线与提速提案记录在 [2026-12-27-architecture-and-performance-assessment.md](./2026-12-27-architecture-and-performance-assessment.md)，是否立项待所有者裁决（2026-12-31 收口审视的建议是不做，见本节末）。当前没有未闭环的代码阻塞项。

### 暂缓观察项（D4 拍板暂不实施，保留设计规格备查）

#### B3-2 review 输出严重度分级（旧 P2-1，已由 D4 拍板暂缓观察）

- **当前状态**：2026-12-23 所有者拍板 D4 选「先保持现状观察」，暂不改动 `reviewSystemPrompt` 的 `NO_CONCERNS` 主契约；待后续实测确认「小毛病导致 Stop 误打回」成为高频痛点后再按以下规格立项。
- **目标**：把「小毛病（nit）」与「必须返工的问题（concern/blocker）」分开，避免 `src/hooks/dispatch.ts:dispatch` 目前在 `Stop` 终审对任何非空 `advice`/`truncated` 一律返回 `decision: 'block'`（中途 `PostToolUse` 巡检返回的是 `additionalContext`）。
- **设计约束**（沿用旧路线图已裁决方案与 S 的 JSON 帧经验）：
  - 输出帧：`{"severity":"none|nit|concern|blocker","note":"..."}`，`NO_CONCERNS` 作为兼容兜底解析为 `none`。`note` 码点长度设上限（例如 200 词/2000 字符内，复用现有截断逻辑并防切断代理对）。
  - 新增独立的 `parseReview`：先尝试整文 JSON → 有界线性花括号配平提取（限制起点扫描数与跨度上限）→ 散文救回时一律降为最低非零级 `nit`（若原本像 blocker 但格式坏了也不得直接 block）。严禁对现有行式 `Verdict:` 采用 take-last（转录中引用的 `Verdict:` 会覆盖真实判定）；JSON 帧若出现多帧取末帧前必须做对抗测试确认行为。
  - `Audit` 增加可选 `severity` 字段入账并透传到 `View.history` 供面板展示。`dispatch.ts` 只在 `severity` 为 `concern` 或 `blocker`（以及未降级前的 `truncated` 保守策略明确化）时返回 `decision: 'block'`；`nit` 可写入 `additionalContext` 的非阻断提示或仅入账展示（推荐只入账并在账本与最近建议中可见，避免巡检也频繁打断主模型；具体策略在实现时写明并测试）。
  - 包装 `<advisor-review>` 时继续使用 `reviewContext` 的标签转义，不模仿 `chatgpt-headless` 把换行压平成一行。
- **验收**：整文 JSON、包裹散文 JSON、双帧对抗、半截 JSON、NO_CONCERNS 兼容、NO_CONCERNS but verify 防伪、`nit` 不触发 Stop `block` 而 `concern`/`blocker` 触发等用例全部覆盖；超长 `note` 不切断代理对；`summary()` 可按 `severity` 统计（注意同步前端 `loaded` 兼容）。

### 2026-12-27 整体 review 遗留与后续登记项（已实测，待排期）

- [ ] **`ext-apps` 2.x 面板的真机验收**：升级后的面板只在 jsdom 与单元测试里验证过。本机宿主安装包已知认 2025-11-21、2026-01-26 与 2026-07-28 协议版本，与 2.2.0 支持的集合重叠，但仍要在真实 ZCode Desktop 里打开侧栏面板确认连接、主题与轮询正常。验收时顺带确认一件事：2.2.0 把握手能力里的 `availableDisplayModes` 标为弃用，建议改在 UI 资源的 `_meta.ui.availableDisplayModes` 上声明；本机宿主的 `app.asar` 里这个字段只出现在握手能力的协议 schema 中，没有读取资源元数据的迹象【实测·字符串检索】，所以这次保持原样，等确认宿主读取的是哪一处之后，再决定是否在资源上同时声明。
- [ ] **观察项：`curl -u admin:<密钥>` 无键名形态不脱敏**：该形态缺少显式凭据键名，在深度 1 即不脱敏；是否纳入后续范围待所有者裁决。
- [ ] **既有脱敏缺口与范围收窄已知限制（待后续排期）**：shell 相邻引号拼接（如 `"x-api-key=""<密钥>""`、`--header 'X-Api-Key: '"<密钥>"''`）、方括号下标赋值（如 `d["api_key"]="<密钥>"`、`config["password"] = "<密钥>"`）、`curl --cookie` / `-b` 命令行参数、复数键名 `cookies:`、`res.cookie("sid", "…")` 位置参数、无引号 YAML `cookie:` 映射块、不含 `=`、不含 RFC 6265 属性且由多个词组成的畸形 `Cookie:` 行（单令牌行首值已归入通道 3，不在此列），以及紧凑视图下「缩进整段留在首块尾部、次块直接以值开头」与「续行值中间被切开」两种折行切分。阶段 1 四个 PR 带限制接受的已知限制全文在 [2026-12-28-phase1-acceptance.md](./2026-12-28-phase1-acceptance.md) 第 5.2、5.3、5.5 节，图片屏障切断折行头的后果见该文件第 5.3 节末的补登记。
- [ ] **阶段 1 PR 4 遗留（2026-12-31，部分已收口；脱敏特性已冻结）**：(a) `curl -v` 输出的 `> Cookie:` 与 `< Set-Cookie:` 已随 PR #12 闭环（见第 1 节「高概率现实脱敏补缺与裸 `token` 口径对齐」行），本项仅保留列表项 `- Cookie:` 里的 Cookie 头不脱敏（通道 3 合同范围外，本机真实语料 0 次）；(b) 验收清单第 5.2 节末已知限制 ① 与 ② 的两处低成本修法方向（细节见该处；其中 ① 的通道 3 吞键名路径已由 PR #13 并集收集顺带修掉，其余随脱敏特性冻结暂不施工，若未来重启实施须把「Cookie 键注入每一层转义并与旧凭据相邻」的语料纳入新旧差分）；(c) 同处已知限制 ⑦ 的测试债已随 PR #13 闭环（见第 1 节「脱敏器行为锚点、单串并集统一与脱敏特性冻结」行）。
- [ ] **观察项（低优先级）：`src/core/version.ts` 把整份 `package.json` 内联进产物**：JSON 导入会让 `package.json` 的全部内容（含 `scripts` 与 `devDependencies`）进入 `dist/panel.html` 与 `dist/server.mjs`，多出约 700 字节（2026-12-27 工程面调优第二轮评审提出，没有违反当时的验收标准，未处理；原记录在已删除的工程调优交接文档里，见第 7.5 节）。
- [ ] **观察项（低优先级）：多次能力探针的设计线索**：2026-12-22 的生态调研留下一个未立项的想法——对同一顾问模型用生产参数连跑 N 次（如 5 次），输出通过率、p50 与 p95 耗时和失败分类，并如实附上「N 次全过仍有约 45% 的 95% 置信失败率上界（1 − 0.05^(1/N)）」而不下绝对可用的判决。它需要新增面板按钮、`actions.ts` 动作与非阻断的并发探针配额，投入产出比低于当时各批次，只作线索保留，不是待办；原文见 git 提交 `ec310d4` 中的 `docs/2026-12-22-review-and-ecosystem.md`。
- [ ] **低优先级：`npm version --no-git-tag-version` 下的清单部分暂存**：`scripts/sync-version.mjs:inside` 仅判断当前是否处于 git 工作区内即对 `.zcode-plugin/plugin.json` 与 `marketplace.json` 执行 `git add`，使用 `--no-git-tag-version` 时会造成 2 个已暂存加 2 个未暂存（2026-12-28 第三轮独立评审实测；仅登记）。

### 2026-12-31 收口审视发现（已实测；脱敏特性已冻结，仅余 3 项非脱敏后续）

阶段 1 四批合入后做了一次整体审视（independent-review run `dwfrun-e36204d2-e353-428e-8c1f-f93a7490cd83`，结论「复核通过」，7 条发现均为中或低）。审视的判断是：按个人使用的威胁模型，原第 1、2 条（转录路径厂商密钥前缀/通用变量名与 README 对「配置文件里的裸 `token`」口径）比脱敏器里任何畸形形态的已知限制都更可能真实触发——这两条已随 PR #12 闭环；原第 3、4 条（行为锚点测试与单串路径改用并集收集）已随 PR #13 闭环（均见第 1 节已闭环索引），**脱敏器新特性现已冻结**，不再为低概率畸形边角形态投入返工（仅在出现现实高概率凭据泄漏或明确回归时例外）；性能改造（跨平台基准、`zod` 减重、按需裁剪脱敏）不建议做，因为账本里非测试咨询的端到端耗时中位数约 34 秒、九成分位约 67 秒，本地准备只占其中不到 1%（耗时为本机账本聚合元数据实测，本地准备数字引用评估文档）。以下仅保留尚未闭环的 3 条：

- [ ] **图片屏障切断折行头时续行上的秘密外发（既有设计，后果已补登记）**：需要截图恰好夹在同一个头的两行之间，概率极低；已于 2026-12-31 补登记到验收清单第 5.3 节末，此处只保留排期指针。
- [ ] **本机运行时刷新**：已安装的插件副本仍是 2026-12-24 的 `0.3.0` 构建，不含阶段 1 四个修复（副本产物里 `collectCookieHeaderSpans`、`foldedHeaderEnd`、`nestedAuthHeadAt` 均为 0 次出现）；仓库 `dist/` 已是等价构建但版本号未变，缓存目录按版本分层，同版本重装是否覆盖未实测。建议先 `npm version patch` 再构建，在桌面端刷新市场并更新，装完用一次真实咨询核对账本原文。
- [ ] **CI 覆盖率无阈值（低）**：`package.json` 的 `test:coverage` 只输出不设阈值，`redact.ts` 现有 41 段未覆盖行而 CI 仍为 success（job 级 `timeout-minutes: 20` 已于 PR #11 补齐，见第 1 节）。

### macOS 实验性支持与 CI 补齐（2026-12-31，第一档已闭环）

核心插件在 `src/` 中的平台分支均为 `win32` 对非 `win32`（`src/hooks/relay.ts:startRelay`、`src/core/state-ledger.ts:Store`），`scripts/build.mjs` 对非 `win32` 走同一改写分支，因此由 `.github/workflows/release.yml:release-linux-x64` 同步产出与 `linux-x64.zip` 内容等价的 `zcode-advisor-vX.Y.Z-macos.zip`（兼容 Apple Silicon 与 Intel，无原生二进制，并写入 `SHA256SUMS.txt`），无需额外起 macOS runner 打包。第一档测试兼容修复与 macOS（arm64 / Intel）/ Node 24 CI 门禁已随 PR #11 闭环（见第 1 节「macOS 第一档测试适配、Node 24 矩阵与 CI 超时」行），以下仅保留待真实 Mac 用户反馈后再立项的暂缓项（真机验收见第 3.3 节）：

- [ ] **暂缓项（等真实 Mac 用户反馈后再立项）**：
  - **对话栏快捷按钮（挂件）**：需补齐 `widget/launch.ts:platformGate`、`widget/launch.ts:programs`、`widget/launch.ts:same` 与 `widget/loader.ts:trustedFile` 在 APFS 默认大小写不敏感卷上的比较、`widget/launch.ts:manualExit` 的 `.sh`/`.cmd` 文案、`widget/procfs.ts:validInstall` 对 `.app/Contents/Resources/app.asar` 布局的识别，以及 `widget/loader.ts:cachedPortVerifier` / `widget/standalone.ts:inspect` 基于 `lsof` 与 `ps` 的 fail-closed 端口/进程归属探测（`widget/loader.ts:renderer` 已兼容 `ZCode.app/Contents/Resources/app.asar`）。
  - **CI 下载官方 Mac 版 ZCode 启动做端到端注入**：GitHub Releases 目前停在 `v4.0.0`（滞后于本机 `4.2.4`），无登录能否到达工作区锚点未核实且无插件安装 CLI；若未来探索，先做独立的 `workflow_dispatch` 可行性探针，失败即止。

---

## 3. 测试债与真机验收清单（尚未完成）

### 3.1 变异验证测试债

旧 `v0.2.6` 审计的变异实验（共 225 个变异体）中，`M3`（6 组安全守卫删除后测试仍全绿）、`L6`（16 个资源上限守卫）、`L7`（28 个行为守卫与 10 个纵深防御单层）在 PR #1 中只补了基础用例，**没有重新跑变异确认存活守卫已被杀死**【实测·源码核实有基础用例；变异重跑无记录】。完整变异体清单与候选断言原文保留在提交 `da10583` 的 `docs/2026-12-16-v0.2.6-full-audit.md`（§3.4、§3.6 与附录 F）中，实施时可按需读取该历史文件中的对应条目，不需要恢复整份文档。

重点核对以下具体守卫（若已通过现有测试自然覆盖可跳过）：

- [ ] 按真实文件归属核对历史存活安全守卫：`src/mcp/bridge.ts:bridge`（仅监听 `127.0.0.1` 回环；同一处的 Host 头精确校验已有负向用例）、`src/core/artifact-loader.ts:readBounded`（附件文件符号链接拒绝）、`src/hooks/binding.ts:consumeBinding`（`pending.length !== 1` 与匿名 `cwd` 拒绝）及 `src/mcp/server.ts:consumeBinding`（`host !== input._session_id` 拒绝）；其余历史存活项按旧审计附录 F 各自文件归属逐项核对。
- [ ] `src/core/prompts.ts` 的 `isIntentStub`：单词元分支（无标点、带破折号、动词后跟用户指代等，见 `src/core/prompts.ts:isIntentStub`）逐一做删除/放宽变异，确认测试能区分。
- [ ] 对 2026-12-23 批次 1–3 新增或调整的阈值守卫（如 `leases` 名额、限流冷却、每会话审计保留上限），以及既有的 `reviewCooldown`、`stopBlocks`、200 层深度上限，顺带做一次「改阈值 +1」或「删 `if`」变异验证，确认对应测试失败。
- [ ] **路线图门禁词法器三条规则缺少钉死用例（低级别测试债）**：`test/docs.test.ts` 的符号边界（`test/docs.test.ts:hasSymbol`）、EOF 失步断言（`test/docs.test.ts:stripCode`）以及位于正则可起始位置的块注释样本（`test/docs.test.ts:stripCode`），改坏任一条时 3 项用例仍全通过（2026-12-28 第三轮评审单方变异 MX5 / MX7 / MX8 存活，验收方未复做）。
- [ ] **R2-1 输出根目录隔离守卫在默认环境下未咬人（低级别测试债）**：`widget/loader.ts:connector` 退回相对源码 `../dist/extension.js` 时，仅在「设置了 `ZCODE_ADVISOR_DIST` 且检出目录无 `dist/`」下被 `test/bridge.test.ts` 杀死；在默认环境（检出目录已有 `dist/`、未设变量，即 CI 与日常 `npm test`）下全量 360 项仍全绿（2026-12-28 验收方实测，详见 [2026-12-28-phase1-acceptance.md](./2026-12-28-phase1-acceptance.md) 附录 A.2）。

> 原登记于本节的「脱敏器」变异测试债（阶段 1 PR 2 / PR 4 存活守卫、同义反复/自反断言、转义制表符分支与串行/并集行为锚点）已随 PR #13 全部闭环，见第 1 节「脱敏器行为锚点、单串并集统一与脱敏特性冻结」行；脱敏器新特性现已冻结。

### 3.2 历史工作流快照中未展开的评审报告（非代码阻塞项）

- [ ] **可选的历史档案抽查**：12-17 第 5 轮被手动停止的工作流 `dwfrun-ca597879-f961-4bed-b956-fb52595cf069` 的停止预览中有 14 份评审报告当时未逐份展开（对应旧停止快照第 10 项）。此后代码已历经 12-19 独立复核与根因修复、`da10583` 以及 2026-12-22 本轮审查，因此原停止快照**不再作为代码验收的权威依据**，也不阻塞当前版本。本仓库 `.zcode/workflow-runs/dwfrun-*.mjs` 只是运行前生成的启动脚本（文件头注明 `Generated by @zcode/dynamic-workflow-runtime before every launch`），不是完整报告库；**严禁 Resume、Amend、重建或用 Node 执行该工作流快照**。若所有者未来希望把历史档案本身闭环，只从宿主的工作流运行历史存储中只读提取报告文本，把仍对当前代码成立的新主张逐条验证后并入本文件；在此之前保持本项未勾但标注为非阻塞。12-17 停止快照的 10 项遗留已于 2026-12-22 逐条核销（均有对应测试；第 6 项的未知键名媒体布局归入 3.3 节真机观察），核销明细见 git 提交 `ec310d4` 中的 `docs/2026-12-22-review-and-ecosystem.md`；同文档「核查后确认无问题或已关闭的怀疑项」的四条分别对应本文件第 1 节的 `retryLocked` 与面板世代校验条目、第 6 节的 `permissionDecision: 'allow'` 限定，不再重复登记。

### 3.3 真实 ZCode Desktop 与真实供应商端到端验收

单元测试使用了本地假服务与桩 `send`；以下宿主内行为尚未在实机上完整跑通：

- [ ] **Windows 真实桌面链路**：在真实 ZCode Desktop（4.2.x）中验证 Windows 命名管道 `relay.exe` 路径以及 MCP 未就绪时 Node CLI 回退路径；确认原生 `relay.exe` 的 ACL/凭据握手在真实宿主 Hook 调用下工作（Linux 下 9 项跳过用例只代表单测在 Windows 通过，不等于宿主内完整链路）。本机没有 `pwsh`，PowerShell 版标签守卫与 Windows 构建路径分支（`scripts/build-relay.mjs` 在 win32 下的绝对输出路径、junction 形式的 `node_modules` 链接）只做过静态审阅，运行时只由 GitHub Actions 的 Windows 作业覆盖（2026-12-27 工程调优交接记录的未实测声明；该作业在 `ec310d4` 等提交上为 success）。
- [ ] **Stop 与 UPS 宿主语义**：在真实宿主触发连续 `block`，核对 `stop_hook_active` 字段名与取值、`stopBlocks` 在第 2 次打回后到顶写 `final_capped`、宿主第 3 次续跑兜底行为；确认非续跑路径的终审失败告知在**下一条真实用户消息**送达一次（不在 Stop 上做多付一轮的通知）。
- [ ] **PreToolUse 注入语义**：确认真实宿主对 `updatedInput: { _session_id, question }` 是合并还是整体替换参数（目前 `bind()` 返回的新对象至多含这两个键，`question` 非空时才包含；若宿主是整体替换，模型传入的其他合法字段会被丢弃——`advisor` 的 schema 里除内部字段外只有隐藏的可选参数 `question`（裁决 D7），风险受控，但仍需实机确认）。
- [ ] **Linux 9335 冷启动**：在真实 Linux ZCode Desktop 环境中验证 `dist/start-advisor.sh` 冷启动查找可执行文件、拉起调试端口与挂载挂件的全流程（`README.md`「对话栏快捷按钮」已声明该路径尚未在真实环境端到端验证）。
- [ ] **macOS 真实桌面链路（Apple Silicon 优先，Intel 无原生组件理论兼容）**：在真实 macOS ZCode Desktop（从 Finder / Dock 而非终端启动）中验证：① 宿主的登录 shell `PATH` 采集与 `/opt/homebrew/bin` 兜底是否将用户本机安装的 Node.js 22.16+ 正确传给 `type: "process"` Hooks（上游源码已核实 ZCode 的 `node-fallback` 仅覆盖 stdio MCP、明确排除 Hooks，故系统缺少 Node 22.16+ 时虽能拉起侧栏但 Hook 会静默失效导致 `advisor({})` 报 `session_unbound`）；② 安装 `zcode-advisor-vX.Y.Z-macos.zip` 发布包后，Hooks、MCP 工具、侧栏面板，以及对 `~/.zcode/cli/db/db.sqlite` 与 `~/.zcode/v2/provider_config.json` 的只读读取与供应商导入全流程正常。
- [ ] **四种模式与恢复真机流程**：真实供应商下验证 `hybrid` 防重复终审（1 条 `tool` 记录、无多余 `final`）、`proactive` 步数触发与超时 3/10/30 分钟冷却、HTTP 401/403/404 真实停机与修复恢复。
- [ ] **七种协议与缓存计费**：用真实外部供应商（非本地 HTTP 桩）分别验证 OpenAI Chat、Responses、Anthropic Messages、MiniMax（Chat 与 Anthropic Messages 两种协议）、Kimi、Gemini 协议适配的端点拼接、鉴权、推理参数与 usage 字段；观测长会话在稳态追加时的真实 Prompt Cache 命中率，验证滑动窗口滞回与图片槽位策略在真实供应商缓存上的收益。
- [ ] **发版一致性门禁**（每次发新版前执行）：`package.json` 是版本号唯一的手写来源——`src/core/version.ts` 读取它，`src/mcp/server.ts` 与 `src/ui/panel.ts` 引用它，构建把版本盖进暂存的两个清单；仓库根目录的 `.zcode-plugin/plugin.json` 与 `marketplace.json` 由 `npm version` 的生命周期脚本 `scripts/sync-version.mjs` 同步，该脚本改写之后会把两份清单一并 `git add`（npm 的发布提交本身只收 `package.json` 与锁文件）；手动改 `package.json` 时要自行同步并一起提交，`test/package.test.ts` 会拦住不一致，而 Release 在标签检出上跑测试，漏交会直接阻断发布。在 Windows 与 Linux 上分别执行 `npm run typecheck && npm run build && npm test`；Release 工作流会拒绝与 `package.json` 版本不一致的 tag；校验发布 zip 内必需文件清单与 `SHA256SUMS.txt` 两条哈希均与 Release 页资产一致。推送含 `.github/workflows/*` 改动的提交需要带 `workflow` 权限的令牌，普通令牌会被拒（2026-12-27 实测；不改工作流的提交用普通登录即可推送）。

---

## 4. 产品决策裁决记录（2026-12-23 所有者已全部拍板）

以下 6 项原开放产品决策已于 2026-12-23 全部经所有者拍板定案，2026-12-27 追加 D7：

| 编号 | 议题 | 裁决结论 | 落地状态 |
|---|---|---|---|
| **D1** | 子智能体是否允许调用顾问 | **允许受限调用**：为提升子智能体提交结论的水平，允许子智能体在受控频次与安全边界内调用顾问（双通道：主会话维持一次性 `PreToolUse` 票据不变；子智能体通过宿主 `com.zcode/request-context` + `db.sqlite` 父链校验 + `span_id` 防重放准入，单子智能体上限 2 次、单子智能体连败上限 2 次、父回合全部子智能体合计上限 8 次，受全局并发名额 4 约束，仅读自身转录、继承顶层父会话模式与模型配置并记账至父会话面板）。 | **已实现并闭环**（见第 1 节索引） |
| **D2** | 纯 `proactive` 停机是否临时放开手动恢复咨询 | **不破例**：保持纯自动模式定位清晰，统一通过连接测试成功、面板「恢复自动评审」按钮、修正配置或 `/advisor on` 恢复。 | **已闭环**（沿用 B1-2 实现） |
| **D3** | 卡关检查点是否升级为自动付费审查 | **保持免费提醒**：维持 B2-2 零额外 API 费用的简短提示，先观察实际纠偏效果。 | **已闭环**（沿用 B2-2 实现） |
| **D4** | review 输出契约是否切换为四级 JSON severity 帧（B3-2） | **先保持现状观察**：沿用 `NO_CONCERNS` 文本哨兵与撤回规则，暂不实施 B3-2；保留规格于第 2 节备查。 | **暂缓观察** |
| **D5** | 非超时、非限流的 `provider_error`（如 5xx）是否进入跨次冷却 | **先不加硬冷却**：保留 B1-1 单次请求内退避重试 + B2-3 滑窗健康告警，避免临时抖动导致长时间停摆。 | **已闭环**（沿用 B1-1 / B2-3） |
| **D6** | `hybrid` 模式下纯只读问答是否跳过 `Stop` 终审 | **保持现状**：纯阅读分析结论同样属于用户交付物，继续纳入 `Stop` 终审把关，不做脆弱的命令只读猜测。 | **已闭环**（保持现有语义） |
| **D7** | `advisor` 工具 schema 里公开、但提示词声明“无参数”的 `question` 参数怎么处理 | **保留为隐藏参数**：schema、`bind()` 的摘要绑定与序列化尾注保持不变，工具描述、guidance 与 `/advisor ask` 继续声明不带参数；`question` 只作为兼容路径存在，不向模型宣传。 | **已闭环**（仅修正文档口径） |

---

## 5. 宿主行为与平台约束（实现前必须遵守或复核）

以下来自旧路线图 §3 对 ZCode 宿主源码快照（2026-12-13，桌面版 4.2.0）的逐行核对，以及当前项目测试锁定值。宿主升级后若行为相关，需对照当前安装包（Linux `/opt/ZCode/resources/...` 或官方仓库固定 commit）复核。**本机桌面版现为 4.2.4（2026-12-31 实测），下列 8 条尚未针对 4.2.4 复核**；`README.md` 的「Windows 实测 4.2.0，Linux 实测 4.2.1」与「对照 ZCode 4.2.0」同样落后于当前安装版本，复核后一并更新：

1. **Stop 续跑硬上限为每轮 3 次**（宿主 `MAX_STOP_HOOK_CONTINUATIONS = 3`，每轮新 turn 归零）。本插件自建上限 `MAX_STOP_BLOCKS = 2` 是为了留出返工后复核并提前给出 `final_capped` 告知，不是宿主只有一个上限。
2. **非续跑路径宿主不持久化 Stop 钩子的 `additionalContext`**：只有 `decision: 'block'` 触发续跑时，宿主才会把 Stop 的上下文写入后续 turn。因此终审失败/跳过的告知必须记到 `State.finalNotice` 等状态里，在下一次真实 `UserPromptSubmit` 注入，**不能**在返回 `{}` 的 Stop 响应里塞 `additionalContext` 指望模型看到。
3. **异步 `command` 型 Hook 的输出不回流到当前 turn**：宿主约定异步 command 生命周期独立于当前 turn。本项目 Hook 均为同步 `type: "process"` 调用；不要用异步后台进程输出替代同步终审决策。
4. **Hook 自身出错默认 fail-open**：`cli.ts` 捕获运行时异常输出 `{}` 并保持退出码 0（参数解析非法时 `exitCode = 1` 由宿主 fail-open 处理）；`relay.ts` 在 dispatch 异常时也回复 `'{}'`。修改错误处理时保持「绝不因插件内部故障卡死用户主会话」的方向，同时区分鉴权失败（fail-closed，中继直接断连）与运行时异常（fail-open）。
5. **Hook 超时时间不被压缩**：宿主按 `hooks.json` 的 `timeoutMs` 原值生效。当前 `hooks.json` 中 `SessionStart`/`UserPromptSubmit`/`PreToolUse` 为 5000ms，`PostToolUse`/`PostToolUseFailure`/`Stop` 为 600000ms；MCP `advisor` 超时为 610000ms（`test/package.test.ts:timeoutMs` 锁定）。`MAX_TIMEOUT_MS=600000`、`MAX_HOOK_TIMEOUT_MS=597000`、`MAX_RELAY_TIMEOUT_MS=599000`（`src/core/types.ts:MAX_HOOK_TIMEOUT_MS`）的 1–3 秒梯度是给插件内部超时结算和管道回包预留余量的，**不要**把它们改成相等或颠倒。
6. **工具注入上下文长度上限**：`PostToolUse` 等 Hook 的 `additionalContext` 宿主上限约为 10,000 字符（宿主 `TOOL_HOOK_CONTEXT_MAX_CHARS`），`src/hooks/dispatch.ts:context` 已按 `text.slice(0, 10000)` 截断。任何新增提示都必须精炼且不含原始错误全文。若未来计划通过 `PreToolUse` 的 `updatedInput` 往子代理 `prompt` 回传大段文本，需先核对当前宿主对 Hook stdout JSON 的总字节上限，不要直接照搬外部项目写死的 32768/30000 字节数值。
7. **事件全集**：宿主有 7 个 Hook 事件（含 `PermissionRequest`），本项目注册并使用其中 6 个（`src/hooks/events.ts:hookEvents`，`test/package.test.ts` 锁定六键结构与 matcher）。新增事件必须同步改 `events.ts`、构建脚本改写逻辑和 `package.test.ts`，并先证明不与现有 Hook 重复触发。
8. **平台与边界定位**：官方支持目标为 Windows x64 与 Linux x64 上的 ZCode Desktop；**macOS** 纳入实验性核心支持（仅 Hooks + MCP + 侧栏面板，提供独立 `macos.zip` 发布包，与 `linux-x64.zip` 内容等价，不含对话栏快捷按钮；Apple Silicon 与 Intel 均无原生组件，已通过 macOS arm64/Intel CI，待真机验收）。核心架构走「MCP Server + 同步 Hooks + 只读宿主 SQLite (`mode=ro`) + 本地 Hook 侧写回退 + MCP Apps 侧栏」，不修改 ZCode 安装文件，不写宿主会话数据库，不向主模型暴露面板专用工具（`_meta.ui.visibility: ['app']`）。对照上游 `zai-org/ZCode` 源码（2026-12-31 直读）另核实两项宿主行为：① Electron `node-fallback`（Node 24.21，见上游 `apps/zcode-cli/docs/design/v2/mcp-node-fallback.md` 与 `apps/zcode-cli/packages/core/src/hooks/configured-runner-callback.ts`）仅作用于 stdio MCP，明确排除 Hooks，因此非 Windows 平台仍须宿主 `PATH` 上存在 Node.js 22.16+（macOS 桌面端通过上游 `packages/services/src/runtime-tools/runtimeCommandEnv.ts` 的登录 shell 采集与 `/usr/local/bin:/opt/homebrew/bin` 兜底补齐 GUI `PATH`）；② 默认宿主数据根在三端统一为 `~/.zcode`（`cli/db/db.sqlite`、`v2/provider_config.json`、`cli/plugins/data/...`，见上游 `packages/services/src/paths.ts` 与 `apps/zcode-cli/packages/bootstrap/src/app/paths.ts`）。

---

## 6. 已否决与不吸收清单

下表汇总了 12-16 多模型评审裁决、早期 Wave 1–3 评审裁决、2026-12-22 外部生态对比中新确认的反面方案，以及 2026-12-27 架构评估与三轮交叉复核中实测否决的方案。**除非出现表中注明的新证据或前提变化，否则不要再提这些提案**。

| 方案 | 来源 | 否决理由与边界 |
|---|---|---|
| 终审异步化（detached worker + 转录快照）或用异步 Hook 承载审查 | S `advisor-hook.js` | 插件承诺「交付前复核」，异步等于交付后才出结果；宿主异步 command Hook 输出不回流当前 turn；本项目直读第一方 SQLite 不存在 S 临时转录每轮即删的问题。 |
| 中途巡检立即异步化 | S；GLM 裁决「暂缓」 | 默认 `midTurn` 关闭，痛点未实测。这是「暂缓」而非永久禁止：若未来实测同步巡检阻塞工具链严重，只能采用「PostToolUse 同步序列化快照→后台发起→结果存 State→下一次 PostToolUse/UPS 的 `additionalContext` 送达」的形态，且 `Stop` 终审必须保持同步权威。 |
| 超时软停 salvage（打断正在生成的流拿半截建议） | 早期 survey 提案 D3 | 本项目全协议均走非流式单次 HTTP 请求（非 Gemini 协议传 `stream: false`，Gemini 走非流式 `:generateContent` 端点，`src/core/provider-client.ts:payload`），没有中途插话取部分流的通道；超时已统一收敛为明确的 `timed_out` fallback 与冷却。 |
| 意见正文哈希去重环（如 20 条 ring） | S `NOTE_DEDUPE_RING` | 换措辞即绕过；真问题被误驳一次后 20 轮内无法重提；被挤掉的意见撤回哈希机制复杂且脆弱。改用 B1-5 的语义撤回规则和提示词纪律。 |
| 文件哈希钉死的批准状态机 | J、St | 本项目是转录级审查而非纯 diff 审查；Hook 只看得见 Write/Edit，Bash 改文件不可见；J 还有「删文件产生空哈希跳过检查」的洞。 |
| jannotix 三道 `PreToolUse` deny 门禁 | J `advisor-hook.mjs` | 把「顾问建议」变成硬门禁，违背主模型保留最终决定权的产品立场；Bash 盲区仍在；其「调用 advisor 一次即解锁、不看裁决内容」的逻辑是反面教材。 |
| 给纯 `tool` 模式加 `Stop` 强拦 nudge（旧 C2） | faker-kit 类提案；Q3 裁决 | `hybrid` 已覆盖「按需咨询 + 交付前兜底」；纯 `tool` 强拦会多烧一轮主模型与一轮顾问。D6 已拍板保持现状（纯阅读分析结论同样属于交付物），不复活 `tool` 强拦。 |
| 顾问 tool-use 循环 / 给顾问 `Bash` 让其自己翻页查文件 | St `fullTranscript` 模式 | 在同步 Hook 下成倍放大等待与 token（St README 自报单次真实咨询约 25 万 tokens / 6 分 40 秒）；破坏顾问只读建议的安全边界（Bash 可写文件）；7 种协议也无法统一承载工具循环。需要补料只做 B3-3 宿主侧单轮补料。 |
| 跳掉 `<prev_model_think>` 或暴力蒸馏（原版 D1：参数 300 字 / 结果 500 字截断） | 外部 `external-advisor` 等；Q4 裁决 | Claude Code JSONL 被宿主剥掉思考正文的前提在 ZCode SQLite 不成立，ZCode 保留了完整 reasoning；丢掉推理过程与工具细节会显著降低顾问判断质量。只保留超大单条 `tool_result` 的先脱敏后确定性首尾截断（128k/32k 阈值）。 |
| 6 字段 Confidence 模板 / 单句 120 字压缩提示词 / S 的 take-last 用于行式 `Verdict` | S 提示词与解析器；Q2 裁决 | 6 字段模板在 300 词上限内挤占实质建议；120 字上限与三段式契约冲突；行式 `Verdict` 做 take-last 会被转录中引用的 `Verdict: stop` 劫持（保持现有矛盾降 `unknown`）。take-last 只允许在 B3-2 的 JSON 帧形态下讨论。 |
| 原样照搬 oracle 硬负向清单（禁「问是否 ready to ship」） | oracle | 与本项目 `guidance` 的「When you believe the task is complete」正面冲突。只允许软化后的反橡皮图章示例（已实现于 `guidance`）。 |
| relay 跨平台 Unix socket / 通用 C 中继抽象 | 旧 P1-6 候选 | 非 Windows 已有 Node CLI 回退且已上 Linux CI；多平台原生 IPC 维护成本为负 ROI。缺的是 Windows 真机链路验收，不是抽象层。 |
| 文件锁状态协议 / 非原子 JSON 状态文件 / 全局 `/tmp` 冷却文件 / 先扣冷却再调 API | S `state.js`；chatgpt-headless；St | 本项目已有 SQLite `BEGIN IMMEDIATE` + WAL + 会话租约，强于无事务文件锁。chatgpt-headless 的全局 tmp 状态文件造成跨会话互相冷却、请求失败白扣冷却、并发写覆盖；St 非原子 `writeFileSync` 丢更新。一律用 SQLite 事务按会话记账，且只在确认进入执行后占用额度。 |
| 对 Bash 加 `PreToolUse` 拦截 | — | 命令语义猜测脆弱、误报多，并与用户已有的 secret-guard / Mimosa 钩子重叠。 |
| 用 `PermissionRequest` 或返回 `block` 做通知 | — | `PermissionRequest` 用于越权审批而非顾问提示；`block` 会强制多付一轮主模型续跑。通知统一走下一次真实 `UserPromptSubmit` 的一次性 `additionalContext`。 |
| 给非 advisor 工具返回 `permissionDecision: 'allow'` 以附带风险警告 | chatgpt-headless `guard-dangerous-edits.mjs`【子代理直读】 | 在 ZCode Hook 契约下 `allow` 表示允许工具执行，可能绕过用户本应看到的权限确认弹窗。本项目 `PreToolUse` 返回 `allow` 必须永远严格限定在精确 `^mcp__plugin_zcode-advisor_advisor__advisor$` matcher 内。 |
| 先按长度/字节截断，再做正则脱敏 | St `buildBriefWithExcerpt`；早期 survey 勘误 #3【子代理直读 + 实测】 | 密钥被截成片段后不再匹配 `sk-` 长度正则或固定长度匹配，残段明文发给外部模型。任何限幅、切片、分页之前都必须先对完整单条内容执行脱敏。 |
| 把随轮变化的转录计数放进 `opening` 或缓存块头部 | St header；旧 P1-2 陷阱 | 会改变 Anthropic `cache_control` 覆盖的前缀或 OpenAI 系公共前缀，击穿 Prompt Cache。变化的统计只能放非缓存 `trailer`。 |
| 把子代理「异步启动回执」计为已完成顾问咨询 | St `lastConsultSeq`【子代理直读】 | 子代理还在后台跑、零建议返回时 `Stop` 门禁已放行。门禁只能认真实顾问回答到达（本项目同步 `consult` 落账后才算数）。 |
| 依赖宿主私有 Hook 字段并 fail-closed `exit 2` / 硬编码宿主小版本 / `.sh` 依赖 `jq`+`shasum` | `atebites-hub/advisor` `enforce.sh`【子代理直读】 | 其强读的 `runtimeAttestation`、`childRuntimeEvidence` 不在官方 ZCode Hook 契约中，装到官方 ZCode 会因 `exit 2` 拒绝全部匹配 Agent 调用；硬编码 `"0.16.3"` 随宿主升级失效；shebang 直跑 `.sh` 与外部命令依赖破坏 Windows 与精简 PATH。如需核对模型/终态，直接读现有直连 HTTP 响应字段（`matchesModel`、`finishReason`/`stop_reason`）。 |
| 宽松的首/尾 token 斜杠命令识别 | St `detectCommand`【子代理直读】 | 用户正文结尾写「怎么用 /advisor on」也可能被误判执行。保持本项目 `src/hooks/command.ts:expanded` 的 `raw` 全串锚定正则与 `expanded` 斜杠命令展开模板首段匹配。 |
| 读写共享的 `~/.codex/auth.json` 管理 OAuth refresh token | chatgpt-headless `loadAuth`【子代理直读】 | 与同时运行的 Codex CLI 发生 refresh token 轮换互相覆盖；其 SessionStart JWT 本地预检对本项目也不适用——本项目不导入 OAuth/密钥链 token，只支持独立 API Key 与 `${ENV_VAR}`。除非单独立项隔离凭据存储，否则不引入。 |
| 默认开启含 prompt/reply 正文的第二套 transcript 日志或弱脱敏 debug 落盘 | chatgpt-headless `CHATGPT_HL_TRANSCRIPTS` 默认 on；A `hooks.go`【子代理直读 + 旧裁决】 | 在 SQLite 审计账本之外再写一套日志会造成隐私暴露面与磁盘膨胀双倍化，且外部正则脱敏覆盖不全。继续只写受控 `redactor` 清洗后的侧写（用于回退重建）和 SQLite `audit`（原文单独放 `audit_original` 按需读取）。 |
| 无上限的「每条发现派一个 validator 子代理」并发扇出 / 用提示词禁止工具自检 | `compota334/code-review`【子代理直读】 | finder 多报时瞬间扇出 N 个并发子代理烧 token；强制声明「工具不会出错、不要试探」会压制必要的验证命令。若需复核，优先顾问单次自检提示，或至多 1 个受 B3-4 全局名额约束的复核，不做无界扇出。 |
| 把 `chatgpt_panel` 式多模型并发拼接作为默认能力 | chatgpt-headless `chatgpt_panel`【子代理直读】 | 并行 N 个模型直接翻倍 token 成本，输出只是把各模型字符串拼在一起、无收敛裁决。如未来确有「多顾问合议」需求，需作为独立产品特性立项（带全局名额、结构化裁决与成本开关），不作为顺手借鉴。 |
| 引入无 LICENSE 或非兼容许可证代码/文本 | A `at-least`（无 LICENSE）、`Amer-CN/collab-mode`（无 LICENSE）、`trailofbits/skills`（CC BY-SA 4.0）、`compota334`（NOASSERTION） | 无 LICENSE 的仓库禁止复制任何代码或长段文本；CC BY-SA 与 NOASSERTION 材料只借抽象思想，用自己的话重写实现。 |
| 进程内微缓存与探针改写一类微优化：缓存 Zod 校验后的 `config`、`secrets`、`redactor`，缓存 SQLite 预编译语句与 `summary()`，按 `user_version` 跳过建表 DDL，让 `probeSession` 先查计数再取标记 | 2026-12-27 架构评估与三轮交叉复核【实测】 | 逐项实测都只有微秒级到 2 ms：`config()` 4–15 µs、DDL 约 10 µs、`prepare()` 约 2 µs、`summary()` 500 行约 2 ms、探针在真实会话上 0.65–1.24 ms；相对约 80 ms 的 Hook 冷启动与 200–300 ms 的大会话转录准备都是噪声。Linux 上每个 Hook 事件都是新进程，进程内缓存跨不了事件；按 `user_version` 跳过 DDL 还会多出一个模式漂移的失败点。除非 Hook 改为常驻进程且实测证明这些调用成为瓶颈，否则不要再提。 |
| 不修正脱敏顺序的朴素「单遍去重」，以及只缓存裸 `JSON.parse` 结果的增量读取 | 同上【实测】 | 直接去掉读取层的凭据扫描会漏密钥：序列化层对工具调用参数是先 `JSON.stringify` 再脱敏，JSON 转义后的换行会被跨行吞并，YAML 列表与二次转义 JSON 里的凭据会明文漏出；对象型工具返回值走读取层的序列化路径，同样会漏。只缓存裸解析对象的增量读取针对的只是约 6% 的读取下限。单遍脱敏只有在把叶子级脱敏下沉到序列化层、并保住读取层对对象型返回值的叶子级脱敏之后才成立，规格见评估文档 §4.2 路径 1，且以两处脱敏缺陷（折行 `Authorization` 续行漏脱敏、兜底重扫吞 `</tool_call>`）的修复为前置——两处已随阶段 1 的 PR 3 与 PR 2 修复并通过验收。 |

---

## 7. 参考源码索引与历史回溯

### 7.1 上游标杆：MiniMax Code（MIT）

- 固定参考提交：`787f87af8420e55fb7f3c51e254db696e6eb3ab2`（与 `README.md`、`THIRD_PARTY_NOTICES.txt` 声明一致）。
- 关键源码路径（链接均固定到该提交）：
  - [`advisor-config.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/config/src/advisor-config.ts)、[`advisor-switch.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/config/src/advisor-switch.ts)：模式、默认配置与开关。
  - [`advisor-call.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/shared/src/advisor-call.ts)：超时常量与 `<advisor-review>` 标签常量。
  - [`advisor-agent-product.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-agent-product.ts)：模型冻结绑定与禁止静默回退主模型。
  - [`advisor-capture.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-capture.ts)：调用指南与多模态 `imagesKept` 判定。
  - [`advisor-transcript.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-transcript.ts)：`transcript` 序列化、思考隔离、闭合标签转义与缓存边界（本项目 `transcript-serializer.ts` 改编自该文件，修改时保留版权头与 `THIRD_PARTY_NOTICES.txt`）。
  - [`advisor-tool.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-tool.ts)、[`advisor-review.ts`](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-review.ts)：工具与自动评审提示词、结果分类。

### 7.2 宿主契约参考：ZCode 官方仓库

- 仓库：https://github.com/zai-org/ZCode （`main` 路径可能随重构漂移；README 当前对照提交为 `82a618d43999f50b22115cfba5d602ec2c6b9e8b`，查历史结论用该固定提交，查当前宿主行为则优先对照本机已安装版本的发行产物）。
- 关键文件（旧设计文档核实用过的路径，引用时若 404 请用 GitHub 代码搜索按文件名重新定位）：
  - Hook 契约与输出解析：`docs/hooks-runtime-contract.md`、`apps/zcode-cli/packages/contracts/src/hooks/index.ts`、`apps/zcode-cli/packages/core/src/hooks/configured-runner-input.ts`、`apps/zcode-cli/packages/core/src/hooks/output.ts`、`apps/zcode-cli/packages/core/src/runtime/methods/hooks.ts`（Stop 续跑上限）。
  - Hook 输入注入与超时配置：`apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts`（`updatedInput` 规范化与失败路由）、`apps/zcode-cli/packages/core/src/tool/executor/hook-flow.ts`（`additionalContext` 上限）、`packages/shared/src/workspace-hook-config.ts`（`timeoutMs` 解析）。
  - MCP、UI 与存储：`apps/zcode-cli/packages/core/src/mcp/index.ts`、`UI_PLUGIN.md`、`apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql`、`apps/zcode-cli/packages/bootstrap/src/plugins.ts`。
  - 前端挂件锚点：`packages/shared/src/test-ids.ts`（`chat-model-select-trigger`）、`packages/ui/src/v4/SessionPane.tsx`（`data-session-id`）。

### 7.3 早期思想参考仓库与许可证边界

以下仓库来自 2026-12-16 非 ZCode 专项调研（快照 SHA 当时浅克隆记录，非 ZCode 插件，仅作设计思想出处）：

- MIT（借鉴片段需保留版权声明并更新 `THIRD_PARTY_NOTICES.txt`）：`martinthommesen/oracle`（`c1aaae0`）、`tsnanh/faker-kit`（`3864940`）、`faridyusof727/opencode-plugin-advisor`（`6c4f67a`）、`DannyMac180/sol-advisor`（`37b75ca`）、`cathrynlavery/codex-skill`（`f8e5aaa`）、`antonbabenko/deliberation`（`e833668`）、`raine/consult-llm`（`614e787`，B3-3 文本补料出处）、`alphainfinitus/claude-code-external-advisor`（`f6c0c98`）、`OtherVibes/mcp-as-a-judge`（`896d48a`）。
- **只借思想、禁止复制代码或文本**（无 LICENSE 或非标准/强传染许可）：`at-least/zcode-advisor`（无 LICENSE）、`Amer-CN/collab-mode`（无 LICENSE）、`trailofbits/skills`（CC BY-SA 4.0，`c8b8821`，仅借「空结果仅在完整结束后才算无问题」等抽象思想）、`compota334/code-review`（NOASSERTION）。

### 7.4 2026-12-22 删除的旧文档回溯入口

以下 8 个文件已于 2026-12-22 经所有者批准从工作区删除。需要查阅历史原文（如旧审计的完整变异体附录或初始设计推导过程）时，运行 `git show da10583:docs/<文件名>` 读取，不要恢复到 `docs/`：

1. `2026-12-16-optimization-survey.md`（Wave 1–3 提案与 Q1–Q7 裁决；核心裁决已并入第 1、6 节）
2. `2026-12-16-sibling-review-roadmap.md`（四仓库对比与 P0–P2 路线图；未落地项、否决清单与宿主约束已并入本文件）
3. `2026-12-16-v0.2.6-full-audit.md`（v0.2.6 审计与 225 变异体附录；发现的缺陷均已修复，附录 F 供 §3.1 变异抽查回溯）
4. `2026-12-17-full-audit.md`（v0.2.8 + Linux 未提交改动审计；10 项发现均已修复）
5. `2026-12-17-fix-review-record.md`（12-17 修复台账与 12-19 独立复核补录；其 Windows/WSL 测试通过记录已摘录到第 0 节）
6. `2026-12-17-review-resume-brief.md`（针对 12-17 第 5 轮中断的续跑简报；已被 12-19 独立复核和 `da10583` 取代）
7. `TODO-followup.md`（基于 `03c3a4d` 的待办清单，未再同步后续提交）
8. `2026-12-implementation-plan.md`（v0.2.6 初始架构设计文档；其上游参考索引已并入本节）

### 7.5 2026-12-31 删除的工作记录回溯入口

以下 7 个文件已于 2026-12-31 经所有者批准从工作区删除。它们都是已完成工作的一次性记录，结论已经并入本文件；其中的状态、计数与排期以本文件为准，**不要**用 `git show` 把它们恢复进 `docs/`。需要查阅原文时，运行 `git show ec310d4:docs/<文件名>`：

1. `2026-12-22-review-and-ecosystem.md`（代码复核与 GitHub 同类 Advisor 生态调研；否决方案已并入第 6 节，参考仓库索引已并入第 7 节）
2. `2026-12-23-phase1-fixes.md`（v0.3.0 之前的批次 1 修复记录；已闭环事项见第 1 节）
3. `2026-12-23-phase2-storage-resilience.md`（批次 2 存储治理与失败韧性记录；已闭环事项见第 1 节）
4. `2026-12-23-phase3-context-concurrency.md`（批次 3 长上下文与全局并发记录；已闭环事项见第 1 节）
5. `2026-12-23-decisions-and-d1-subagent.md`（D1 至 D7 产品裁决与 D1 实现；裁决结论见第 4 节）
6. `2026-12-23-round3-review-backlog.md`（三轮独立复验待办与收口记录；摘要见第 1 节「2026-12-23 三轮复验收口」行）
7. `2026-12-27-engineering-tuning-handoff.md`（工程面调优交接记录与勘误；改动已随 PR #4 合入，其第 3.4 节唯一未登记的观察项已搬到第 2 节）
