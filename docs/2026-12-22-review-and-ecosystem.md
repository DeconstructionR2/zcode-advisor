# 2026-12-22 代码复核与 GitHub 同类 Advisor 生态调研报告

> **审查对象**：`DeconstructionR2/zcode-advisor`，本地 `main` @ `da10583`（版本 `0.2.9`）。
> **审查性质**：只读审查、最小探针验证与外部生态对比。本次审查未修改任何源码，未执行任何外部仓库脚本，未在真实 ZCode Desktop 会话里做端到端复现（真机验收项已列入 [roadmap.md](./roadmap.md#33-真实-zcode-desktop-与真实供应商端到端验收)）。
> **产出结构**：本文件保存本次会话的结论、证据与外部仓库对比；所有可执行的后续改进事项、开放产品决策和已否决清单统一收敛到 [roadmap.md](./roadmap.md)，后续排期请以那份文件为准。
> **2026-12-23 复核勘误**：已对照当前源码与测试修正文中少量行号、计数与表述偏差（含 `release.yml` 行号、`cases` 17 组、HTTP 504 归类、`package.test.ts` 版本校验范围及 `README` 引用位置）。

## 0. 证据分级与复核纪律

- **【实测】**：主会话直接阅读当前仓库源码，或在临时数据目录中运行 Node `22.24.0` / `26.3.0` 最小探针、测试和 `gh` 只读查询。临时目录在探针 `finally` 中删除。
- **【子代理直读】**：由只读调研子代理（`researcher`）读取外部仓库源码、README 或 GitHub API 元数据得出，主会话核对了仓库元数据与本地映射关系，但未逐行重读每个外部仓库文件。外部结论均附精确 commit SHA 或 permalink；子代理明确标注为「推断」或「未核实」的项目，本文原样保留该标签。
- **【静态推断】**：仅根据代码路径或时序推导，未经实机或探针复现。

**复核中纠正并撤回的本会话误判（记录备查）**：
主会话一度口头提出「当请求超时设为 600000ms 时，Windows relay 的取消定时器会早于 `consult` 的超时信号触发，把 `timed_out` 抢成 `cancelled`」。经 advisor 复核与重新核对 `src/core/types.ts:41-44` 确认：`MAX_HOOK_TIMEOUT_MS = 600000 - 3000 = 597000`（597 秒），而 `MAX_RELAY_TIMEOUT_MS = 600000 - 1000 = 599000`（599 秒）。因此 `consult` 的超时信号比 relay 取消定时器早 2 秒触发，定时器余量设计是正确的，**该竞态不存在**。`test/relay.test.ts:230` 锁定 relay 使用 `MAX_RELAY_TIMEOUT_MS` 也无需改动。同理，另一处怀疑「`provider-client.ts:113` 写死 `max_tokens: 8192` 会压过 thinking budget」也被源码证伪：`...options` 在展开顺序上覆盖默认 `max_tokens`（`:113`），`reasoning.ts:88-102` 已按档位给出正确 `max_tokens`。

---

## 1. 仓库同步、CI、Release 与测试基线

以下均为【实测】（2026-12-22）：

| 项目 | 结果 |
|---|---|
| 远端同步 | 执行 `git fetch --all --prune` 后，`main` @ `da10583e624437c141e174d75617b43c3337f02a` 与 `origin/main` 为 ahead 0 / behind 0，无需拉取。 |
| 工作区初始状态 | 仅有未跟踪目录 `.serena/`（本地工具元数据）。本次未改动 `.serena/`；如需保持 `git status` 干净，可由后续改动将其加入 `.gitignore`。 |
| 远端 CI | `gh run list` 确认 `da10583` 对应的 CI run `50444138058`（workflow `CI`）结论为 `success`。 |
| v0.2.9 Release 资产 | `gh release view v0.2.9` 确认 `zcode-advisor-v0.2.9-win-x64.zip`、`zcode-advisor-v0.2.9-linux-x64.zip` 和 `SHA256SUMS.txt` 三个文件均已上传（publishedAt `2026-12-17T05:27:51Z`）。此前会话记忆中「Release 工作流结果待验收」的悬念已闭环。 |
| 类型检查 | `npm run typecheck`（`tsc --noEmit`）通过，0 错误。 |
| 全量测试（Node 26） | 系统默认 Node `v26.3.0` 跑 `npm test`：**329 tests / 320 pass / 0 fail / 9 skipped**，退出码 0，耗时约 33.3 秒。 |
| 全量测试（Node 22） | `~/.local/share/nvm/versions/node/v22.24.0/bin/node` 跑 `npm test`：**329 tests / 320 pass / 0 fail / 9 skipped**，退出码 0，耗时约 33.3 秒。 |
| 跳过项与平台记录 | Linux 下跳过的 9 项为 Windows 专属用例。历史台账 `2026-12-17-fix-review-record.md:90`（已迁入 git 历史）记录 Windows x64 在 Node `22.24.0` 下对应源码全部通过；本次 Linux 会话未在 Windows 实机重跑。 |
| 外部 fork 核查 | 【子代理直读】GitHub API compare 显示本仓库唯一 fork `JAkun-4096/zcode-advisor`（HEAD `0a1490e`）相对上游 `ahead_by: 0, behind_by: 34`，无独立改动，排除独立借鉴价值。 |

---

## 2. 本次会话新确认的本地代码发现

以下问题不在旧路线图的「已实现」列表里，均经过源码核对，其中 N1、N2、N3、N4 有最小探针实测支撑。

### N1. 自动巡检遇到 HTTP 429 没有任何冷却，也不做单次退避【实测】

- **位置**：`src/core/consultation.ts:489-492` 仅在 `audit.outcome === 'timed_out'` 时写入 `reviewCooldown`；`retryPlan()`（`:97-125`）只处理 `empty_response` 和 `retryableMaxTokens`。
- **实测探针**：配置 `proactive` 模式且 `reviewEverySteps=1`，桩 `send` 每次抛 `new Error('rate_limited')`。连续发送 3 个不同 `tool_use_id` 的 `PostToolUse` 事件后，桩 `send` 实际被调用了 **3 次**，`store.state('s1').reviewCooldown` 为 `undefined`。
- **影响**：当外部供应商开始限流时，只要主模型继续执行工具，自动巡检就会每隔 N 步继续发起请求，无法像超时那样自动冷静下来。冷却期内 `pendingFinal` 虽然能保住终审义务，但下一次终审同样可能继续撞上 429。
- **去向**：已落地并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)（B1-1：单次退避与自动限流冷却）。证据范围限定：探针只直接跑了 `rate_limited`；HTTP `408`/`504` 已由 `provider-client.ts:179-185` 归为 `'timeout'` → `'timed_out'` 并触发 `reviewCooldown`，而 `500`/`502`/`503` 等非超时 5xx 与其他 `provider_error` 共享不冷却分支（代码推断），对应策略已于 D5 拍板暂不加硬冷却。

### N2. `reviewHalt` 停机恢复的提示文案与可用恢复入口不匹配【实测】

- **位置**：`src/core/consultation.ts:189-192,462-500`、`src/hooks/command.ts:28-34`、`src/core/config.ts:101-115`、`src/ui/ledger.ts:36-49`、`README.md`「工作模式与命令」（修订前见旧版第 19 行）。
- **实测探针结果**（临时库，用有效 `Provider` 配置和 `'sk-testkey123456789'` 测试凭据）：

| 操作或查询 | 实测结果 |
|---|---|
| 手动设置 `state.reviewHalt = 401` 后查询 `eligibilityOf` | 返回 `'ready'` |
| 已是 `proactive` 时执行 `/advisor on` | `state.reviewHalt` 仍为 `401`（`clearHalt` 条件不满足） |
| 执行 `command('/advisor ask')`（纯 `proactive`） | 返回 `{ feedback: 'Advisor: enable tool or hybrid mode first.' }` |
| 直接调用 `consult(engine, id, 'tool')`（纯 `proactive`） | 返回 `outcome: 'proactive'`，不发起请求 |
| 执行 `/advisor off` 后再执行 `/advisor on` | `reviewHalt` 变为 `undefined`（清除成功） |
| `/advisor off` 后再执行 `/advisor mode proactive` | `reviewHalt` 同样变为 `undefined` |
| `hybrid` 模式下已是 `hybrid` 时执行 `/advisor on` | `reviewHalt` 仍为 `401`（同上，非 `off→on`） |

- **代码补查结论**：连接测试（`kind === 'test'`）成功也不会清除 `reviewHalt`，因为 `consultation.ts:462` 的 `if (kind !== 'test')` 包裹了 `:485-488` 的 `if (reviewed) { ... delete state.reviewHalt }`。同时 `act('test')`（`src/mcp/actions.ts:82-89`）自身没有任何清除停机状态的代码。
- **准确口径校准**（采纳 advisor 复核意见）：恢复机制本身并非完全坏掉——`off→on` 切换、修改供应商/模型/effort 配置、保存供应商时凭据/协议/地址或模型非 `name` 参数发生实际变更（仅改显示名、无变化重复保存或新建供应商不会触发，且仅当会话选中受影响的供应商/模型时才经 `resetProviderFailures` 清除），以及在 `tool` / `hybrid` 下成功手动咨询都能恢复。问题集中在两点：纯 `proactive` 下说明文案承诺的「手动咨询恢复」走不通；以及用户最自然的直觉动作（点「测试连通性」确认密钥修好了）当前不会清除暂停。
- **去向**：已落地并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)（B1-2：连接测试成功、面板恢复按钮与 `/advisor on` 均可清停机，且 D2 已拍板纯 `proactive` 不放开手动恢复咨询）。

### N3. 会话绑定的匿名兜底存在跨会话误消费边界，且绑定失败统一误报为模型不可用【实测 + 条件边界】

- **位置**：`src/hooks/binding.ts:20-35`、`src/mcp/server.ts:69-70,101-111`、`src/core/prompts.ts:162-163`。
- **实测探针**：调用 `bind(store, ...)` 为会话 `'A'` 写入 `cwd='/work', question='q'` 的 `pending` 行后，以 `consume(store, { question: 'q' }, '/work')`（即不传 `_session_id`）调用，返回了字符串 `'A'` 并删除了会话 A 的 `pending` 记录。
- **触发前提（避免夸大风险）**：这条匿名分支只在 `server.ts` 既没有拿到宿主 `_meta` 的 session id、又未被 `PreToolUse` 通过 `updatedInput` 注入 `_session_id` 时进入。在 `server.ts:101` 中，如果 `host` 存在且 `input._session_id` 与之不同会直接拒绝；`host` 存在时会把它写进传给 `consume` 的 `_session_id`，使 SQL 只匹配该会话自己的 `pending`。因此这是**兼容路径上的低危边界缺陷**，不是默认现代宿主下直接可利用的跨会话读取漏洞。
- **更常见的实际影响**：本机 `~/.zcode/ENVIRONMENT.md:81` 记录子智能体不运行 `PreToolUse` hook（该条据 12-14 核对 `zcode.cjs` 与运行日志记录，本次未重新反编译当前宿主复核，标为【转述·环境记录】）。子智能体若继承并调用 `advisor` 工具，会因 `pending` 表中没有它的记录而 `consume` 失败；随后 `server.ts:103` 返回 `unavailable().text`（「advisor model ... is currently unavailable」）。这把「Hook 绑定未建立」误诊成「供应商模型挂了」，让用户去面板折腾模型配置。
- **去向**：报错拆分与匿名兜底收紧已落地并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)（B1-4）；子智能体受限双通道已于 D1 拍板并完成实现（见 [roadmap.md §4](./roadmap.md#4-产品决策裁决记录2026-12-23-所有者已全部拍板)）。

### N4. 审计账本与侧写文件均无磁盘回收上限，`off` 模式也持续增长【实测】

- **位置**：`src/core/state-ledger.ts:147-153,293-297`（只有 INSERT，无 DELETE/清理）、`src/hooks/dispatch.ts:663,683`（非自动审查模式包括 `off` 仍返回 `shouldRecord: true` 并调用 `record`）、`src/core/transcript-reader.ts:17,827`（`MAX_SIDECAR` 仅限制单次读取文件末尾 16 MiB）。
- **影响**：`off` 是插件默认工作模式，用户即使完全没开启顾问功能，只要插件处于安装启用状态，侧写 `*.jsonl` 也会随每个 Hook 事件增长且永不过期；启用顾问后，`audit` 与 `audit_original` 也在 SQLite 中永久累积（审查时的历史现状；随后已通过 B2-1 落地 30 天闲置回收、活跃会话 500 条审计上限与 24 小时节流清理，并同步更新 `README.md`）。
- **去向**：已落地并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)（B2-1）。

### N5. 账本与状态查询的小口径偏差【实测】

1. **默认关闭状态查询报 `missing_model`**：`src/core/consultation.ts:158-163` 的 `eligibilityOf` 先检查模型和密钥、最后才判断 `selection.mode === 'off'`。探针在全新默认配置下调用 `command(..., '/advisor status')` 实测返回 `Advisor: {"mode":"off",...,"status":"missing_model","steps":0}`。前端 `selectionInfo` 对 `mode === 'off'` 做了覆盖，所以主要影响 `/advisor status` 文本状态。
2. **连接测试计入咨询调用次数**：探针只写入一条 `kind: 'test'` 的审计记录（`outcome: 'connected', duration: 500`），调用 `store.summary('s1').totals` 得到 `{"calls":1,"duration":500,"input":10,"output":5,...}`。`src/ui/ledger.ts:161-170` 的前端本地累加同样只跳过 `final_capped`。把连接测试算作一次「调用」有一定主观性，列为小口径优化（修改时必须保持 `entries` 与分页游标逻辑一致）。
- **去向**：已落地并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)（B1-5）。

### N6. 极小窗口 `keptTail === 1` 时滑窗滞回失效（12-17 停止快照第 7 项经复核实测仍未修）【实测】

- **位置**：`src/core/transcript-serializer.ts:268-276`（`quantum` 计算）与 `:310,321-324`（`marker(omitted)` 插入位置）。
- **发现过程与判据校准**：在按 advisor 要求复核 12-17 停止快照第 7 项（`keptTail=1` 滞回边界）时，我先试了两个不成立的判据——「包含新追加尾部消息在内的整个前缀完全相等」和「`blocks.slice(0,-1)` 字符串相等」，它们会连同新消息内容本身的变化一起报错，属于探针判据错误。随后读取 `test/transcript.test.ts:939-1042` 的真实测试口径（`keptTail` 较小但大于 1 的现有用例检查标记不变对的公共前缀比例 `> 0.9`），专门统计 `keptTail === 1` 的相邻样本对。
- **实测结果**：对 `contextWindow` 1200–6000（步长 25）扫描 `count` 10–25 的序列化结果（`kind: 'tool'`、`system: ['A']`、`askUser: false`），共得到 2080 个非溢出状态，其中 `keptTail === 1`（保留头部 1 条任务消息外，尾部只剩 1 条消息空间）的状态有 **528** 个；相邻两步同时处于 `keptTail === 1` 且 `[omitted N]` 标记字符串相同的样本对为 **0 对**。最小复现：每条消息正文为 `String(i).padStart(4,'0') + 'x'.repeat(1196)`（第 0 条为 `user` 任务），`kind: 'tool'`、`system: ['A']`、`askUser: false`、`contextWindow: 2775`（注：同参数若用 `kind: 'proactive'` 会因评审尾注预留更长而在该窗口直接 `overflow`），`count` 从 10 增到 11 时两次 `overflow` 均为 `false`，但标记从 `[omitted 8 messages]` 变为 `[omitted 9 messages]`，且 `result.blocks[0].text` 改变（`block0Changed: true`）。
- **根因与缓存断点实测**：`keptTail === 1` 时 `:269` 的 `Math.max(keptTail > 1 ? 2 : 1, ...)` 把量子数下限取为 1，滞回失效（而简单把量子改为 ≥2 会把唯一 1 条尾部消息挤出窗口）。但只改标记文本还不足以恢复缓存：进一步按真实方式把上一步返回的 `boundary` 传进下一步 `boundaries` 后，上述完整参数下的 2775 窗口在 `count` 为 10、11、12 时均只产生 **2 个块**——`blocks[0]`（`cache: true`）把 `MSG_0`（任务）、变化的 `[omitted N]` 标记和最新尾部消息（`MSG_9` → `MSG_10` → `MSG_11`）合在同一个块里，长度分别为 **2752 / 2752 / 2753**（`8→9` 位数不变、`9→10` 增加 1 字节）；`blocks[1]` 是无 `cache` 的 trailer。因此问题有叠加的两层：精确计数每轮改变标记字节，且 `serialize()` 在标记后没有调用 `endBlock()` 把稳定头部与变化的尾部消息拆成两个缓存块。二者叠加使 Anthropic 挂在这个唯一缓存块末尾的 `cache_control` 断点每轮都落在已变化的字节之后。此情形不只出现在小窗口模型：单条大消息把剩余预算压到只够 1 条尾部消息、且中间无可用 `boundaries` 切块点时也会触发。12-19 台账的补录与测试（`test/transcript.test.ts:996` 的 4096 窗口仍保留约 3 条尾部）未覆盖此分支。
- **去向**：已落地并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)（B3-0 + B3-1：正文使用静态省略标记并显式切块，精确覆盖率移入非缓存 `trailer`）。

### 核查后确认无问题或已关闭的怀疑项（防后续重复误报）

- `max_tokens` 覆盖顺序正确（见第 0 节撤回记录）。
- `retryLocked` 退避后正确响应中止（循环顶 `signal?.throwIfAborted()` + 带 `signal` 的 `delay`），面板连接测试世代保护（`version`/`edits`）完整且测试通过。
- 旧路线图列出的 `P0-1`、`P0-2`、`P0-4` 主通道、`P1-6` 的 Linux CI 与 Linux Release、`M1`/`M2`/`L8` 均已在当前代码中落地并有测试通过（详见 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)）。`L5` 滑窗滞回在 `keptTail > 1` 时已落地，`keptTail === 1` 例外见上文 N6。`sanitizePlain` 200 层截断的边界测试已存在于 `test/hooks.test.ts:3338-3354`。
- `PreToolUse` 的 `permissionDecision: 'allow'` 严格限定在 `matcher: "^mcp__plugin_zcode-advisor_advisor__advisor$"` 内（`hooks/hooks.json:15`、`src/hooks/dispatch.ts:585`），`test/package.test.ts:40` 有精确断言。这一安全边界在对比外部插件时显得尤为重要，必须长期保持。

### 12-17 停止快照 10 项遗留的逐条核销表（2026-12-22 复核）

12-17 修复台账（现可从 `git show da10583:docs/2026-12-17-fix-review-record.md` 第 45–56 行读取）列出过 10 条「停止时遗留项」，后来的 12-19 补录是总述修复，并未逐条写核销对应关系。本次在删除旧文档前逐条对照当前源码和测试（以下引用的测试均包含在本次 Node 22/26 全量 320 通过、0 失败的运行中【实测】）：

| 原序号 | 12-17 停止快照条目 | 当前复核结论与测试证据 |
|---|---|---|
| 1 | `canonicalImage` 对 MIME 覆盖结果与声明 MIME 不一致的边界 | **已覆盖并通过**：`test/hooks.test.ts:3219-3289` 显式断言 `declared-mismatch`、`url-header-mismatch`、`no-mime`、`valid-declared`、`stdout-ignores-mime`、`src-noncarrier` 等 17 组用例的实时读取图片数、重放图片数预期一致，且全部 17 组侧写均不含 `data:...;base64,` 前缀（`:3269`）；其中 5 组不匹配/非载体载荷（`no-mime`、`declared-mismatch`、`url-header-mismatch`、`src-noncarrier`、`nonimage-data`，`:3278-3285`）另断言侧写不含裸 base64 并含 `[media omitted]`（合法图片载荷按设计保留非 URL 形式的 `data` 字段供重放）。 |
| 2 | `wrappedPayloadEnd` 在极长纯 base64 下一行、短折行尾部可能过吞或漏吞 | **已覆盖并通过**：`test/reader.test.ts:1813-1824` 断言紧随折行 data URL 的非 4 倍数长度大写词 `AUTHORIZATIONREQUIRED`/`AUTHENTICATIONREQUIRED` 以及短 `DONE` 不被吞掉；`:1826-1831` 验证 76+76 字符折行 JSON `base64` 完整脱敏；实现位于 `src/core/redact.ts:553` 起。 |
| 3 | `sanitizeText` 把未使用的 data URL 叶子转成嵌套图片对象时仍可能保留 base64 | **已覆盖并通过**：`test/hooks.test.ts:3269` 对全部 17 组载荷断言侧写原文不出现任何 `data:...;base64,`，包括 `:3226` 非图片对象 `data`、`:3253` URL 优先级遮蔽、`:3415-3416` 的 `type:'text'` 兄弟 `content` 加 `text:dataUrl` 场景；Node 22 全量通过证明 3000 层 JSON 字符串用例（`:3388-3391`）不再 `RangeError`。 |
| 4 | `sanitizePlain` 在约 8000 层深递归输入下仍可能 `RangeError` | **已闭环**：`test/hooks.test.ts:3292-3298` 实测 8000 层嵌套 `tool_input` 落盘成功且行不丢；`:3338-3354` 另有 `wrap(201)` 保留 / `wrap(202)` 截断为 `[depth omitted]` 的边界断言（`plainDepthLimit = 200`）。 |
| 5 | `jsonBinary` 对双重编码长二进制识别缺口、对象形式 `blob` 保留 | **已覆盖并通过**：`test/reader.test.ts:1833-1837` 三重编码 4096 字符且末尾带反斜杠的载荷脱敏后 JSON 解析干净；`test/reader.test.ts:1563` 覆盖转义 JSON 二进制；`test/hooks.test.ts:3235-3244`（`nested-escaped-binary`）与 `:3424-3426`（`tool_input` 的 `base64` 加 `blob` 各 5000 字符）断言侧写不含这些二进制串。 |
| 6 | reader 媒体识别主要依赖已知键名路径 | **既有启发式已加固并有回退脱敏测试**：`test/reader.test.ts:1839-1858` 验证隐藏 JSON/对象里的 `mime`（非 `mimeType`）键脱敏；`:1693-1763` 验证未消费键下的图片载荷在文本回退路径中被脱敏且不泄漏凭据（`:1765-1794` 另为图片失败槽位回填用例），侧写侧另有 `:3428-3432` 深度超 16 层的嵌套 data URL 兜底。未知自定义键名布局在语义上仍无法保证被当成可显示图片提取；在上述已覆盖的回退与键名测试范围内未再出现明文泄漏，但未覆盖的非标准载荷形状仍属于残余启发式风险，不再作为已复现的未修 bug 排期，相关边界归入真机观察。 |
| 7 | 极小窗口 `keptTail=1` 滞回边界与引号内逗号 data URL | **拆分结论**：引号内逗号与转义逗号 **已修复并通过测试**（`test/reader.test.ts:1798-1811` 断言 `name=","` 和 `name="a\,b"` 脱敏，且数组字符串边界不被逗号参数桥接）；**`keptTail=1` 滞回**审查时确认未修（见上方 N6 实测复现），随后已在 B3-0 中完成修复并归入 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)。 |
| 8 | slot 的 `!== undefined` 判断与 reader 的 `??` 对 `null` 语义差异 | **已统一并通过测试**：`src/hooks/dispatch.ts:387` 的 `present` 同时排除 `null` 与 `undefined`（`candidate !== null && candidate !== undefined`）；`test/hooks.test.ts:3250-3252` 的 `nullish-content-slot`、`nullish-output-slot`、`nullish-pages-slot` 三组用例断言实时与重放图片均等于预期值 1。 |
| 9 | `mediaHit` 优先级相关边界未确认 | **实时与重放一致性的关键优先级均有测试锁定**：`test/hooks.test.ts:3224`（`stdout` 覆盖冲突 MIME 且预期 1 张图）、`:3253` 与 `:3254`（外部 `url` 与 `uri` 对 `content` 的不同遮蔽结果，分别 0 与 1）、`:3408-3410`（无效 `stdout` 不在重放时复活兄弟 `data` 幽灵图）、`:3412-3413`（有效 `stdout` 与 `local_ref` 的优先级）。测试同时断言实时读取与侧写重放数量等于同一预期，因此「实时与侧写分歧」这类回归已被拦截；对全新未知宿主字段形状的覆盖归入第 3.3 节真机验收范畴。 |
| 10 | 另有 14 份评审报告未展开 | **作为非阻塞历史档案项保留**：代码本身已被后续 12-19 独立复核、`da10583` 和本轮审查取代验证；14 份报告未逐份展开的事实如实保留在 [roadmap.md §3.2](./roadmap.md#32-历史工作流快照中未展开的评审报告非代码阻塞项)（未勾、非阻塞、禁执行快照）。 |

### 源码核实确认尚未落地的旧提案清单

以下项目在当前源码中确实未实现，连同实现规格一并保留到了 `roadmap.md`（本次只核实状态，不冒充新发明）：

| 旧提案编号 | 当前源码未落地证据（【实测】） | 新去向 |
|---|---|---|
| P0-3 卡关签名诊断 | `PostToolUseFailure` 仅并入普通 `PostToolUse` 流程记侧写与巡检计步（`midTurn` 满足时仍走普通巡检提示）；`State` 无失败签名字段，不针对连续同一报错产生专门卡关提示 | B2-2 |
| P0-5 失败分类计数与滑窗告警 | `State` 无滑窗或告警节流字段，`summary()` 无失败分类聚合 | B2-3 |
| P1-1 省略时钉住全部真实用户消息 | `select()` 只保留首任务 `headEnd` 与连续尾部，其余跳过 | B3-1 |
| P1-2 转录完整性自述行 | `closing()` 无 `total/kept/omitted` 统计 | B3-1 |
| P1-3 占位符 API Key 守卫 | `importer.ts:114-128` 与 `config.ts:183-189` 未做占位模式过滤 | B1-3 |
| P1-4 状态/审计/侧写回收 | 无 `user_version`、`updated_at` 与 `prune` | B2-1 |
| P1-5 429/5xx 单次退避 | `retryPlan` 无 429/5xx 分支 | B1-1 |
| P2-1 severity 四级帧 | `prompts.ts:87` 仍要求 `NO_CONCERNS`；`Audit` 无 `severity`；有建议即 `block` | B3-2 / D4 |
| P2-2 语义去重与撤回规则 | `tool` 有 `Earlier advice` 跟进；`reviewSystemPrompt` 尚未写「明确撤回旧建议」 | B1-5（最小版） |
| P2-3 多次能力探针 | 面板只有单次 `test` 连通测试（`actions.ts:82-89`）；`State.probe` 是宿主上下文压缩检测探针而非模型能力探针 | 暂列低优先级线索，见下文说明 |
| P2-4 单轮 `Context request` 补料 | `prompts.ts` 无补料输出协议（`prompts.ts:27` 的 `RULES.askUser` 与 `transcript-serializer.ts:42` 的 `CAN_ASK` 是「能否向人类用户提问」，不是向顾问提供补料） | B3-3 |
| P2-5 全局跨会话并发名额 | `state-ledger.ts` 无跨会话 `leases` 表 | B3-4 |

> 关于旧 P2-3（多次能力探针）：来源 S 的 `probeModel` 会对同一模型用生产参数跑 N 次（如 5 次），输出通过率、p50/p95 耗时和失败分类，并诚实附带「N=5 全过仍有约 45% 的 95% 置信失败率上界（`1 - 0.05^(1/N)`）」说明而不下绝对可用判决。该设计本身严谨，但它需要新增面板按钮、`actions.ts` 动作与非阻断并发探针配额，投入产出比低于本次批次 1–3。这里保留其思想要点供未来需要时立项，不作为当前必做待办。

---

## 3. GitHub 同类 Advisor 生态调研结果

### 3.1 调研范围、方法与限制

本次调研由只读 `researcher` 子代理执行，主会话负责把结论映射回当前源码，并剔除不适用于本架构的建议。

- **子代理工具限制（如实透传）**：子代理环境未提供可直接运行的 `gh`/Bash 终端；多轮请求后 WebFetch 访问 `api.github.com` 遇到 GitHub 未认证限流（HTTP 403），grep.app 返回 429，`web-reader` MCP 一度连续报 500。子代理后续主要通过 `exa` 的网页抓取调用 GitHub API 并核对原始 JSON。部分页面经网页转码工具抓取，存在吞掉裸 URL、反引号或 `<...>` 标签文本的已知伪影；子代理已声明**未**把任何被转码吞掉的标签或 URL 当作缺陷引用。上述外部行级结论的证据等级因此统一标为【子代理直读】。
- **排除项**：
  - 本仓库 fork `JAkun-4096/zcode-advisor`：`ahead_by: 0`，无独立提交。
  - 纯宿主侧权限弹窗审批插件（如 `zrny1/Auto-Review-For-Zcode`、`luoxiaoxin123/zcode-gatekeeper`、`alaxrpg/zcode-llm-approve-for-me`）：审查对象是单次工具调用权限，不是工作交付第二意见；未深读。
  - 跨宿主方向相反的监督器（如 `AkiGarage/ZCode-supervisor` 用 Codex 监督 ZCode 执行、`KyoMio/zcode-executor`）：不是 ZCode 会话内的顾问。
  - `betoxf/xatlas`（`d6eb7e9`）：ZCode 宿主的 fork，其 `packages/swarm` 是独立多模型讨论 CLI，`advisors` 仅用于平局裁决，不是挂进 ZCode 会话的 advisor 插件。
  - `fusion-zcode-plugin`（两个同名仓库，`romangalaxys10-spec/fusion-zcode-plugin` 与 `roman-ryzenadvanced/fusion-zcode-plugin`）：描述为多模型 Consensus/Sequential/Fallback 编排，精确 commit SHA 与源码未核实，仅记录存在，不作为借鉴依据。
  - `atebites-hub/advisor-plugin`（HEAD `bc9c8fb`）：描述与提交记录面向 Claude Code/Codex/Cursor，搜索摘要曾出现「ZCode Desktop 验收通过」字样但正文未核实，标为未核实，不纳入对比。
- **市场核查未穷尽项**：子代理检索了官方市场 `zai-org/zcode-plugins` 的 `marketplace.json`，但列表尾部在工具输出中被截断，未逐条核对末尾全部外部条目（git tree 路径搜索未发现 advisor 插件目录，只命中 `assets/aws-startup-advisor` 图标）；`luxi233/ZcodePro` 的 12 个插件已完整核对，无 advisor。因此本文不宣称「穷尽 GitHub 所有 ZCode advisor 插件」。

### 3.2 核心仓库元数据总表

数据截至 2026-12-22（【子代理直读】GitHub API / 仓库页面；stars 为当时数值）：

| 代号 / 仓库 | 精确 HEAD SHA | 最近提交时间 (UTC) | Stars / 许可证 | 与本项目关系和本轮增量 |
|---|---|---|---|---|
| [Seller-1990/zcode-advisor](https://github.com/Seller-1990/zcode-advisor)（S） | `e3f10f6acd7b11190063f8d738e4ecceec649077` | 2026-10-29 | 2 / MIT | 旧调研 4 仓库之一，HEAD 未漂移。注意其原型上游 `omdsh-dev/dsh-advisor`（面向 DeepSeek Harness 而非 ZCode，46 stars）在 12-16 后仍更新，领先 S 约 2 个月；上游增量未深读，作为后续查看退避/解析改动的线索即可。 |
| [at-least/zcode-advisor](https://github.com/at-least/zcode-advisor)（A） | `bffbd9e419f92142a763e0a1746b7dac48d56469` | 2026-09-02 | 0 / **无 LICENSE** | Go 877 行，零测试，含约 9.5 MB 已提交二进制（勿执行）。HEAD 未变；禁止复制代码，只参考已裁决吸收的抽象思路（如占位 key 模式）。 |
| [jannotix/advisor-mode-for-zcode](https://github.com/jannotix/advisor-mode-for-zcode)（J） | `1bad7e3efae0e110a7aedcd64ff194ba22984c18` | 2026-10-24 | 0 / Apache-2.0 | Hook 单文件型。HEAD 未变；卡关签名归一化思路源自它，门禁 deny 思路已被否决。 |
| [startnew/zcode-advisor-mode](https://github.com/startnew/zcode-advisor-mode)（St） | `37509970a52f88bc9c7b4d491ee0a6fd3dd85375` | **2026-12-22**（当天推送 `0.2.2`） | 0 / MIT | **旧 4 仓库中唯一有新提交的**。本轮子代理深读了 `0.2.2` 增量与核心脚本。 |
| [romangalaxys10-spec/zcode-chatgpt-headless](https://github.com/romangalaxys10-spec/zcode-chatgpt-headless) | `af35c925321c9041ea95590db2fa42bc040de5b2` | 2026-10-29 | 0 / MIT | **旧调研未覆盖的新仓库**（v0.6.1）。ChatGPT/Codex OAuth 第二意见 MCP + `Edit\|Write` 自动审查与危险编辑门禁。本轮子代理深读核心源码，反面证据价值极高。 |
| [atebites-hub/advisor](https://github.com/atebites-hub/advisor) | `474053a3083538abbac8f388a1d09ab18f1cfd26` | 2026-10-19 | 0 / MIT | `DannyMac180/sol-advisor` 的 fork（非本项目 fork），含独立 ZCode 适配提交。主模型当顾问、子代理当执行者。本轮子代理深读其 ZCode hooks。 |
| [artnovaafk/tyler-durden](https://github.com/artnovaafk/tyler-durden) | `766c569f7dae549832cfb5d88d3c3c37d1e6d1df` | 2026-11-22 | 0 / MIT | ZCode 子代理型「第二意见」（`tyler-durden` agent + Skill + `/tyler`），无 `model` 字段。本轮子代理读取 agent/manifest/hooks 规则。 |
| [Wjl1224734792/dev-team-core](https://github.com/Wjl1224734792/dev-team-core) | `1ade51113b53466ad7c76f4d694e428bcc0d5a69` | 2026-12-22 | 0 / MIT | 10 角色 ZCode 插件，其中 `agents/advisor.md` 为顾问角色。本轮子代理读取该角色定义。 |
| [compota334/code-review](https://github.com/compota334/code-review) | `a89368a8598218b066b1bb75eb104a2f5c816405` | 2026-09-04 | 0 / **NOASSERTION** | 相邻的纯命令型并行代码审查工作流（同模型子代理，非跨模型顾问）。只借协议思想，不复制文本。 |

### 3.3 旧 12-16 路线图提案的当前状态勘误

子代理对照当前本地源码核实了 `(a)/(b)` 状态，主会话又对子代理未读完的段落做了补查：

- **已由本轮主会话补查确认状态、子代理当时标为「未核实」的项**：
  - `P1-3`：确认**未落地**（已读 `importer.ts:114-128` 与 `config.ts:183-189`），不是子代理存疑的不确定态。
  - `P1-5`：确认**未落地**（完整读完 `consultation.ts:97-125` `retryPlan` 函数全部代码），且发现自动 `rate_limited` 也无冷却（即本报告 N1）。
  - `P1-6`：确认 **Linux 部分已落地**（`.github/workflows/ci.yml:63-86` 和 `release.yml:147-232` 均存在并已在 v0.2.9 产出 Linux zip），只有 macOS 未加，而 macOS 不属于项目目标平台，故 `P1-6` 归入已闭环。
- **其余状态核对**：`P0-1`（上限 2）、`P0-2`（401/403/404 停机与超时冷却）、`P0-4` 主通道、`P1-7` 哨兵放宽、`M2`/`L5` 缓存稳定均已落地；`P0-3`、`P0-5`、`P1-1`、`P1-2`、`P1-4`、`P2-1`–`P2-5` 均未落地。子代理也提醒：`prompts.ts:27` 的 `RULES.askUser` 与 `transcript-serializer.ts:42` 的 `CAN_ASK` 是「能否向用户提问」，**不是** `P2-4` 的顾问补料协议，旧会话若据此误判「补料已存在」属误读——本文核对属实，未犯此误判。

---

## 4. 逐仓库精华与糟粕分析

### 4.1 `startnew/zcode-advisor-mode` `0.2.2`（HEAD `3750997`）

**它是什么**：基于子代理（写 `~/.zcode/agents/advisor{,-2,-3}.md`，frontmatter 指定 `model`）加 Hook 门禁的方案。开启 `attach` 时，`PreToolUse`（matcher `Agent|Task`）通过 `hookSpecificOutput.updatedInput` 把会话摘录追加到 advisor 子代理的 `prompt` 里；`full` 模式下给子代理 `Read, Bash` 工具，让它通过 Bash 运行 `read-transcript.mjs` 自行分页读转录。

**相对旧快照 `a1e9ae3` 的 `0.2.2` 增量**【子代理直读】：
- 新增 `/advisor-session` 会话级持续开关，与原有单条消息的 `/advisor` 分离；状态 JSON 存 `{session, once, on}`，`/advisor-off` 同时关闭，`SessionStart` 的 `source === "clear"` 删除状态文件。
- `detectCommand` 改为优先匹配 `Run custom command /<name>.` 展开行，未展开时只认 prompt 的第一个或最后一个 token。
- 官方 `DEVELOPMENT.md` 诚实声明：`0.2.2` **只跑了单元测试，未在真实 ZCode 会话中跑过**；整体仅在 Windows 10 + 旧版 ZCode `0.17.3` 验证过。

**值得借鉴的精华**【子代理直读源码，主会话映射】：

1. **用户消息限幅优先级与预算回填**：`read-transcript.mjs` 的 `renderExcerpt` 按「最新用户消息 1500B → 最早任务 3000B → 其余用户消息新到旧 1200B → **剩余预算优先回填被裁短的用户消息** → 旧顾问回复 → 通知 → 助手 → 工具」分配，剩余空间小于 160 字节时宁可整条舍弃不留碎段。这正好补全了我们的 `P1-1`（B3-1）原先只有优先级排序、缺少回填规则的缺口。
2. **UTF-8 与代理对安全分页边界**：`read-transcript.mjs` 的 `paginate` 处理 UTF-8 续字节与 surrogate pair 边界，页脚给出经 `shellQuote` 转义的下页命令。我们可以**只借用它的边界切片算法**用于 B3-3 的宿主侧 `message_range` / 文件文本截断，绝不借用它的 Bash 调用方式。
3. **「明确撤回旧建议」措辞**：其 `templates/advisor.md` 第 3 段要求「对之前建议的跟进：逐条采纳/有理由拒绝/遗漏；新证据推翻时明确撤回或修正，不坚持旧建议」。工具模式我们已有 `Earlier advice` 跟进，review 模式缺「明确撤回」这一句，可用极小改动补入（B1-5）。
4. **Hook stdout 折半预算保护思路（备查，当前不需要）**：St 为保证 `updatedInput` 改写 JSON 不被默认约 32768 字节 Hook stdout 上限截断，设 `MAX_OUTPUT_BYTES = 30000` 并在超长时最多 6 次折半附件预算。本项目目前不走 `updatedInput` 传顾问上下文，此技巧只作备查；若未来要用，须先在当前宿主核实真实 stdout 上限数值。

**糟粕与实证缺陷（不要吸收）**【子代理直读源码】：

1. **先 `clip()` 截断、后 `redactSecrets()` 导致密钥截断泄漏**：`buildBriefWithExcerpt` 先对未脱敏的 `items` 运行 `renderExcerpt`（产生 1200B/300B/400B 的截断片段），然后才对整个 `excerpt.text` 调 `redactSecrets`；其 `SECRET_PATTERNS` 要求 `sk-` 后至少 16 位、`token=` 后至少 8 位，被切剩半段的密钥匹配不到正则而原样发送给外部模型。这从外部代码实证了 `roadmap.md` 的「先整条脱敏再限幅」铁律。
2. **把异步启动回执当成已完成咨询**：同一个 hook 脚本里，`PostToolUse` 只要看到子代理属于 advisor 集合就更新 `state.lastConsultSeq = state.seq`，`Stop` 凭 `consultedAfterEdit` 放行；但同一文件的 `extractItems` 却专门写了 `isAsyncLaunch`（匹配 `async agent launched` 等）把「启动回执」从顾问回复里剔除，README 也承认「调用即算咨询次数，不检查顾问是否真的回答」。子代理在后台还没给出任何意见，终审门禁就已经视为审过了。
3. **门禁防误触弱于本项目**：`detectCommand` 允许最后一个 token 是 `/advisor ...` 即触发，用户在正文末尾讨论命令时可能误开。本项目 `src/hooks/command.ts:10-12` 中，`raw` 是 `^...$` 全串锚定正则，`expanded` 严格锚定展开模板首段并以 `ZCODE_ADVISOR_COMMAND:` 行参数收尾（末尾无 `$`），两者都**比 St 只看最后一个 token 严格得多，保持现状**。St 的 `/advisor-session` 解决的是它「一次性 prompt 注入 vs 持续模式」分离的需求，而本项目通过 `off/tool/proactive/hybrid` 四模式和 `sessionOverrides` 早已原生具备会话级模式切换，**无需引入新命令**。
4. **成本与执行面失控**：顾问带 `Bash` 却宣称只读（README 自己承认 Bash 可写文件、Bash 产生的改动门禁看不见）；`fullTranscript` 的 Bash 翻页读取明确「不计入模板里的 10 次核对上限」，工具轮次无硬顶；README 自报一次真实咨询花费约 **250K tokens / 6 分 40 秒**。多顾问降级（1→2→3）纯靠提示词让主模型自觉执行（README 特性表自标 `Prompt only`）。
5. **状态写入非原子与配置劫持**：`saveState` 直接非原子 `writeFileSync` JSON 且无锁，多 hook 并发易丢更新；`resolveFlags` 发现数据目录存在 `flags.json` 就完全覆盖设置页配置（调试残留会让 UI 设置失效）；从 `ZCODE_PLUGIN_DATA` 向上 `dirname` 三次猜宿主 `cli/config.json` 私有字段。我们把配置放 Zod 严格校验的 `config.json`、会话状态放 SQLite 事务，明显更稳。
6. **计数放 header**：完整性自述行放在 prompt 前部 header，每轮计数变化会击穿前缀缓存——印证我们把统计放非缓存 `trailer` 的裁决。

### 4.2 `romangalaxys10-spec/zcode-chatgpt-headless`（HEAD `af35c92`，旧调研未收录）

**它是什么**：v0.6.1，注册 stdio MCP（5 个工具：`chatgpt_ask`、`chatgpt_panel`、`chatgpt_usage`、`chatgpt_models`、`chatgpt_status`），复用本机 `~/.codex/auth.json` OAuth 凭据向 ChatGPT/Codex Responses 后端发请求。提供 `SessionStart` 检查、`PostToolUse(Edit|Write)` 大改动自动审查（≥400 字符才触发，只取改动文本前 8000 字符发给 `fast` 别名模型，25s 超时，匹配 `LGTM` 静默，否则截 1200 字压成一行塞进 `additionalContext`，冷却 5 分钟）和 `PreToolUse(Edit|Write)` 正则 + GPT 判危门禁。

**值得借鉴的精华（有限且有边界）**【子代理直读】：

1. **日志正文与元数据分离、按维度聚合用量、超阈值轮转**：`logActivity` 只记 `kind/model/file basename/verdict`，明确「never prompts or code」，超过 1 MB 用 `rename` 成 `.old` 轮转；`usageReport` 按 `feature/model/day` 聚合供 `chatgpt_usage` 查询。
   - **主会话的判断（取舍）**：本项目已经把结构化 `outcome`/`kind`/`model`/`usage`/`duration` 存在 SQLite `audit` 表里，比它另写一份 JSONL 活动日志更强，因此**不另建第二套日志文件**。只吸收它的「按日/模型聚合用量视图」和「简单可预测的回收/轮转」两个产品思路，融入 `Store.prune()`（B2-1）与 `summary()` 扩展即可。
2. **并行多路请求的单路故障隔离写法**：`chatgptPanel` 在 `Promise.all` 中对每个模型单独 `try/catch` 返回 `{ok:false, text:"Error: ..."}`，单路失败不拖死其他路。这个写法本身是基本常识，我们项目里若未来做并发探针（P2-3）可采用；它的 `chatgpt_panel` 整体产品形态（把多份文本直接拼字符串返回）不建议吸收，见下文。

**糟粕与代码级缺陷（高价值反面教材）**【子代理直读源码】：

1. **严重：用 `permissionDecision: "allow"` 附带风险警告，可能跳过用户权限确认**（[`guard-dangerous-edits.mjs`](https://github.com/romangalaxys10-spec/zcode-chatgpt-headless/blob/af35c925321c9041ea95590db2fa42bc040de5b2/hooks/guard-dangerous-edits.mjs)）：可疑编辑被 GPT 判为 `medium` 或 `warn` 模式时，执行 `decision(eventName, "allow", ...)`。按 ZCode 官方 Hooks 文档（子代理经 Exa 摘录 `zcode.z.ai/en/docs/hooks`），`PreToolUse` 的 `allow` 表示允许工具执行，契约另有 `"ask"`。给「有风险」的 Edit/Write 返回 `allow` 等于替用户自动批准了权限弹窗。本项目的 `allow` 只给精确 matcher 的 advisor 工具本身，是对的。
2. **全局共享 tmp 冷却状态 + 先扣额度后发请求 + 非原子写**（[`review-big-edits.mjs`](https://github.com/romangalaxys10-spec/zcode-chatgpt-headless/blob/af35c925321c9041ea95590db2fa42bc040de5b2/hooks/review-big-edits.mjs)）：`STATE_FILE` 固定为 `os.tmpdir()/chatgpt-headless-review-state.json`，不带 `sessionId`，会话 A 审过一次后，同机器会话 B 在 5 分钟内全部静默跳过；并且先 `writeFileSync` 写 `lastReview: now` 再 `await chatgptAsk(...)`，GPT 超时/报错也白白消耗冷却窗口；`guard` 脚本在冷却期内对可疑编辑直接 fail-open 放行。这直接证明了按会话隔离的 SQLite 事务状态（我们的 `State.reviewCooldown`/`reviewHalt`）和「真实执行后才记状态」的正确性。
3. **401/403 重试失败漏记错误账 + OAuth 凭据写回竞争**（[`mcp/lib.mjs`](https://github.com/romangalaxys10-spec/zcode-chatgpt-headless/blob/af35c925321c9041ea95590db2fa42bc040de5b2/mcp/lib.mjs)）：`catch` 遇 401/403 执行 `forceRefresh` 后再次 `await streamChat`，这次重试若再失败会直接 `throw` 出函数，跳过函数后面的 `logActivity(ok:false)` 与 `logTranscript`，导致 `chatgpt_usage` 的 `errors` 低估真实失败。它直接读写 `~/.codex/auth.json` 并保存新 `refresh_token`，与同时运行的 Codex CLI 存在刷新令牌轮换互相覆盖的风险（原子写文件防半文件，防不了逻辑覆盖）。对本项目的启示：所有咨询成败都必须在统一的 `finalize`/`audit` 落账（我们已满足），OAuth 共享文件不要碰。
4. **截断回复当完整建议 + 版本号漂移**（`server.mjs`、`mcp/lib.mjs`）：`streamChat` 只在 `status === "failed"` 抛错；Responses 返回 `incomplete`（例如 `max_output_tokens`）时函数照常返回非空部分 `text` 且 `chatgpt_ask` 直接当正常回复返回——只有 `r.text` 为空时才拼 `empty reply`。本项目对七种协议都解析了 `finishReason`/`stop_reason`/`status` 并产生显式 `truncated` outcome 和截断说明，比它严谨。此外其 `serverInfo.version` 硬编码 `"0.3.0"` 而 manifest 是 `"0.6.1"`；审查时 `test/package.test.ts:23-24` 仅校验了 `marketplace.json` 与 `.zcode-plugin/plugin.json`（该版本一致性单测门禁现已补齐全部 6 文件 7 处，见 [roadmap.md 第 1 节](./roadmap.md#1-已闭环索引已实现不再排期)）。
5. **盲审片段 + 弱包装 + 默认开启原文日志**：自动审查只发 `new_string`（不含 `old_string`、周边上下文与用户原始需求），prompt 只让找「obvious problems」，却让主模型对业务改动「fix or explicitly justify」，容易产出脱离上下文的误报并诱导改坏代码。返回文本没有用 `<advisor-review>` 之类的边界包装、还被 `replace(/\s+/g, " ").slice(0, 1200)` 压平换行。`logTranscript` 默认开启（`CHATGPT_HL_TRANSCRIPTS` 默认 `"on"`），把 prompt 前 4000 字与 reply 前 8000 字写进 `~/.chatgpt-headless/transcripts.jsonl`，脱敏正则只覆盖少数密钥前缀。
6. **不适配本项目的伪借鉴点**：
   - 子代理建议可参考其 `SessionStart` 本地 JWT `exp` 零网络预检。但本项目 README 明确不导入 OAuth 与密钥链凭据，只使用 API Key / `${ENV_VAR}`；JWT `exp` 检查在这里没有用武之地，**不采纳**。
   - 它的 `chatgpt_panel` 并发问多个模型后无收敛裁决，直接拼 `=== <model> ===` 字符串丢回主模型，且成本随模型数线性放大。**不建议**把多模型面板作为当前借鉴项引入。

### 4.3 `atebites-hub/advisor`（HEAD `474053a`，sol-advisor 的独立 ZCode fork）

**它是什么**：领先其父仓 `DannyMac180/sol-advisor` 63 个提交（`UPSTREAM.md` 记录），ZCode 插件通过 `hooks/hooks.json` 在 `SessionStart`/`PreToolUse`/`PostToolUse`/`PostToolUseFailure`（matcher `Agent|spawn_agent|spawn_subagent`）执行 shell 脚本 `enforce.sh`，**无 MCP**。这里的 Advisor 是主模型本人（判断与终审），干活的子代理叫 `grunt`；`userConfig` 有 4 个必填字符串项（`advisor_model`、`advisor_effort`、`grunt_model`、`grunt_effort`），脚本失败一律 `exit 2`（fail-closed 拒绝子代理调用）。

**值得借鉴的精华（思想层面）**【子代理直读】：
- **用可验证证据取代「模型自称做完了」**：`inspect-zcode-runtime.sh` / `enforce.sh` 要求子证据与父工具调用严格关联（`child.parentToolCallId == event.toolCallId`、`child.parentSessionId == parent.runtimeId`、`child.state == "completed"`），子代理实际 model/effort 必须等于策略值；策略用 canonical JSON 的 SHA-256 `rolePolicyFingerprint` 比对，配置一改旧证据作废。对 ODW 终态要求 `exitCode == 0 && isError == false && resultSubtype == "success"` 且 `zcode_result` 事件**恰好 1 条**。
- **主会话的映射判断**：这个「不要信自述，要核对真实模型与完整终态」的原则值得肯定，但**我们现有架构已经在直接 HTTP 层实现了等价且更可靠的校验**：`provider-client.ts:205-217` 的 `matchesModel` 核对返回模型快照名（拒绝同系列 `-mini` 偷换与钉死快照变体）；`parse()` 对各协议检查 `finishReason`/`stop_reason`/`status` 区分 `truncated`、拒答与正常完成；`reasoning.ts` 直接发送协议级推理参数并在重试降档时同步更新 `audit.effort`。我们不需要为了核对模型再引入子代理黑盒或策略哈希。其思想仅作为 `P2-4` 等补料边界或未来审查协议的参考。

**糟粕与致命兼容缺陷**【子代理直读】：
1. **依赖官方 ZCode 契约中不存在的字段，官方 ZCode 上会阻断全部子代理调用**：`enforce.sh` 强读 `payload.runtimeAttestation` 和 `payload.childRuntimeEvidence`。官方 ZCode 源码 `82a618d` 的 [`contracts/src/hooks/index.ts`](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/contracts/src/hooks/index.ts) 中，`BaseHookInput`/`PostToolUseHookInput` **没有这两个字段**（「字段由 `atebites-hub/zcode-cli` 私有 fork 注入」这一点来自其 fork README 摘录，标为强推断，子代理未逐行读该 fork 源码）。在官方 ZCode 4.2.x 上取不到 `runtimeAttestation.role` 会走 `fail "runtime role is unavailable"` → `exit 2` → `PreToolUse` 拒绝所有匹配的 `Agent` 调用。
2. **硬编码版本与脆弱的系统依赖**：两处脚本写死 `expected_runtime_version = "0.16.3"`，宿主小版本升级即失效；`command` 直接写 `.sh` 路径不带 `args`（靠 shebang 执行，Windows 原生进程创建无法直接跑 `.sh`），且每次 hook 强依赖 PATH 中存在 `jq` 和 `shasum`（缺 `jq` 即 `fail`）。
3. **维护与分发状态不一致**：`UPSTREAM.md` 自曝上游自动同步 workflow 从 2026-10-02 起持续失败后直接删除；README 自述 ODW/native 对齐是「required design, unproven」；禁止后台子代理（强制 `run_in_background == false`）。其市场仓库 `atebites-hub/atebites-plugins`（HEAD `4219880`）的 submodule pin（`296cd0b`）与该插件 main HEAD（`474053a`）不一致，用户从市场装到的不是最新 main。

### 4.4 纯子代理与提示词层「第二意见」项目

#### A. `artnovaafk/tyler-durden`（HEAD `766c569`）

- **形态**：ZCode 子代理 + Skill + `/tyler` 命令 + 无 matcher 的 `SessionStart` hook（注入 [`hooks/rules/always.md`](https://github.com/artnovaafk/tyler-durden/blob/766c569f7dae549832cfb5d88d3c3c37d1e6d1df/tyler-durden/hooks/rules/always.md)）。Agent 定义见 [`agents/tyler-durden.md`](https://github.com/artnovaafk/tyler-durden/blob/766c569f7dae549832cfb5d88d3c3c37d1e6d1df/tyler-durden/agents/tyler-durden.md)。
- **精华**【子代理直读】：frontmatter `tools: Read, Grep, Glob, WebSearch, WebFetch` 在**工具白名单结构上**就不给 Bash 与写工具（README 清醒指出这是靠宿主 tools 限制实现的结构只读，而非口头要求）；触发收窄到真实 trade-off 架构抉择、不可逆操作、同一错误两次、大计划评审（目标每任务约 2 次）；明确要求「方案好就一行同意，禁止编造异议（manufactured disagreement wastes everyone's time）」以及「每条异议必须带 `file:line`/文档/基准证据，否则当场丢弃」。这些表达与我们 `guidance` 的反橡皮图章原则一致，可在后续修订 review 提示词时吸收「无证据的异议当场丢弃」的紧凑措辞（本次只把撤回措辞列入 B1-5，避免提示词一次塞太多新规则）。
- **糟粕与局限**【子代理直读】：
  - 无 `model` 字段，子代理默认继承主模型同款模型——独立性只来自「干净上下文 + 主模型精选简报」，不是跨模型或更强模型顾问，主模型的盲区会原样带进简报。
  - 约 2 次预算、verdict 台账（accept / reject+理由 / partial）全靠提示词自觉，无代码计数。
  - 输出规则要求「用主代理的语言」却把章节标题写死为俄文（`Вердикт` 等），中英用户容易得到俄文小节标题混杂的结果（正对应本项目专门写 `foreignProse` 防范的问题）。
  - 无 matcher 的 `SessionStart` 每次会话（含 compact/clear/纯闲聊）都 `cat` 全量规则注入。我们的 `guidanceInjected` 只在 `toolMode` 下首轮注入一次、压缩时重置的机制明显更精细。

#### B. `Wjl1224734792/dev-team-core` 的 `advisor` 角色（HEAD `1ade511`）

- **依据**：[`agents/advisor.md`](https://github.com/Wjl1224734792/dev-team-core/blob/1ade51113b53466ad7c76f4d694e428bcc0d5a69/agents/advisor.md)【子代理直读】。
- **精华**：把三个容易混淆的角色明确解耦：`plan-critic`（实现前评审门，`kind=pre`）、`reviewer`（实现后终审，出 blocking 计数 R1/R2/R3）、`advisor`（**只给第二意见，不占评审轮次，不输出 blocking，不替代门禁**）。这直接支持了我们 `P2-1`（B3-2）「`nit` 不阻断交付，只有严重问题才拦截」的角色定位。它的输出契约也很有节制：结论先行每项 ≤3 句、风险必须带 `file:line` 且未核实行号标「待核」、替代方案必须含代价且「无更优就明说无更优解」、建议行动 ≤3 条、代码示意 ≤10 行、材料不全先指出缺什么。这些条目可作为将来打磨 `reviewSystemPrompt` 措辞时的参考（不必一次全塞进去）。
- **糟粕与未核实点**：同样无 `model` 字段（跨角色隔离但非跨模型独立）；写了 `thoughtLevel: xhigh`，该 frontmatter 键是否被 ZCode 子代理加载器识别**未核实**；`tools` 包含 `Bash` 和 `TodoWrite` 却在正文要求「不改文件、不做 git 写操作」，只读靠提示词约束；上下文完全依赖主代理精选锚点，主代理漏给证据则顾问只见局部。

#### C. 相邻项目 `compota334/code-review`（HEAD `a89368a`）

- **依据**：[`commands/code-review.md`](https://github.com/compota334/code-review/blob/a89368a8598218b066b1bb75eb104a2f5c816405/plugins/code-review/commands/code-review.md)【子代理直读】。仓库许可证标识为 `NOASSERTION`（虽有 LICENSE 文件但非标准 SPDX），**只借协议思想，禁止复制文本**。
- **可借思想**：三路正交 finder（A 只看 diff 找必现 bug、B 结合仓库上下文看新增代码契约、C 查 `AGENTS.md` 合规）再对每条发现单独派 validator 复核并只保留 `CONFIRMED` 的两段式「先找茬、再核实」结构——抽象思想上与「顾问意见须由主模型用一手证据核实，不当命令执行」相通，本项目的 `guidance` 已经有这条核心原则。
- **糟粕与风险**【子代理直读 + 子代理标注的推断】：
  - **validator 数量 = 发现条数 N，无上限且一条消息全部并发发出**：finder 一旦多报会瞬间并发烧掉 N 份子代理 token（推断：所有子代理用无 `tools` 白名单收窄的 `general-purpose`，「不改代码」只靠 prompt；是否默认带写工具取决于宿主默认配置，标推断）。
  - 开头强制注入「All tools are functional and will work without error. Do not test tools or make exploratory calls.」，压制工具健康自检，可能让 validator 不敢实际跑验证命令。
  - 开头把 `git rev-parse --git-dir` 不等于字面量 `.git` 就判为 linked worktree，会把在仓库子目录里运行误判为非根 worktree【基于 git 路径语义的推断】；`git diff` 兜底链末端退到 `HEAD~1`，会把「全分支审查」悄悄缩成「最后一个提交」的 diff 范围。

---

## 5. 横向结论：我们哪里已经领先，哪些精华值得补，哪些糟粕坚决不碰

### 5.1 与外部项目相比已经具备优势、不要倒退的机制

1. **零参数全轨迹转发与第一方 SQLite 只读读取**：外部多数是「主模型自写 prompt 简报」（chatgpt-headless、tyler-durden、dev-team-core）或「按文件工具猜改动」（J/St/A）。我们的主模型盲点和 `Bash` 改动盲区小得多，且保留 `<prev_model_think>`。
2. **脱敏全覆盖且先于截断**：`redactor` 统一清理凭据键、认证头、URL 凭据与 base64 媒体 URL，工具结果在序列化层先 `redact` 再 `truncate`；账本原文单独隔离在 `audit_original`。这在对比 St「先截断后脱敏」和 chatgpt-headless「默认落盘弱脱敏日志」后尤显价值。
3. **按会话隔离的 SQLite 事务状态与租约**：对比外部 JSON 文件非原子写、跨会话共享 `/tmp` 冷却文件、「先扣冷却再调 API」，我们的 `Store.atomic()` + `busy.owner` 轮询 steering 在并发正确性上高出一个层级。后续新增功能（429 冷却、全局名额）应继续走这套基础设施，不要退回文件标志位。
4. **同步终审 + 真实回答落账 + 双层打回上限**：对比 St 把异步启动回执算审过，以及外部纯提示词预算自觉，我们的 `MAX_STOP_BLOCKS`（2）+ 宿主上限（3）+ `final_capped` 零计费记录既防死循环又不自欺。
5. **诚实的输出契约与截断语义**：显式 `truncated`、`no_concerns` 防伪（`NO_CONCERNS but verify` 仍拦截）、`Verdict` 矛盾降 `unknown`、`foreignProse` 拒非英文建议，对比 chatgpt-headless 把 `incomplete` 当完整答案、tyler-durden 俄文标题混杂都更稳。
6. **`PreToolUse` 权限收敛与身份防伪**：`allow` 严格只给精确 matcher 的 advisor 工具；MCP 侧核对 `_meta` session 与 `input._session_id` 一致性、`pending` 一次性消费（改造 D1 前必须维持）。

### 5.2 值得吸收的精华与对应实施位置汇总

| 外部来源 | 吸收的精华（已按本项目架构改写，非照抄代码） | 对应 roadmap 条目 |
|---|---|---|
| St `3750997` `renderExcerpt` | 用户消息限幅后的剩余预算**回填**顺序；同时吸收其「先截断后脱敏」事故的教训 | B3-1 |
| St `read-transcript.mjs` `paginate` | UTF-8 续字节与 surrogate pair 安全切页算法（仅算法，用于宿主侧切片） | B3-3 |
| St `templates/advisor.md` | 「新证据推翻时明确撤回或修正旧建议」一句进 review 规则 | B1-5 |
| S（旧路线图来源，HEAD 未变） | 429/5xx 单次短退避（共享 deadline）与滑窗告警的时间去重阶梯思路；继续用 SQLite 事务而非 S 的文件锁 | B1-1、B2-3 |
| J `advisor-hook.mjs` / A `hooks.go`（旧路线图来源） | 归一化错误签名（时间戳/哈希/数字折叠）识别「同一错误连击」，阈值 2，只提示不阻断 | B2-2 |
| `atebites-hub/advisor` | 仅抽象原则：核对实际模型、推理档位与完整终态而非模型自述（我们已在 HTTP 层实现，保持并写入测试意识即可） | 已具备，无需新模块 |
| `tyler-durden` / `dev-team-core` | 「无证据异议当场丢弃」的紧凑表达；`advisor`（非阻断第二意见）与「评审门禁」角色解耦定位 | 提示词微调参考、B3-2（若 D4 通过） |
| `chatgpt-headless` | 仅「用量按天/模型聚合视角」与「定期回收」的产品意识（并入现有 SQLite 统计与 prune，不另建日志） | B2-1（顺带） |

### 5.3 明确不采纳的「伪借鉴」与外部糟粕

为避免以后翻报告时把「提到过」误读成「建议做」，这里把子代理原始报告里提出过、但经主会话评估后**明确否决**的借鉴建议列清楚：

1. **不借 `chatgpt-headless` 的 SessionStart JWT 本地预检**：我们不做 OAuth token 提取，只支持 API Key 和 `${ENV_VAR}`，JWT `exp` 检查不适用。
2. **不借它的 `logActivity` 新建一套 JSONL 日志**：我们的 SQLite `audit` 已是更好的结构化账本，只做清理回收（B2-1）。
3. **不借 `chatgpt_panel` 做多模型并发面板**：无收敛裁决且成倍烧 token；如未来真要多模型合议，单独立项并接全局名额。
4. **不借 St 的 `detectCommand` 首/尾 token 匹配**：比本项目现有 `raw` 全串锚定与 `expanded` 模板首段锚定正则更宽松，会引入正文误触发。
5. **不借 St 的 `/advisor-session` 命令**：现有四模式 + `sessionOverrides` 已覆盖会话级持续开关语义。
6. **不借 St 的 PreToolUse `updatedInput` 向 `Agent` 子代理 `prompt` 注入摘录的触发架构**：那是它用子代理充当顾问的产品形态；我们的顾问是直连外部 API 的独立模型请求，不依赖子代理生命周期，也没有「子代理 PreToolUse 在部分会话不运行」的脆弱性。同时该路径有私有 Bash 命令可见性与 stdout 字节上限风险。
7. **不借 `atebites-hub/advisor` 的 `runtimeAttestation` 校验、`enforce.sh` 和 `exit 2` 硬阻断**：官方宿主契约无该字段且 fail-closed 会误杀全部子代理调用。
8. **其余安全、缓存与成本类糟粕**（先截断后脱敏、异步启动回执算审过、给非 advisor 工具发 `allow`、全局 `/tmp` 冷却、先扣额度后请求、`~/.codex/auth.json` 共享 OAuth、无上限 per-finding validator 扇出等）：已全部逐条收入 [roadmap.md 第 6 节已否决清单](./roadmap.md#6-已否决与不吸收清单)，后续评审遇到同类提案直接引用该表驳回。

---

## 6. 建议落地顺序（历史排期索引）

> **2026-12-23 进展注记**：以下批次 1–3（除经 D4 拍板暂缓的 `B3-2`）及 `D1` 均已完成首轮落地；当前最新剩余阻塞项与收尾排期请直接以 [roadmap.md §2](./roadmap.md#2-未完成事项与暂缓保留项) 与 [2026-12-23-round3-review-backlog.md](./2026-12-23-round3-review-backlog.md) 为准。

具体实现细节、边界条件、测试锚点和开放决策均以 [roadmap.md](./roadmap.md) 为准。简要顺序为：

1. **批次 1（B1-1 至 B1-5）**：429 退避与限流冷却、`reviewHalt` 恢复入口与文案对齐、占位 key 守卫、绑定报错区分与匿名兜底收紧、`off` 状态与账本小口径修正、review 撤回规则一句。这一批改动局部、无存储迁移，适合作为下一个 PR 的主体。
2. **批次 2（B2-1 至 B2-3）**：存储/账本/侧写回收（含 `PRAGMA user_version` 迁移）、卡关错误签名提示、基于 `audit` 派生的失败滑窗与节流告警。
3. **批次 3（B3-0、B3-1 起）**：先修 `keptTail=1` 滑窗滞回失效并与「超预算保留真实用户消息 + 非缓存 trailer 自述」合并实施（B3-0 + B3-1）、再按所有者拍板结果决定 B3-2（JSON severity 帧）、B3-3（宿主侧单轮补料）、B3-4（跨会话全局并发名额）的排期。
