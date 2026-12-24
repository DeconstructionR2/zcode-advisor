# Phase 2 存储治理与失败韧性工作记录（2026-12-23）

> **前置基线**：Phase 1 修复完成后状态（参见 [2026-12-23-phase1-fixes.md](./2026-12-23-phase1-fixes.md)）
> **范围**：完成 [roadmap.md](./roadmap.md) 批次 2 全部 3 项改进——`B2-1`（状态、审计账本与侧写自动回收）、`B2-2`（卡关检查点错误签名诊断）与 `B2-3`（失败分类统计与滑窗告警），并同步更新中英文 README 与路线图状态。
> **验证状态**：`npm run typecheck`、`npm run build`、Node `26.3.0` 与 Node `22.24.0` 全量测试均已通过（**344 tests / 335 pass / 0 fail / 9 skipped**，跳过项均为 Linux 下的 Windows 专属用例）。

---

## 1. 改进内容清单

### B2-1：状态、审计账本与侧写自动回收（旧 P1-4）

- **目标**：消除 `state.sqlite`（`sessions`、`audit`、`audit_original`、`seen`）与侧写 `*.jsonl` 长期无上限增长（包括默认 `off` 模式持续写侧写）的磁盘与隐私债。
- **改动**：
  - `src/core/state-ledger.ts`：
    - 新增 `SCHEMA_VERSION = 1` 与 `meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)` 表，并通过 `PRAGMA user_version` 在 `Store.atomic()` 内执行一次性列迁移，为旧库 `sessions` 增加 `updated_at INTEGER` 并以当前时间回填。
    - 将 `Store.update()` 改为显式三列 `INSERT OR REPLACE INTO sessions(id, state, updated_at) VALUES (?,?,?)`。
    - 新增 `Store.prune()` 与非抛出封装 `Store.pruneSafe()`：
      - 24 小时节流时间戳（`last_gc_at`）写入 SQLite `meta` 表，不新建 `.json` 文件（避免 Windows 上 `prepareWrite` 额外拉起 `whoami.exe`/`icacls.exe`）；
      - 回收超过 `DEFAULT_RETENTION_DAYS = 30` 天未更新且无未过期 `busy`/`testing` 租约的会话，同时删除其 `audit`（依赖每连接开启的 `PRAGMA foreign_keys=ON` 级联删除 `audit_original`）、`seen`、`pending` 及对应侧写 `.jsonl`；同时回收无会话行的超龄孤儿 `audit`/`seen`；
      - 活跃会话按 `MAX_AUDIT_PER_SESSION = 500` 条上限保留最新 `audit` 行并级联清理旧 `audit_original`；
      - 磁盘清理在 SQLite 事务之外执行，仅匹配 `^[a-f0-9]{64}\.jsonl$` 与 UUID 格式 `*.tmp` 的常规文件（先 `lstatSync` 检查 `isFile()`，不跟随符号链接，不碰无关用户文件）；清理孤儿 `<hash>.jsonl` 时遍历 `this.logs` 将键经 `digest(id)` 匹配后关闭 fd 再删除，避免 fd 泄漏或 Windows 文件占用。
  - `src/core/config.ts`：同步更新 `deleteProvider()` 为显式三列写入，并在 `resetProviderFailures()` 中同步刷新 `updated_at`。
  - `src/hooks/dispatch.ts`（`SessionStart`）与 `src/mcp/server.ts`（启动时）：接入 `store.pruneSafe()`，任何异常仅记 `debug('store', 'prune_failed', err)`，保持 Hook fail-open。

### B2-2：卡关检查点（`PostToolUseFailure` 错误签名诊断，旧 P0-3）

- **目标**：在主模型对同一工具连续撞上相同归一化报错时给出零额外模型调用、非阻断的纠偏提示，减少无效空转重试。
- **改动**：
  - `src/core/state-ledger.ts`：`State` 新增 `fail?: { tool: string; signature: string; count: number; nudged?: number }`。
  - `src/hooks/dispatch.ts`：
    - 新增并导出严格线性时间的 `failureSignature(tool, h)`：兼容对象 `error.message`、字符串 `error`、`error_details.message` 与对象 JSON 回退，预截断原始输入并依次归一化 ISO 时间戳为 `<timestamp>`、8+ 位十六进制为 `<hash>`、独立数字为 `<num>`、折叠空白并截断至 512 字符。
    - 将卡关记账与提示生成放在 `if (!reviewing(s))` 之前以覆盖 `tool` 与 `hybrid` 模式：同工具同签名递增 `count`，异签名重置为 `count: 1, nudged: 0`，同工具 `PostToolUse` 成功及新真实用户回合清除 `state.fail`；跳过 `is_interrupt`、advisor 自身工具与面板工具；保持 `PostToolUseFailure` 在自动评审模式下照常计入 `state.steps`。
    - 在 `tool` / `hybrid` 模式下满足 `count >= 2 && nudged < 2` 时注入简短 `<advisor-hint>`（不含原始错误全文、不返回 `permissionDecision: 'deny'`、零付费请求）；当 `hybrid` 同一步同时命中中途巡检与卡关提示时合并两者至 `additionalContext`，避免静默丢弃。

### B2-3：失败分类统计与滑窗告警（旧 P0-5）

- **目标**：以现有 `audit` 表作为单一真相，按失败原因分类统计最近 10 次真实自动评审健康度，并在连续失败或高失败率时按会话阶梯节流推送可操作修复建议。
- **改动**：
  - 新增零 Node 依赖模块 `src/core/failure-health.ts`：集中维护非供应商中断/短路白名单（`final_capped`、`review_cooldown`、`review_halted`、`steered`、`cancelled`、`superseded`、`busy`、`consult_limit`）、供应商/执行失败白名单（`timed_out`、`rate_limited`、`provider_error`、`model_unavailable`、`context_overflow`、`empty_response`、`withheld`、`non_english`）、6 类归因（`rate_limited` / `timed_out` / `unavailable` / `context_overflow` / `output_quality` / `provider_error`）、中英文修复指引与 `evaluateReviewHealth()`。
  - `src/core/state-ledger.ts`：
    - `State` 新增 `healthSinceSeq?: number` 与 `alertThrottle?: { key: string; count: number; until: number }`；
    - 新增 `latestAuditSeq(id)` 与 `reviewHealth(id, sinceSeq)`：SQL 先用 `WHERE` 过滤掉非供应商结局白名单再 `ORDER BY seq DESC LIMIT 10`，确保连续中断/跳过行既不计入失败分子、也不挤占 10 次滑窗或洗白真实连败。
  - `src/core/config.ts` & `src/core/consultation.ts`：
    - 在 `select()`（目标/模式/超时变更或清停机）、`resetProviderFailures()`（增加 `EXISTS` 审计行匹配确保单次扫描覆盖有失败记录的会话）、`deleteProvider()` 及连接测试清停机时推进 `healthSinceSeq` 并清除 `alertThrottle`，保留完整审计历史的同时防止旧配置失败误报；
    - 自动评审成功后仅当 `reviewHealth` 恢复无告警时清除 `alertThrottle`。
  - `src/hooks/dispatch.ts`：真实 `UserPromptSubmit` 在自动评审模式且非 `reviewHalt` 状态下，对连续失败 `>= 3` 或近 10 次失败 `>= 6` 且占比 `>= 50%` 的会话按 `1h / 3h / 6h / 24h` 阶梯注入一次性英文告警（控制命令轮不消费节流）。
  - `src/hooks/command.ts`、`src/mcp/actions.ts`、`src/ui/contract.ts`、`src/ui/ledger.ts`：将 `reviewHealth` 透传至 `/advisor status`、面板 `View` 与 `reviewWarning()`（覆盖侧栏与快捷按钮；停机态以停机警告为主不重复叠加）。

### 文档同步

- 更新 `README.md` 与 `README.en.md`（补充 30 天闲置回收、活跃会话 500 条审计保留上限、24 小时节流、卡关检查点与失败滑窗分类告警说明）。
- 更新 `docs/roadmap.md`，将 `B2-1` 至 `B2-3` 移入第 1 节「已闭环索引」。

---

## 2. 变更文件总览

- **新增源码**：`src/core/failure-health.ts`
- **修改源码**：`src/core/state-ledger.ts`、`src/core/config.ts`、`src/core/consultation.ts`、`src/hooks/dispatch.ts`、`src/hooks/command.ts`、`src/mcp/server.ts`、`src/mcp/actions.ts`、`src/ui/contract.ts`、`src/ui/ledger.ts`
- **新增测试**：`test/hooks.test.ts`（旧库迁移、回收边界/租约/截断/孤儿文件/symlink/节流/fail-open、卡关签名归一化与线性压测、滑窗 SQL 过滤与 1/3/6/24h 节流及配置修复水位复位）、`test/controls.test.ts`（面板告警渲染与停机态去重）
- **更新文档**：`README.md`、`README.en.md`、`docs/roadmap.md`

---

## 3. 验证记录

| 检查项 | 命令 / 环境 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 通过，0 错误 |
| 产物构建 | `npm run build` | 通过（MCP Apps 面板、Composer 挂件、`dist/marketplace`） |
| 全量测试（Node 26） | `npm test`（Node `v26.3.0`） | **344 tests / 335 pass / 0 fail / 9 skipped**（Linux 跳过 Windows 专属用例） |
| 全量测试（Node 22） | `~/.local/share/nvm/versions/node/v22.24.0/bin/node --disable-warning=ExperimentalWarning --experimental-strip-types --test --test-concurrency=1 test/*.test.ts` | **344 tests / 335 pass / 0 fail / 9 skipped** |

---

## 4. 下一阶段衔接（Phase 3）

Phase 2 全部闭环后，进入 [roadmap.md](./roadmap.md) 批次 3（长上下文与并发治理，不含待 D4 拍板的 `B3-2`）：
1. **B3-1**：超预算保留中途真实用户消息（先脱敏后限幅 + 剩余预算回填）与完整非缓存 `trailer` 自述。
2. **B3-3**：宿主侧单轮 `Context request` 补料（`message_range` 与受限于会话 `cwd` 的只读安全 `file` 补料，UTF-8/代理对安全切页，绝不递归）。
3. **B3-4**：跨会话全局并发名额（SQLite `leases` 表原子准入与多路径提前释放同步）。
