# zcode-advisor v0.2.8 全仓只读审计（含 Linux 未提交改动）

- 审计日期：2026-12-17
- 审计对象：工作区当前状态（基于 `de62ba3`，含未提交的 Linux 支持改动）
- 方式：全程只读审查源码、运行测试与仓库外最小探针；未修改任何源码、配置或测试文件。
- 环境：Linux x64，Node.js v22.22.0，`npm run typecheck` 0 错误，`npm test` 299 项 / 290 通过 / 0 失败 / 9 跳过。

## 阶段一：项目理解摘要

- 入口：`hooks/hooks.json` 注册 `SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `PostToolUseFailure` / `Stop`；Windows 走 `dist/relay.exe`（`src/hooks/relay.ts` 命名管道鉴权、长度帧、分事件超时），Linux 由 `scripts/build.mjs` 改写为 Node CLI（`dist/hook.mjs`）。鉴权/事件/会话校验在 `src/hooks/events.ts`，`cli.ts` 与 `relay.ts` 共同使用。
- `dispatch`：`SessionStart` 冻结默认配置、写侧写、注入 `<advisor>` 指南；`PreToolUse` 仅对 `mcp__plugin_zcode-advisor_advisor__advisor` 执行 `bind()`（写 `pending` 并把真实 `session_id` 放进 `updatedInput`）；`UserPromptSubmit` 先执行 `/advisor` 控制命令，再在真实回合重置 turn/steps/计数并投递一次性的终审/停机提示；`PostToolUse/Failure` 计数步数、去重、写 JSONL 侧写并按 `reviewEverySteps`/compaction 触发巡检；`Stop` 在存在未审工作时触发终审并用 `decision: "block"` 打回。
- 一次咨询：`consult()` 在 `Store.update` 中做准入（模式、`reviewHalt`、busy、`allowed`、`stopBlocks`、冷却、工具限次）并建立 lease → `readTranscript()` 只读 SQLite（失败回退 sidecar，合并 live hook 与图片附件）→ `serialize()` 按 200k token 预算裁剪、切 Prompt Cache 块并转义标签 → `redactor(store)` + `provider-client.request()` 经 `network.post()` 发往七种协议适配器 → `finalize()` 回收 lease、更新状态、写审计账本。
- 侧栏/挂件：MCP Server（`src/mcp/server.ts`）提供模型工具 `advisor` 与 app-only 面板工具；`bridge()` 在 `127.0.0.1` 上提供带 bearer 凭据的 `/call` 与 `/events`；`/events` 驱动前端挂件（`widget/*`）的 busy/状态刷新；面板快照通过随机 capability URI 读取。
- 状态与配置：`state-ledger.ts` 保存会话状态、pending、seen、audit/audit_original；`config.ts` 保存 provider/selection/secrets（`${ENV_VAR}` 可引用，RSA-OAEP 仅用于面板传入凭据）。
- 四种模式迁移：`select()` 校验 selection 与 `target()`，真实会话同步写 override 与 `defaultAdvisor`，`draft` 只写默认值；`SessionStart` 通过 `freeze()` 把默认值冻结为该会话 override。`off` 禁止工具与自动评审；`tool` 允许工具咨询、无自动评审；`proactive` 禁止工具咨询、按 N 步/compaction 巡检并终审；`hybrid` 同时允许工具咨询与终审（`midTurn` 可选巡检）。`mode` 变更、provider/model/effort 变更、hybrid 关闭 `midTurn`（在途 proactive）会 `rev++`、`releaseReview()` 并作废在途评审；`off→on` 或目标配置变更会清除 `reviewHalt`，`timed_out` 触发跨回合 3/10/30 分钟冷却。
- 模块依赖：`core/*` 为纯领域层（`types` 常量被 hooks/ui 共用）；`hooks/*` 依赖 core 与 config；`mcp/*` 依赖 core+ui contract；`widget/*` 依赖 ui controls/ledger 与自身 loader/procfs/launch；Linux 进程探测在 `widget/procfs.ts`，Windows 原生中继在 `native/relay.c`。

## 阶段二：bug 报告

## [P0] 结构化工具输出中的复合/带前缀凭据键会把明文凭据送进顾问提示词与侧写日志
- 位置: `src/core/redact.ts:42`、`src/core/redact.ts:377`、`src/core/transcript-reader.ts:25`、`src/core/transcript-reader.ts:41`、`src/hooks/dispatch.ts:63`
- 现象: 当凭据字段名不是精确的 `api_key` / `authorization`，而是带前缀或复合名称（如 `x-api-key`、`x-goog-api-key`、`openai_api_key`），且其值是数组或对象时，`redactCredentials()` 会从字段名中间的 `api-key` 开始匹配，漏掉前面的引号，导致 `isJsonProp` 为 false、只把开头的 `[` / `{` 替换成 `[REDACTED]`，内部明文仍留在输出中；结构化读取路径又只按单层属性名（精确匹配 `secretField`）逐叶清洗，直接产生可读的明文。实测对带数组值的 `x-api-key` JSON 字符串调用 `redactCredentials()`，结果形如 `{"x-api-key":[REDACTED]"<SENSITIVE_VALUE>"]`；通过真实 `dispatch` + `consult` 注入 `tool_response: {headers:{'x-api-key':[<SENSITIVE_VALUE>]}}` 后，发送给供应商的 prompt 中出现同样残留明文，侧写文件也含明文。无引号对象形式（凭据键后接 `{value: <SENSITIVE_VALUE>}`）也复现同样残留。
- 证据: 临时探针（仓库外 `/tmp/advisor-probe/probe11.mjs`、`probe12.mjs`、`probe13.mjs`）输出：`prompt contains secret: true`、`sidecar contains secret: true`；`redactCredentials` 对带对象值的 `x-goog-api-key` JSON 返回形如 `{"x-goog-api-key":[REDACTED]"value":"<SENSITIVE_VALUE>"}}` 的畸形结果。
- 依据等级: 实测
- 建议修复方向: 凭据键匹配必须绑定完整键名（允许前缀/复合键），并对 `{` / `[` 容器值整体脱敏；结构化输入输出应以整段序列化文本做共享脱敏而不是仅逐叶字符串清洗。

## [P0] 侧写 JSONL 对结构化 `tool_input` / `tool_response` 中的带前缀凭据字段明文落盘
- 位置: `src/hooks/dispatch.ts:36`、`src/hooks/dispatch.ts:63`、`src/core/transcript-reader.ts:25`、`src/core/transcript-reader.ts:44`
- 现象: `record()` 的 JSON replacer 只对精确匹配 `^(?:api[_-]?key|authorization|...)$` 的属性名直接替换，`x-api-key` / `x-goog-api-key` 不匹配；随后对属性值单独调用 `clean(value)`，因值本身只是裸值（没有 `key=value` 上下文），`redactCredentials()` 无法识别，结果明文原样写入侧写 JSONL。`transcript-reader.serialized()` 对 SQLite/hook 结构化 JSON 采用同样的逐叶清洗，存在同一路径缺陷（简单字符串值在后续整块清洗时可能被补脱敏，但侧写已经先落盘；容器值则连 prompt 也泄露，见上一条）。
- 证据: 探针 `probe6.mjs` 用 `dispatch` 写入 `tool_response: {headers:{'x-api-key': <SENSITIVE_VALUE>, 'x-goog-api-key': <SENSITIVE_VALUE>}}`，读取侧写输出 `sidecar contains x-api-key secret: true`、`sidecar contains x-goog secret: true`，侧写原行中两键均为明文；同一敏感值出现在 `tool_input` 时也复现。
- 依据等级: 实测
- 建议修复方向: 将 `secretField` 与 `redactCredentials` 的键名识别统一扩展为前缀/复合认证头，并在侧写落盘前对整条序列化结果做一次统一脱敏（或对结构化载荷递归按键名+完整值上下文处理）。

## [P1] 共享 redactor 漏掉 base64 媒体 URL，用户/助手文本、sidecar 日志与账本原文仍会携带原始 data URL
- 位置: `src/core/config.ts:265`、`src/core/config.ts:270`、`src/hooks/dispatch.ts:49`、`src/core/consultation.ts:313`、`src/core/consultation.ts:405`
- 现象: `redactor(store)` 只调用 `redactCredentials()`，没有调用 `redactMediaDataUrls()`（也没有 reader 的 `jsonBinary` 清理）；只有 `transcript-reader.cleanText()` 在读取工具输出字符串/预览时调用媒体脱敏。用户消息、助手文本/思考块、系统提示中的 `data:...;base64,...` 以及 advisor 自己的返回内容都不经过 `cleanText()`，因此会原样进入发送给供应商的 prompt、侧写日志和审计账本文本/原文。实测构造用户 prompt 含 `data:text/plain;base64,<BASE64>` 后，`captured` prompt 与侧写文件都包含完整 data URL；advisor 返回该 data URL 时 `history` 的 `text` 也保留完整值。README 第 114 行明确声明发送前、侧写日志和账本原文统一脱敏并包含 base64 媒体 URL，与实现不符。
- 证据: 临时探针 `probe15.mjs` 输出 `redactor(media)` 原样返回、`prompt contains media: true`、`sidecar contains media: true`；`probe16.mjs` 输出 `text contains media true`（短建议直接写入 audit entry）。现有测试 `test/hooks.test.ts:796` 只验证工具输出经 reader 的 `cleanText` 后 prompt 出现 `[media omitted]`，未覆盖用户文本/sidecar/账本原文的媒体路径。
- 依据等级: 实测
- 建议修复方向: 让共享 `redactor` 组合 `redactMediaDataUrls`（及 base64 JSON 字段清理），或在 sidecar/发送/账本所有写入点统一经过同一媒体+凭据清理函数，并补充用户文本与账本原文的回归测试。

## [P1] hybrid 模式下 advisor 工具咨询失败会清空未审步骤并静默跳过 Stop 终审
- 位置: `src/core/consultation.ts:240`、`src/core/consultation.ts:244`、`src/core/consultation.ts:472`、`src/hooks/dispatch.ts:176`
- 现象: 准入阶段对所有非 test 咨询都把 `state.steps` 清零并仅在 lease 中保存 `reserved.steps`；但 `finalize()` 只在 `cancelled` 时恢复步骤，且仅在 `kind === 'proactive'` 失败时设置 `pendingFinal`。在 `hybrid` 模式下模型已有工具步骤后调用 `advisor` 工具，若该工具咨询因网络/预检/超时/空响应失败（任何非 reviewed、非 interrupted 结局），`steps` 已为 0、`pendingFinal` 仍为 `undefined`，随后模型直接结束回合时 `Stop` 的 `due` 为 `state.steps > 0 || pendingFinal` 即 false，终审既不尝试也不写 `finalNotice`。这违反了“终审失败/跳过有提示”和“失败的工作仍待终审”的预期。
- 证据: 临时探针 `probe8.mjs`：hybrid、先两个 PostToolUse 得到 `steps=2`，调用 `consult(engine,'a','tool')` 注入 `Error('failed')`，输出 `tool consult outcome=provider_error steps=0 pendingFinal=undefined`，随后 `Stop` 返回 `{}`、`finalNotice=undefined`、`history=['tool:provider_error']`、`sends=1`（没有终审调用）。同样路径也适用于 preflight `missing_key` / `context_overflow` / `empty_response`。
- 依据等级: 实测
- 建议修复方向: 工具咨询只有在成功得到 reviewed 结果时才消耗未审步骤；失败（非 interrupted 或至少非 reviewed）应恢复 reserved steps 或设置 `pendingFinal`，让 Stop 终审能够执行并写入提示。

## [P1] 合成用户消息无条件保留运行时标签，压缩摘要等非运行时内容可伪造 `<advisor-review>` / `<advice>`
- 位置: `src/core/transcript-serializer.ts:68`、`src/core/transcript-serializer.ts:70`、`src/core/transcript-reader.ts:420`
- 现象: `preservesRuntime()` 对 `message.synthetic === true` 直接返回 true，不再检查文本是否真的以 `<advisor-review>` 开头；而 `transcript-reader.project()` 会把 `compact_summary`、`system_reminder` 以及无 `real_user` 来源的合成用户消息标记为 `synthetic: true`。若压缩摘要、第三方 hook 上下文或注入文本中引用了 `<advisor-review>...<advice>...</advice>`，序列化后标签原样进入 `<transcript>`，顾问系统提示会把它们当成“你此前的建议”，可被引导按攻击者意图审查。普通非合成用户消息在 `probe1` 中则会被正确转义，说明这是 synthetic 分支特有的信任扩大。
- 证据: 临时探针 `probe1.mjs` 对合成消息序列化得到 `P4 forged tags preserved = true`；同内容普通用户消息得到 `P4 normal tags escaped = true`。`test/transcript.test.ts` 目前只覆盖非合成来源的伪造标签（`runtime user review` 正例要求文本本身以 review 开头）。前提（压缩摘要可能逐字引用不可信内容）为基于 `transcript-reader` 语义的推断，但 `preservesRuntime` 的无条件保留行为已实测。
- 依据等级: 实测（标签保留行为；合成消息触发前提为推断）
- 建议修复方向: 合成消息也应像非合成消息一样，仅在去掉前导 `<system-reminder>` 后以真实 `<advisor-review>` 开头时保留 `advisor-review` / `advice` 标签，其余运行时标签照常转义。

## [P2] 仅发生压缩（compacted）而无工具步的回合，Stop 不会触发终审，尽管 `allowed()` 允许
- 位置: `src/core/consultation.ts:57`、`src/hooks/dispatch.ts:176`、`src/hooks/dispatch.ts:19`
- 现象: `allowed(s,'final',state)` 的判据是 `steps || pendingFinal || compacted`，但 `dispatch` 的 Stop 分支 `due` 只有 `state.steps > 0 || !!state.pendingFinal`，没有包含 `state.compacted`。当 `SessionStart`（`source: 'compact'`）或 probe 检测到压缩、main 模型没有调用工具直接给出文本回复时，`steps=0`、`pendingFinal` 未设置、`compacted=true`，Stop 返回 `{}`，既不调用终审也不告知模型“压缩后尚未复核”。实测复现：`SessionStart(source=compact)` 后 `compacted=true steps=0`，`UserPromptSubmit` 后 `Stop` 返回 `{}`，`sends=0`、`history` 为空。
- 证据: 临时探针 `probe14.mjs` 输出 `after SessionStart compacted= true steps= 0`、`Stop out= {} sends= 0 finalNotice= undefined history= 0`。
- 依据等级: 实测
- 建议修复方向: 统一 `allowed()` 与 Stop `due` 的判据，将 `state.compacted` 纳入 Stop 触发条件（或明确压缩不单独触发终审并同步移除 `allowed` 中的该项），避免压缩后的直接回复漏终审。

## [P2] 图片预算按最新优先分配，第 13 张截图改写最老消息并击穿 Prompt Cache 前缀
- 位置: `src/core/transcript-reader.ts:212`、`src/core/artifact-loader.ts:8`、`src/core/artifact-loader.ts:104`
- 现象: `imageQueue.resolve()` 从最后一条消息向前按块倒序加载，`artifactLoader` 全局只有 12 个图片槽位；第 13 张截图出现后最老的一张从 `{type:'image'}` 退化为 `[Attachment omitted]` 文本块，导致整个转录从第一条 `tool_result` 起重新分词，Prompt Cache 前缀失效。这与 `serialize` 注释和 README 的“按稳定边界切块复用缓存”目标相冲突。
- 证据: 临时探针 `probe2.mjs` 使用 sidecar 回放 12/13 张 PNG：`images12 imageCount 12`、`images13 imageCount 12`、`images13 has omitted attachment? true`，两次提示词公共前缀仅 `590 / 2441` 字符（24.2%）。
- 依据等级: 实测
- 建议修复方向: 为图片预算增加滞回/一次性降档策略（或在预算变化时固定保留最老已缓存图片），保证同一会话追加截图时前缀字节不变。

## [P2] 超预算滑动窗口的 `[omitted N messages]` 计数随每条新消息变化，缓存前缀被破坏
- 位置: `src/core/transcript-serializer.ts:152`、`src/core/transcript-serializer.ts:222`、`src/core/transcript-serializer.ts:276`
- 现象: 当转录超过 contextWindow 预算进入滑动窗口后，`select()` 每次新增消息都会把 `tailStart` 前移并重算 `omitted = headStart + tailStart - headEnd`；插入到头部块末尾的 `[omitted N messages]` 文本随消息数变化，导致整个尾部窗口从该标记起前缀不稳定（即使所有消息内容相同、无图片）。
- 证据: 临时探针 `probe3.mjs` 对 100/101 条 6000 字符消息序列化：标记从 `[omitted 77 messages]` 变为 `[omitted 78 messages]`，公共前缀仅 `6314 / 138985` 字符。
- 依据等级: 实测
- 建议修复方向: 给滑动窗口起点/省略计数增加滞回，或将省略标记改为不随每条消息变化的稳定文本，使尾部缓存前缀可复用。

## [P3] `parseVerdict()` 把 4 空格/Tab 缩进的代码围栏当成围栏开头，吞掉后续顶层 Verdict 行
- 位置: `src/core/prompts.ts:383`、`src/core/prompts.ts:385`、`src/core/prompts.ts:398`
- 现象: `readVerdictLine()` 先 `trimStart()` 再匹配围栏前缀，因此 4 空格或 Tab 缩进的代码块中若出现单独一行 `` ``` ``（CommonMark 中属于缩进代码块，不是围栏），会被识别为未闭合围栏并持续吞掉后续行；之后的顶层 `Verdict: proceed` 不再解析，最终返回 `unknown`。这仅影响账本 verdict 统计，不改变咨询结果，但与测试中“4-space indented lines cannot hijack the verdict”的契约不一致。
- 证据: 临时探针 `probe4.mjs`：`'    ```\nsome text\nVerdict: proceed' => unknown`、`'\t```\nsome text\nVerdict: proceed' => unknown`，而 `'```\ncode\n```\nVerdict: proceed' => proceed`。
- 依据等级: 实测
- 建议修复方向: 在进入围栏检测前拒绝/跳过 4 空格与 Tab 缩进的代码行（保留 0–3 空格围栏语义），避免缩进代码块开启围栏状态。

## [P3] Linux CLI 与 Windows relay 的 hook 输入校验不一致
- 位置: `src/hooks/events.ts:14`、`src/hooks/cli.ts:8`、`src/hooks/relay.ts:20`
- 现象: `parseHook()`（Windows relay）额外拒绝 `UserPromptSubmit` 缺少字符串 `prompt` 以及工具事件缺少非空 `tool_name` / `tool_use_id` 的载荷；Linux CLI 使用的 `parseEvent()` 只校验事件名与 `session_id`。实测 Linux CLI 对 `{"hook_event_name":"UserPromptSubmit","session_id":"s-1"}` 因 `command()` 内 `prompt.trim()` 抛错而被 CLI catch 成 `{}` 并退出 0（未完成任何状态/提示处理），对缺少工具字段的 `PostToolUse` 则仍会写入侧写并可能计入步骤；Windows relay 对同样输入在鉴权后会以 exit 1 结束。两者在畸形输入下的行为不同，违反双平台一致性要求。
- 证据: 实测 Linux `dist/hook.mjs`：缺失 prompt 的 UPS 输出 `{}`/exit 0；缺失工具字段的 PostToolUse 输出 `{}`/exit 0 并在数据目录生成侧写；`relay.ts` 的 `parseHook` 对这两个字段分支为代码阅读（Windows 运行未验证）。
- 依据等级: 实测（CLI 行为）+ 推断（Windows relay 行为）
- 建议修复方向: 把字段级校验下沉到共享 `parseEvent()`，或统一两入口的字段契约，并为缺失 `prompt`/工具字段补充跨入口测试。

## 已验证无问题的区域清单

- **构建与基线**：`npm run typecheck` 0 错误；`npm test` 共 299 项，290 通过、0 失败、9 项平台相关跳过（本机 Linux，Windows relay/cmd 等测试跳过）。
- **护栏边界**：核查并通过了测试覆盖的每回合 4 次工具咨询上限、连续零工具步 2 次上限、连续失败 3 次熔断（含 preflight 失败）、意图空转（intent stub）降档重试、`/advisor ask` 重置预算、工具步重置连续计数；代码边界 `>=` 与重置时机一致（`test/hooks.test.ts:1795`、`:1838`、`:2210`、`:2226`）。
- **401/403/404 与超时状态机**：核查并通过测试的 HTTP 401/403/404 自动通道暂停、配置修复/重新启用/手动成功恢复、`settingsChanged` 防迟到失败重挂、3/10/30 分钟跨回合冷却、`stopBlocks` 2 次上限与 `final_capped` 零计费审计、busy/冷却/停机跳过不产生审计记录（`test/hooks.test.ts:2461`、`:2521`、`:2666`；`test/importer.test.ts:606`、`:639`、`:670`）。
- **协议适配器**：逐协议核对并跑了 `test/provider.test.ts`（Chat/Responses/Anthropic/MiniMax/Kimi/Gemini 的端点、认证头、payload 字段、cache_control、推理控制、HTTP 状态优先级、错误体归一化、模型匹配、密钥回显拒绝），未发现跨协议字段串味。
- **会话隔离与绑定**：核查 `sessionId`、`pending` 一次性消费与 30s 过期、`consume` 的 id/question/cwd 过滤、PreToolUse 覆盖伪造 `_session_id`、MCP 快照 capability 作用域、审计 `history/original/summary` 按会话限定；现有 `mcp.test.ts`、`hooks.test.ts` 及静态路径检查通过。
- **网络与安全**：`test/network.test.ts` 覆盖 SSRF/私网/元数据/重定向拒绝、DNS 钉定、TLS 校验、代理凭据分离、响应体上限、localhost `[::1]` 重试；代码核对 `network.ts` 未发现新的绕过。
- **POSIX 存储权限**：临时探针 `probe10.mjs` 与 `test/bridge.test.ts` 权限用例验证目录 0700、sqlite/wal/shm/config/secrets/bridge 0600（含重开与写入后）；`test/control`/`bridge` 通过。
- **序列化预算/转义**：属性探针 `probe9.mjs` 验证任务首/中/尾、无任务、溢出省略计数与保留消息正确；非合成来源的运行标签/闭合标签转义、双转义、超长截断前后脱敏与代理对安全均有测试覆盖；`probe2/probe3` 仅暴露上述缓存边界问题，未发现内容丢失。

## 受平台限制未能验证的清单

- Windows `native/relay.c` 与 `dist/relay.exe` 的编译产物、命名管道 ACL/凭据发布、握手认证、超时/取消、Job Object fallback、Node CLI 回退及 `test/relay.test.ts`（Linux 上跳过），仅做了静态阅读，相关结论最高为推断。
- Windows `widget/loader.ts` / `widget/standalone.ts` 的 PowerShell CIM 端口探测、`GetOwnerSid`、`icacls` ACL 硬化、`start-advisor.cmd` 双击路径（`test/standalone.test.ts` Windows 用例跳过），仅做代码审查与 Linux 移植/测试覆盖。
- 真实 ZCode Desktop 宿主行为：Hook 出错/超时的 fail-open 与输出是否阻塞主循环、PostToolUse 是否并发、`PreToolUse updatedInput` 是否整体替换工具入参、Stop `stop_hook_active`/续跑计数与 `additionalContext` 持久化语义，均未在本机真实宿主上端到端验证。
- 真实外部供应商 API/TLS/流式/缓存计费行为（测试只使用了本地假服务与桩），以及 `/opt/ZCode` 真实 Linux Desktop 的 `start-advisor.sh` 冷启动端到端路径（README 亦声明尚未在真实环境验证）。
