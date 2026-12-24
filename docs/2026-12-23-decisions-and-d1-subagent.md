# 产品决策裁决与 D1 子智能体受限咨询实现记录（2026-12-23）

> **前置基线**：Phase 3 完成后状态（参见 [2026-12-23-phase3-context-concurrency.md](./2026-12-23-phase3-context-concurrency.md)）
> **范围**：记录 [roadmap.md](./roadmap.md) 第 4 节全部 6 项开放产品决策（`D1`–`D6`）的所有者最终拍板结果，并落地执行 `D1`（子智能体受限双通道咨询能力与频次治理）。
> **验证状态**：`npm run typecheck`、`npm run build`、Node `26.3.0` 与 Node `22.24.0` 全量测试均已通过（**353 tests / 344 pass / 0 fail / 9 skipped**，跳过项均为 Linux 下的 Windows 专属用例）。

---

## 1. 六项产品决策最终裁决（D1–D6）

| 编号 | 议题 | 裁决结论 | 对应处理 |
|---|---|---|---|
| **D1** | 子智能体是否允许调用顾问 | **允许受限/限频调用**（提升子智能体提交结论的水平） | 本次完成双通道安全绑定、四重配额上限、父会话配置继承与账本透明展示 |
| **D2** | 纯 `proactive` 停机是否临时放开手动恢复咨询 | **不破例** | 沿用 B1-2（测试连通通过、面板「恢复自动评审」按钮、修正配置、`/advisor on` 恢复） |
| **D3** | 卡关检查点是否升级为自动付费审查 | **保持免费提醒** | 沿用 B2-2 零额外 API 费用的简短提示 |
| **D4** | review 输出是否切换为四级 JSON severity 帧（B3-2） | **先保持现状观察** | 暂缓实施 B3-2，继续保留 `NO_CONCERNS` 契约与撤回规则 |
| **D5** | 服务器 5xx 等非超时/非限流失败是否进入跨次冷却 | **先不加硬冷却** | 沿用 B1-1 单次请求内退避重试 + B2-3 滑窗健康告警 |
| **D6** | `hybrid` 模式下纯只读问答是否跳过 `Stop` 终审 | **保持现状** | 纯阅读分析结论仍作为交付物接受 `Stop` 终审把关 |

---

## 2. D1 子智能体受限双通道实现细节

### 2.1 双通道安全绑定与防重放

对照 ZCode 宿主源码与本机安装产物（`zai-org/ZCode` @ `82a618d` 的 `apps/zcode-cli/packages/adapters/src/mcp/index.ts`、`schema.baseline.sql` 及本机 `/opt/ZCode/resources/glm/zcode.cjs`），子智能体不运行 `PreToolUse` Hook，但宿主在子智能体执行回合前会先将带 `parent_id` 与 `directory` 的会话行落库至 `db.sqlite`（主路径走 `ok` 态），并在调用 MCP 工具时通过 `_meta` / `_meta['com.zcode/request-context']` 写入 `session_id`、`runtime_scope: 'subagent'`、`workspace_path` 与单次调用粒度的 `span_id`（注：当前本机打包产物 `zcode.cjs` 的 MCP `trace` 暂未下发 `root_session_id`，因此 `missing`/`db_unavailable` 回退分支对当前宿主保持 fail-closed，只有宿主库存在有效父链时准入）。

- **通道 1（主会话，保持不变）**：继续强制要求 `PreToolUse` 写入的一次性 `pending` 票据与 `_session_id` 校验，完全保留主会话防重放契约。
- **通道 2（子智能体受限通道）**：
  - `src/core/transcript-reader.ts`：新增并导出只读查询 `readSessionLineage(home, id, expectedRootId?)`，显式区分 `'ok' | 'root' | 'invalid' | 'missing' | 'db_unavailable' | 'error'` 六种状态；在只读事务中核对 `session` 表具备 `parent_id` 列后沿父链向上追溯顶层父会话（带防环检测、悬空 `parent_id` 校验与最大深度 8），DB 损坏、缺列或查询异常一律返回 `'error'` 并 fail-closed。
  - `src/hooks/binding.ts`：新增并导出 `resolveSubagentBinding(store, input, meta)`，仅在 `consumeBinding()` 未命中时尝试：
    1. 凡 `input._session_id !== undefined`（主会话重放或模型伪造参数）一律拒绝；
    2. 凡宿主 `runtime_scope === 'main'` 或未知取值一律拒绝；
    3. 必须解析出非空已校验的 `rootId`（绝不静默降级为无父约束子通道）：当宿主库返回 `'ok'` 时采用库中顶层父会话（若 `_meta.root_session_id` 同时存在则必须严格一致）；返回 `'error'`/`'root'`/`'invalid'` 一律 fail-closed；返回 `'missing'` 或 `'db_unavailable'` 时强制要求 `runtime_scope === 'subagent'`、提供 `root_session_id`（健康库下须核验其作为根会话存在，仅当宿主未来下发该字段时启用）且携带一次性 `span_id`；
    4. 拒绝已经历 `UserPromptSubmit`（`state.turn > 0`）或存在活跃 `pending` 票据的交互式主会话；
    5. 存在宿主 `span_id` 时，在 `Store.atomic()` 中写入 `seen(id, 'subagent:' + span_id)` 执行一次性防重放去重（回退路径强制要求 `span_id`）。
  - `src/mcp/server.ts`：接入 `resolveSubagentBinding()` 并将 `subagent` 绑定信息及 `cwd` 传入 `consult()`。

### 2.2 四重配额上限、状态隔离与父会话透明记账

- **配额常量**（`src/core/consultation.ts`）：
  - `MAX_SUBAGENT_CONSULTS = 2`：单个子智能体在其任务全生命周期内最多获得 **2 次**有效建议（`advice`/`truncated`），超限返回 `subagent_consult_limit` 且不发起请求；
  - `MAX_SUBAGENT_FAILURES = 2`：单个子智能体连续发生 **2 次真实执行/供应商失败**即止损返回专有 `subagent_failure_limit`（不把 0-HTTP 预检失败如 `missing_key` 计入连败；失败计数绑定父会话 `configGen`，父会话经 `select`/`saveProvider`/`importProviders` 修复配置或切换模型后自动清零解锁）；
  - `MAX_SUBAGENT_CONSULTS_PER_PARENT_TURN = 8`：同一父会话当前回合内，**所有子智能体合计**（已完成次数 + 当前在途数 `subagentActive`）最多 **8 次**（对齐 4 个并发子智能体各 2 次，或至多 8 个子智能体各做 1 次提交前核对），超限返回 `subagent_turn_limit`；父会话收到新的真实 `UserPromptSubmit` 时重置 `subagentConsults = 0`；
  - 继续与主会话共享 B3-4 的 SQLite 全局并发名额（`MAX_GLOBAL_CONCURRENT_LEASES = 4`）以及子智能体自身 `state.busy` 串行锁。
- **隔离与继承**：
  - **上下文隔离**：子智能体仅通过 `readTranscript(store.home, childId, ...)` 读取**自身子会话转录**，绝不读取父会话或其他兄弟会话历史；自身 `busy`、`boundaries` 与 `steps` 独立存储于 `childId`，绝不清除或干扰父会话的 `steps`、`pendingFinal`、`stopBlocks`、`reviewHalt` 或 `reviewCooldown`。
  - **配置继承与即时撤销**：子智能体继承顶层父会话（`rootId`）的 `Selection`（主会话为 `off` 或 `proactive` 时直接拒绝，不静默花钱；仅 `tool`/`hybrid` 允许）。在 `src/core/config.ts` 的 `select()` 与 `deleteProvider()` 中，当父会话关闭、切换至 `proactive`、更换模型或删除供应商时，同步递增父会话 `rev` 并立即释放 `subagentActive` 全局租约，在途子智能体咨询随即中止并标记为 `superseded`。
  - **账本透明展示**：子智能体的审计记录带 `subagent: true` 归档至顶层父会话账本（并触发父会话面板刷新通知），`src/ui/ledger.ts` 渲染为「**子智能体咨询**」，与主会话咨询统一纳入总次数与 Token 用量统计（且因 `kind === 'tool'` 不会污染自动评审健康滑窗）。

---

## 3. 变更文件总览

- **修改源码**：`src/core/transcript-reader.ts`、`src/hooks/binding.ts`、`src/core/state-ledger.ts`、`src/core/prompts.ts`、`src/core/consultation.ts`、`src/core/config.ts`、`src/hooks/dispatch.ts`、`src/mcp/server.ts`、`src/ui/ledger.ts`
- **新增测试**：
  - `test/hooks.test.ts`（`readSessionLineage` 直连/嵌套/环链检测、`resolveSubagentBinding` 全部正反安全对抗用例、子智能体配置继承/状态隔离/单子智能体 2 次上限/连败 2 次上限/父回合合计 8 次上限与新回合复位/`proactive` 拒答/父会话改配置即时撤销）
  - `test/mcp.test.ts`（真实编译产物 `dist/marketplace/dist/server.mjs` stdio MCP 子智能体准入、`span_id` 重放拦截、无 `pending` 的 `runtime_scope: 'main'` 拒绝与父账本 `subagent: true` 校验）
  - `test/controls.test.ts`（面板账本「子智能体咨询」标签与汇总计数渲染）
- **更新文档**：`docs/roadmap.md`、`README.md`、`README.en.md`

---

## 4. 验证记录

| 检查项 | 命令 / 环境 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 通过，0 错误 |
| 产物构建 | `npm run build` | 通过（MCP Apps 面板、Composer 挂件、`dist/marketplace`） |
| 全量测试（Node 26） | `npm test`（Node `v26.3.0`） | **353 tests / 344 pass / 0 fail / 9 skipped**（Linux 跳过 Windows 专属用例） |
| 全量测试（Node 22） | `~/.local/share/nvm/versions/node/v22.24.0/bin/node --disable-warning=ExperimentalWarning --experimental-strip-types --test --test-concurrency=1 test/*.test.ts` | **353 tests / 344 pass / 0 fail / 9 skipped** |

---

## 5. 三路独立复核问题闭环记录（H1/H2 + M1–M5 + L1–L5）

针对独立复核指出的全部 12 项问题已同批次完成修复与反向回归测试覆盖：
- **H1**（`context-request.ts`）：`readSafeFileSlice` 改为先读取整文件（`<= 256 KiB`）或 `±8 KiB` 填充窗口执行全量 `redact`，再执行字节窗口切片与 UTF-8/代理对安全裁剪，彻底消除 `offsetBytes` 剥离密钥前缀导致的凭据泄漏。
- **H2**（`consultation.ts`、`config.ts`、`state-ledger.ts`、`prompts.ts`）：子智能体 0-HTTP 预检失败（如 `missing_key`）不再计入 `consecutiveToolFailures`；真实失败绑定父会话 `configGen`（与 `subagentFailPending`），父会话经 `select`/`saveProvider`/`importProviders`/`deleteProvider` 修复后自动解锁；替换为准确的 `subagent_failure_limit` 提示文案。
- **M1**（`transcript-reader.ts`、`binding.ts`、`consultation.ts`）：`readSessionLineage` 显式区分 `ok` / `root` / `invalid` / `missing` / `db_unavailable` / `error`，DB 损坏或缺列一律 fail-closed，子通道必须解析出已校验 `rootId` 且回退路径强制要求 `runtime_scope: 'subagent'` + `root_session_id` + 一次性 `span_id`。
- **M2 / M4**（`context-request.ts`、`transcript-serializer.ts`）：修复 `truncateSurrogateSafe` 与 `clipUserText` 对 `maxChars <= 0` 返回全文的反模式；严格要求正整数 `maxChars`/`maxBytes` 与非负整数 `offsetBytes`；全补料项共享 `12,000` 字符总预算；多 text 块钉住用户消息严格受单条字符上限约束。
- **M3**（`context-request.ts`）：对 `<supplement>` 正文转义 `<supplement`/`</supplement` 等包装与运行时标签，防止参考材料逃逸。
- **M5**（`transcript-serializer.ts`）：`worstCoverage` 按实际消息 ID 最大字节宽度与最多 4 段区间计算真实上界，确保 `overflow: false` 严格不超 `limit`。
- **L1 / L2 / L3 / L4 / L5**：`ADVICE_SECTION_RE` 移入围栏外扫描；拒绝空/越界文件切片（0 次付费第二轮）；`SCHEMA_VERSION` 升至 `2` 为老库历史会话初始化 `healthSinceSeq` 防升级误告警；修复 `docs/2026-12-22-review-and-ecosystem.md` 6 处旧锚点与第 228 行过时口径，并收窄 `roadmap.md` 跨模式缓存前缀表述。

---

## 6. 二轮修复记录与三轮独立复验状态（P1–P3 + 4 Medium + 8 Low）

针对三路二轮复验报告的 15 项问题进行了集中修复（本地门禁与 Node 26/22 全部 353/344/0/9 测试通过），随后经过**第三轮三模型独立复验**（`GLM-5.3-Flash` 与 `GLM-5.4` 范围内通过，`Kimi3.2-Flash` 裁定不通过），逐项真实状态核定如下：

### 已由三轮复验确认闭环的部分
- **P1（主链路闭环）**（`redact.ts`、`context-request.ts`）：线性 O(N) PEM 私钥块脱敏（多行、JSON 转义、未闭合截断）、常见供应商令牌前缀/JWT 识别、扩充 `CREDENTIAL_KEYS`（保留 `max_tokens`/`progressToken`/`mykey` 零误伤）、配置文件裸 `token` 脱敏及扩展敏感文件名黑名单（`service-account*`、`*credentials*`、`*secrets*`、`tokens.json`、`kubeconfig*`、`htpasswd` 等）均已核实生效（残余 `>256 KiB` 大文件 `>8 KiB` 单值补读及低危边界见下方未闭环清单）。
- **P3（已闭环）**（`test/transcript.test.ts`）：1,000+ 字节多字节 CJK/emoji ID + 4 段空隙 + 全部三种 `BudgetNote`/`sidecar` + 8-token 细步长扫窗在三轮重跑中稳定杀死全部 4 项包络缩水变异体（耗时约 61 ms）。
- **Med #1（已闭环）**（`state-ledger.ts`）：v2 迁移 SQL 前置 `json_valid(s.state)` 守卫实测挡住损坏 JSON 与非对象 JSON 行，不再导致 `Store` 启动崩溃。
- **Med #2（`<= 256 KiB` 主路径闭环）**（`context-request.ts`）：`extractRedactedRawSlice` 经 49,686 组窗口实测零偏移漂移、零泄露、零半截 `[REDACTED]` 占位符。
- **Med #4（主体闭环）**（`test/transcript.test.ts`、`test/hooks.test.ts`）：上轮 5 项存活变异体全部杀死变红（仅剩 H1 `[namedStart+4, 40]` 断言子串选取小盲区）。
- **8 项 Low（主体闭环）**：`resetProviderFailures` 跳过子会话行、`consultation.ts` 非法与二轮重复 `## Context request` 均返 `withheld`、`ADVICE_SECTION_RE` 变体兼容、悬空 `parent_id` 返回 `invalid`、`fulfillContextRequests` 连同前言/标签/转义属性严格封顶 `12,000` 字符及中英文 README 口径均已核实通过。

### 三轮复验仍未闭环、转入下一批施工的部分
- **P2（生产高危未闭环，2 条 verified high + 1 条中危）**：`redactMessageTextBlocks` 的「比较相等早退」在前块字母数字粘连时导致未配置 `ghp_`/`sk-proj`/JWT 与拆块字段名（如 `a`+`pi_key`）漏脱敏；且 `role === 'tool'` 被显式排除导致 `tool_response` 数组拆块中的已配置密钥与 RSA-2048 PEM 私钥可完整复原 DER；触发 `merged` 时还会打乱图片/`reasoning` 顺序并误转义合法包装标签。
- **Med #3（零溢出已闭环，假 `overflow` 未根治）**：45,000+ 组压测零溢出成立，但无中途钉住用户时仍按至多 4 段长 ID 预留且 `overflow` 标志用包络成本判而非真实尾注成本，仍会假报 `overflow: true`。
- **其余残余中低危**：`> 256 KiB` 文件单值超过 `8 KiB` 时的补读窗口宽度不足；裸 `token` 规则对 `.txt` 中文与 `${{}}` 误抹；黑名单空格/单数文件名与首行缩进清理边界；测试子串盲区与英文注释 `unclipped` 措辞。

> 以上全部未闭环项的根因分析、5 条重构硬约束与分步施工清单已统一沉淀至 [2026-12-23-round3-review-backlog.md](./2026-12-23-round3-review-backlog.md)。
