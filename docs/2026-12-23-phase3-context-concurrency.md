# Phase 3 长上下文与全局并发治理工作记录（2026-12-23）

> **前置基线**：Phase 2 完成后状态（参见 [2026-12-23-phase2-storage-resilience.md](./2026-12-23-phase2-storage-resilience.md)）
> **范围**：完成 [roadmap.md](./roadmap.md) 批次 3 中不依赖未拍板产品决策的全部 3 项改进——`B3-1`（超预算保留中途真实用户消息与非缓存完整性自述）、`B3-3`（宿主侧单轮 `Context request` 补料）与 `B3-4`（跨会话全局并发名额），并同步更新中英文 README 与路线图状态。`B3-2`（review 严重度分级 JSON 帧）因受开放决策 `D4` 约束，保持未改动等待拍板。
> **验证状态**：`npm run typecheck`、`npm run build`、Node `26.3.0` 与 Node `22.24.0` 全量测试均已通过（**348 tests / 339 pass / 0 fail / 9 skipped**，跳过项均为 Linux 下的 Windows 专属用例）。

---

## 1. 改进内容清单

### B3-1：超预算保留真实用户消息与非缓存完整性自述（旧 P1-1 + P1-2）

- **目标**：在长会话超出上下文窗口预算、必须省略中间工具与助手消息时，不再把用户中途追加的纠偏/新约束一并裁掉；同时在不破坏 Prompt Cache 稳定前缀的前提下，向顾问准确汇报转录覆盖率与缺失范围。
- **改动**：
  - `src/core/transcript-serializer.ts`：
    - 重写 `select()` 为 O(N) 增量代价与空隙计数算法，新增常量 `PINNED_USER_LATEST_CHARS = 1_500`、`PINNED_USER_INITIAL_CHARS = 1_200`、`PINNED_USER_BACKFILL_CHARS = 4_000` 及 `BudgetNote` 类型：
      1. 优先保留首任务头部与最新一条尾部消息；
      2. 按**新到旧**顺序固定保留中途真实用户消息（通过 `isTask()` 排除合成消息与纯工具结果），对超出单条字符上限的消息使用 `formatPinnedUserLines()` **先整条执行 `redact` 脱敏、再代理对安全裁剪**（`clipUserText()`），防止截断切碎密钥或 UTF-16 代理对；
      3. 在固定总预算份额（`Math.floor(limit * 0.4)`）内对被截断的已固定用户消息执行回填扩展（最高至 `4,000` 字符），且固定份额确保尾部新增消息不会导致前缀块抖动；
      4. 用剩余预算自后向前填充连续最新尾部（若尾部触及已固定且曾裁剪的用户消息，则按完整内容恢复），并在 `keptTail > 1` 时保持滑动窗口滞回量化且**绝不丢弃任何真实用户消息**。
    - 同步加固 `formatMessageLines()`：在 `case 'text'` 渲染分支统一先应用 `options.redact`，确保回填扩展为完整用户消息时同样严格遵守「先脱敏后裁剪」铁律（由新增安全回归测试直接验证）。
    - 多段省略空隙均插入字节恒定的静态 `[... earlier messages omitted ...]`，在最后一个空隙起点（`lastGapStart`）后显式调用 `endBlock()` 锁定稳定缓存前缀；
    - 在非缓存 `trailer`（`closing()`）中统一输出 `Transcript coverage: kept/total messages (...)`，包含完整/省略计数、空隙数、最多 4 段被省略消息 ID 区间（`omitted IDs: ...`）、被截断的早期用户消息数、侧写来源标识与预算档位，并在 `select()` 中以 `worstCoverage` 预留稳定尾注包络防止数字位数增长导致预算溢出。
  - `src/core/consultation.ts`：向序列化器透传 `budgetNote`（`'200k token cap'` / `'model context window'` / `'overflow rescue (32k tool results)'`）。

### B3-3：宿主侧单轮 `Context request` 补料（旧 P2-4）

- **目标**：在纯 `tool` 模式下，当超长会话被省略或顾问缺少某段关键文件/早期消息上下文时，允许顾问发出**最多 1 轮**受控只读补料请求，由插件宿主侧安全提取并返回，无需给顾问开放 `Bash` 或多轮工具循环。
- **改动**：
  - 新增 `src/core/context-request.ts`：
    - `parseContextRequest()`：严格校验回复正文——若已包含有效 `Verdict:` 或正式建议章节头（`1. Requirements` / `2. Risks`）则一律返回 `null` 按正常建议处理；否则扫描围栏外的 `## Context request` 章节，解析至多 `MAX_CONTEXT_ITEMS = 3` 条严格白名单字段的 JSON 行（`message_range` 或 `file`）。
    - `sliceUtf8Safe()` 与 `truncateSurrogateSafe()`：提供 UTF-8 续字节边界安全解码与 UTF-16 代理对安全截断。
    - `fulfillContextRequests()`：
      - `message_range`：直接从内存已读的 `Transcript` 经导出函数 `formatMessageLines()` 提取（上限 `MAX_RANGE_MESSAGES = 20` 条、单次默认上限 `MAX_SUPPLEMENT_CHARS = 12_000` 字符），整段先脱敏再截断；
      - `file`：经 `realpathSync` 强制限制在当前会话 `cwd` 目录内，拒绝绝对路径、`..`、控制字符、越界符号链接，叠加扩展名/文件名白名单（`ALLOWED_EXTENSIONS` / `ALLOWED_BASENAMES`）与敏感路径段/文件名/扩展名黑名单（`.git`/`.ssh`/`.aws`/`.env*`/`*.pem`/`*.key`/`secrets.json`/`credentials.json`/`auth.json` 等），`openSync` 后以 `fstatSync` 二次核验为常规文件并限制单次最多读取 `MAX_FILE_READ_BYTES = 64 KiB`，先对整块内容执行 `redact` 再截断，并对 `<supplement>` XML 属性做转义。
  - `src/hooks/binding.ts` & `src/mcp/server.ts`：新增并导出 `consumeBinding()` 返回 `{ id, cwd }`（原 `consume()` 保持向后兼容），在 `server.ts` 中将当前会话 `cwd` 传入 `consult()`。
  - `src/core/prompts.ts`：
    - 更新 `RULES.omittedMessages`，指引顾问结合非缓存 `Transcript coverage` 了解缺口；
    - 在 `toolSystemPrompt` 中追加可选的 `## Context request` 单轮补料协议说明；
    - 新增 `context_request_denied` 回退文案（越界/不可用补料请求拒答时返回）及 `global_busy` 预检文案。
  - `src/core/consultation.ts`：
    - 仅在 `kind === 'tool'` 且首轮非截断响应命中 `parseContextRequest()` 时进入单轮补料；
    - 所有补料项被拒绝或不可满足时，直接以 `outcome: 'withheld'` 拒答并**发起 0 次第二轮 HTTP 请求**；
    - 成功补料时将 `<supplement>` 作为新的**非缓存 user block** 追加到对话尾部（原请求中所有 `cache: true` 块保持逐字节不变），发起唯一一次第二轮调用（共享同一 `signal` deadline 与租约检查，绝不递归），合并两轮 usage 并落入单条 `audit`。

### B3-4：跨会话全局并发名额（旧 P2-5）

- **目标**：在多标签/多会话并行工作时，限制同一数据目录下同时向外部供应商发出的顾问请求总数，避免多会话并发风暴触发供应商 429 或拖垮本地资源，同时绝不丢弃未审步数。
- **改动**：
  - `src/core/state-ledger.ts`：
    - 在 `state.sqlite` 新增 `leases(owner TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, until INTEGER NOT NULL)` 表及默认上限 `MAX_GLOBAL_CONCURRENT_LEASES = 4`；
    - 新增 `acquireLease(owner, id, kind, until, maxLeases)`：在 `Store.atomic()`（`BEGIN IMMEDIATE` 事务）内先删除所有 `until <= now` 的过期租约，再检查活跃租约总数，小于上限则原子插入并返回 `true`，满额则返回 `false`；
    - 新增 `releaseLease(owner)`，并在 `Store.prune()` 中同步清理已过期租约行。
  - `src/core/consultation.ts`：
    - `Engine` 增加可选配置 `maxConcurrentLeases?: number`（默认 `MAX_GLOBAL_CONCURRENT_LEASES`）；
    - 对非 `test` 咨询在获取会话锁时同步执行全局租约原子准入：名额已满时立即回滚会话 `busy` 占位、返还步数、返回非计费 `outcome: 'busy'`（文案为 `global_busy`），不污染健康滑窗也不丢步数；
    - 在 `finalize` 中无条件调用 `releaseLease(owner)` 归还名额。
  - `src/core/config.ts` & `src/hooks/dispatch.ts`：在 `select()`、`deleteProvider()` 与 `UserPromptSubmit` 三处会提前撤销活跃 `state.busy` 租约的路径上同步调用 `store.releaseLease(state.busy.owner)`，杜绝配置切换或新回合打断造成的全局名额悬挂。

### 文档同步

- 更新 `README.md` 与 `README.en.md`（补充超预算固定保留真实用户消息与非缓存覆盖率自述、`tool` 模式单轮安全补料及跨会话全局并发名额说明）。
- 更新 `docs/roadmap.md`，将 `B3-1`、`B3-3`、`B3-4` 移入第 1 节「已闭环索引」，第 2 节仅保留待 `D4` 拍板的 `B3-2`。

---

## 2. 变更文件总览

- **新增源码**：`src/core/context-request.ts`
- **修改源码**：`src/core/transcript-serializer.ts`、`src/core/consultation.ts`、`src/core/state-ledger.ts`、`src/core/prompts.ts`、`src/core/config.ts`、`src/hooks/binding.ts`、`src/hooks/dispatch.ts`、`src/mcp/server.ts`
- **新增与更新测试**：
  - `test/transcript.test.ts`（超预算中途真实用户消息固定保留、先脱敏后截断及回填脱敏回归、静态多缺口标记与非缓存 `Transcript coverage` 自述、滑窗滞回边界更新）
  - `test/provider.test.ts`（`tool` 模式 `message_range` 与受控 `file` 单轮补料、缓存前缀逐字节不变与 usage 合并、越界路径/符号链接/`.env` 拒答且零二次请求、绝不递归）
  - `test/hooks.test.ts`（SQLite `leases` 全局并发上限阻塞与非计费降级、过期租约自动回收、`UserPromptSubmit`/`select`/`deleteProvider` 提前撤锁同步释放全局名额）
- **更新文档**：`README.md`、`README.en.md`、`docs/roadmap.md`

---

## 3. 验证记录

| 检查项 | 命令 / 环境 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 通过，0 错误 |
| 产物构建 | `npm run build` | 通过（MCP Apps 面板、Composer 挂件、`dist/marketplace`） |
| 全量测试（Node 26） | `npm test`（Node `v26.3.0`） | **348 tests / 339 pass / 0 fail / 9 skipped**（Linux 跳过 Windows 专属用例） |
| 全量测试（Node 22） | `~/.local/share/nvm/versions/node/v22.24.0/bin/node --disable-warning=ExperimentalWarning --experimental-strip-types --test --test-concurrency=1 test/*.test.ts` | **348 tests / 339 pass / 0 fail / 9 skipped** |

---

## 4. 后续衔接

至此 [roadmap.md](./roadmap.md) 中所有既定批次的功能开发项（批次 1、批次 2、批次 3 非决策项与版本号门禁）均已完成首轮落地；后续衔接事项为：
1. **产品决策 `D1`–`D6`**：已于同日全部拍板并完成 `D1` 落地（详见 [2026-12-23-decisions-and-d1-subagent.md](./2026-12-23-decisions-and-d1-subagent.md) 与 [roadmap.md §4](./roadmap.md#4-产品决策裁决记录2026-12-23-所有者已全部拍板)）；
2. **三轮独立复验遗留阻塞与收尾清单**（P2 跨块脱敏重构、残留假 `overflow` 与大文件补读窗口对齐等，详见 [2026-12-23-round3-review-backlog.md](./2026-12-23-round3-review-backlog.md)）；
3. **变异验证测试债**（[roadmap.md §3.1](./roadmap.md#31-变异验证测试债)）；
4. **真实 ZCode Desktop 与真实外部供应商端到端验收**（[roadmap.md §3.3](./roadmap.md#33-真实-zcode-desktop-与真实供应商端到端验收)）。
