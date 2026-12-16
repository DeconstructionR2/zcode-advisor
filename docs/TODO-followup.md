# zcode-advisor 后续待办清单（Follow-up Backlog）

> 更新时间：2026-12-16（PR #1 `03c3a4d` 合入 `main` 后）
> 当前基线：`main` 分支（`03c3a4d`，合并 `JAkun-4096:improve/audit-fixes` @ `34b748a`），`npm run typecheck && npm run build && npm test` 全绿（273 项：272 过 / 0 败 / 1 既有 Windows symlink 跳过）。
> 验收铁律：多路径回退逻辑必须做**分支级变异验证**；新增正则必须纳入线性复杂度压测基线；定位一律以符号名为准。
> 上游参考文档：`docs/2026-12-16-v0.2.6-full-audit.md`（全仓只读审计）、`docs/2026-12-16-sibling-review-roadmap.md`（路线图与已裁决设计，**已否决方案见其 §5，不要重复论证**）。

---

## 0. 已在 PR #1（`03c3a4d`）关闭的事项（勿重复实施）

- **高危 / 性能债**：`H1`（`runtimeTag` 与 `reviewContext` 正则二次方回溯）、`M4`（`foreignProse` 引号剥离二次方退化，改用按行线性扫描 + 100 拉丁字母提前返回；旧 TODO §2.2 的 `ENGLISH_SECTION_HEADING` 已在审计 §2.3 证实纯换行不复现）。
- **行为修复**：`L1`（`attemptedSend` 移除，preflight 失败计入连续 3 次熔断；`saveProvider` / `importProviders` 批量单次扫描重置受影响会话并标记 `busy.settingsChanged`）、`L2` / `P1-7`（完整无问题短答与 `NO_CONCERNS. All verified.` 静默，截断或附带限定词仍保留）、`L3`（补齐动名词/破折号进度语与用户指代对象，保留后续实质建议）、`L4`（`src/hooks/events.ts` 统一 CLI 与 relay 的事件名与 `sessionId` fail-closed 校验）、`L8`（`stripFencedLines` 屏蔽列表项与引用块内闭合代码围栏）。
- **路线图部分落地**：`P0-4` 主路径（终审忙碌或失败时面板/快捷按钮显示原因，下一真实用户回合注入一次提示；控制命令不消费）、`P0-2` 超时部分（巡检/终审超时按 3/10/30 分钟跨回合冷却，保留手动 `tool` 咨询，成功咨询或相关配置变更清除，迟到旧请求受 `settingsChanged` 保护）。
- **回归测试补强**：`M5`（Pass 2 48k 工具结果中段存活判别）、`L9`（CLI `store.close()` 抛错保留非空 `PreToolUse` 输出）、`L10`（B→A 先标题后标签冲突）、`M3(e)`（Windows 5.5s 慢本地转发一次送达）、以及 `M3` / `L6` / `L7` 的基础正常/边界契约测试。

---

## 1. P0：下一轮优先修复（逻辑缺口与核心路线图）

### 1.1 【P0-4 补漏 · 已实测复现】中途 `proactive` 巡检失败/超时后紧接 `Stop`，终审静默跳过且无任何提示

- **位置**：`src/core/consultation.ts`（`consult()` 准入段与 `finalize()`）、`src/hooks/dispatch.ts`（`Stop` 分支）。
- **现状与复现**：
  1. 在 `proactive`（或启用 `midTurn` 的 `hybrid`）模式下执行工具步触发 `proactive` 巡检，`consult()` 准入时将 `state.steps` 清零并存入 `reserved.steps`。
  2. 该次 `proactive` 巡检以非 `cancelled` 失败结束（如 `rate_limited`、`provider_error`、`model_unavailable` 或 `timed_out`）。`finalize()` 仅在 `audit.outcome === 'cancelled'` 时归还 `state.steps`，且 `kind === 'proactive'` 不写 `state.finalNotice`，并删除 `state.busy`。
  3. 主模型未再调用工具直接回复结束，触发 `Stop`：`dispatch.ts` 看到 `state.steps === 0` 且无 `state.busy`，判 `due: false` 直接返回 `{}`。
  4. 结果：当轮有真实工具工作、巡检失败、终审未执行，但 `finalNotice` 仍为 `undefined`，下一真实回合无任何告知；对 `rate_limited` 等非超时错误，面板与快捷按钮也完全无告警（与 PR #1 已处理的「`proactive` 仍在运行遇到 `Stop` → 写 `finalNotice = 'busy'`」语义不一致）。
- **实现约束**：不可在非超时失败时简单将 `reserved.steps` 直接加回 `state.steps`，否则下一次 `PostToolUse` 会因持续满足 `steps >= reviewEverySteps` 而每步重复触发巡检。应区分「本回合存在未经成功审查的工作」与「距上次巡检的步数」，使 `Stop` 仍执行终审（或处于冷却期时写入 `finalNotice = 'review_cooldown'`）。
- **验收**：补齐 `proactive` 分别返回 `rate_limited` 与 `timed_out` 后直接 `Stop` 的回归测试，断言 `Stop` 尝试终审或写入 `finalNotice`，且下一真实回合收到一次性提示；同时验证非超时失败后继续执行新工具步不会每步死循环触发 `proactive`。

### 1.2 【P0-1】`Stop` 终审插件侧打回上限与到顶告知

- **规格来源**：`docs/2026-12-16-sibling-review-roadmap.md` §4 P0-1。
- **位置**：`src/core/state-ledger.ts`（`State` 增 `stopBlocks?: number`）、`src/hooks/dispatch.ts`（`Stop` 分支与真实用户回合清零）、`src/ui/ledger.ts`（新增 `final_capped` 展示文案）。
- **要点**：
  - 插件侧上限设为 2（留 1 次返工复核，宿主上限 3 仅作兜底）；返回 `decision: 'block'` 前同事务自增 `stopBlocks`。
  - 真实用户消息清零；`Stop` 事件检测 `h.stop_hook_active ?? h.stopHookActive` 为假时清零，若为真且 `stopBlocks === 0` 说明其他 Stop 钩子占过额度，防御性扣减 1 次预算。
  - 到顶跳过终审时写 `finalNotice = 'final_capped'`（复用 P0-4 通道），并记录 `audit.outcome = 'final_capped'`；不做意见正文哈希去重（已否决）。
- **验收**：连续 2 次 `block` 后第 3 次 `Stop` 不发起咨询且 `finalNotice === 'final_capped'`；控制命令、`is_interrupt`、`steps === 0` 不受影响；新用户回合清零。

### 1.3 【P0-2 剩余部分】401 / 403 / 404 确定性停机

- **规格来源**：`docs/2026-12-16-sibling-review-roadmap.md` §4 P0-2（超时 3/10/30 分钟冷却已由 PR #1 完成，本项只补确定性 HTTP 失败停机）。
- **位置**：`src/core/provider-client.ts`（`failure()` 为错误挂 `httpStatus`，不携带响应体）、`src/core/consultation.ts`（准入与结算）、`src/core/config.ts`（`select()` / `resetProviderFailures()` / `deleteProvider()` 清除停机态）、`src/core/prompts.ts`、`src/ui/ledger.ts`。
- **要点**：
  - 401/403（及模型 404）在自动审查通道（`proactive` / `final`）暂停直到相关配置变更或手动咨询成功；**新用户回合不清除停机态**。
  - 迟到旧请求受既有 `settingsChanged` / `rev` 保护，不得重新暂停已修复的配置。
  - 复用 `finalNotice` / 面板提示通道告知停机原因与恢复方式。
- **验收**：模拟 401 后立即进入停机态，后续自动审查零发送且不干等，下一用户回合告知一次；换模型或修密钥后立即恢复；手动 `tool` 模式不受自动通道停机阻断。

### 1.4 【P0-3】卡关检查点（`PostToolUseFailure` 签名诊断）

- **规格来源**：`docs/2026-12-16-sibling-review-roadmap.md` §4 P0-3。
- **位置**：`src/core/state-ledger.ts`（`State` 增 `fail?: { tool: string; signature: string; count: number; nudged?: number }`）、`src/hooks/dispatch.ts`（`PostToolUseFailure` 分支）。
- **要点**：
  - 签名 = `tool_name` + 归一化错误文本（时间戳→`<timestamp>`、8+ 位十六进制→`<hash>`、独立整数→`<num>`、折叠空白、截 512 字符）；同签名计数 +1，异签名重置 1，同工具 `PostToolUse` 成功清零。
  - 连续 2 次同签名时：`tool` / `hybrid` 经 `context()` 注入一行简洁建议提示（不含原始错误全文），每轮最多提示 2 次；跳过 `is_interrupt`、advisor 自身及 app 工具；绝不返回 `deny`。
  - 第一版仅注入提示，不自动追加付费咨询。
- **验收**：同签名两次触发提示、不同签名不触发、中断不计数、同工具成功后清零、每轮不超过上限。

### 1.5 【P0-5】失败分类计数与滑窗告警

- **规格来源**：`docs/2026-12-16-sibling-review-roadmap.md` §4 P0-5。
- **位置**：`src/core/state-ledger.ts`、`src/core/consultation.ts`、`src/hooks/dispatch.ts`、`src/hooks/command.ts`、`src/ui/ledger.ts`。
- **要点**：集中定义 outcome/reason 分类（区分真实审查失败与 `busy` 等未执行原因）；记录会话近 10 次结果滑窗与按类计数；满足滑窗失败阈值时复用提示通道告警并做时间去重；`/advisor status` 与面板按类给出可操作修复建议。

---

## 2. 需要维护者拍板后再改的审计遗留

以下三项来自 `docs/2026-12-16-v0.2.6-full-audit.md`，PR #1 刻意未改动，实施前须先确认方案：

1. **M1 — 合成用户消息来源契约（`src/core/transcript-serializer.ts`）**
   - 问题：当前对 `synthetic` 用户消息无条件保留运行时标签，若宿主将非运行时内容标记为合成消息，可能伪造 `<advisor-review>`。
   - 待确认：核对 ZCode Desktop 真实宿主 `semantics.origin` / `semantics.kind` 契约后收紧判定条件，并保证既有 `test/transcript.test.ts` 不回退。
2. **M2 — 多图预算与 Prompt Cache 稳定（`src/core/transcript-reader.ts`）**
   - 问题：当前按最新 12 张图优先分配预算，第 13 张截图出现时会改写最老消息块，导致 Prompt Cache 前缀失效。
   - 待决策：从审计报告 §3.3 的三个方案中选定取舍，实施后补「第 13 张截图前后前缀字节稳定」测试。
3. **L5 — 超预算滑动窗口缓存失效（`src/core/transcript-serializer.ts`）**
   - 问题：超 200k 预算后每来一条新消息，`[omitted N messages]` 计数和窗口起点都会变化，击穿缓存前缀。
   - 待决策：评估滞回阈值或去掉精确计数的可读性取舍；建议与路线图 `P1-1` / `P1-2` 改写 `select()` 时合并设计。

---

## 3. P1 / P2 路线图与低危质量债

### 3.1 路线图 P1 项（详见 `docs/2026-12-16-sibling-review-roadmap.md` §4）

- **P1-1**：中间省略时钉住全部真实用户消息（预算不足按「最新→最早→其余由新到旧」限幅/降级，同步更新 `RULES.omittedMessages`）。
- **P1-2**：转录完整性自述行写入 `closing()` 的 trailer（**禁止放 opening**，防止破坏 Prompt Cache 前缀）。
- **P1-3**：占位符 API Key 守卫（仅匹配 `REPLACE` / `YOUR_` / `YOUR-` / `your[-_]?api[-_]?key` 等模式，**禁止按长度拦截**，保住 `local`/`test` 短密钥）。
- **P1-4**：状态、账本与侧写回收（`Store.prune()` + `PRAGMA user_version` 迁移 `sessions.updated_at`，按龄清理非活跃会话与过期 `*.jsonl` 侧写，解决 `off` 模式侧写无限增长问题）。
- **P1-5**：429 / 5xx 同档位单次短退避重试（共享同一 deadline，重试成功不计入失败计数/冷却）。
- **P1-6**：`.github/workflows/ci.yml` 增加 Ubuntu / macOS 矩阵验证非 Windows Node CLI 回退路径与非 Windows 挂件跳过逻辑（不做 Unix socket / C relay 抽象）。

### 3.2 低危边界与审计测试债

- **L8 细微边界（`src/core/prompts.ts` `stripFencedLines`）**：引用块内**未闭合**代码围栏（例如 `> \`\`\`\n> quote\n\nVerdict: stop`）在退出引用块后仍保持 `fenceChar` 打开，会吞掉后续顶层 `Verdict:` 并降级为 `'unknown'`（当前为 fail-safe，不误判，但不符合 CommonMark 容器关闭语义）。可在不破坏线性复杂度前提下补充「非 `>` 行关闭 `fenceDepth > 0` 围栏」。
- **变异验证与剩余审计用例（`M3` / `L6` / `L7` / `isIntentStub`）**：
  - PR #1 未对新增测试执行变异运行；下一轮需按审计协议 §0.5 对 `M3` / `L6` / `L7`（尤其附件文件链接、部分转发边界、并发双会话 pending 绑定 `src/mcp/server.ts`）以及 `isIntentStub` 单词元分支补齐变异验证。
- **既有 2026-12-15 只读审计 P2 残留**（实施前先复核是否仍成立）：
  - `src/ui/controls.ts` 世代校验边界；
  - `src/core/consultation.ts` `retryLocked` 退避后 `signal.aborted` 复查。
- **路线图 P2 候选（按需排期）**：`P2-1` review 四级 JSON 帧（`none|nit|concern|blocker`）、`P2-2` 语义级去重提示词规则、`P2-3` 多次能力探针、`P2-4` 单轮文本 `Context request`、`P2-5` 全局跨会话并发名额。

---

## 4. 发版与真机端到端检查（下次发版前）

- [ ] 同步核对 `package.json` / `.zcode-plugin/plugin.json` / `marketplace.json` / `src/mcp/server.ts` / `src/ui/panel.ts` 版本号（若发新版本）并更新 Release 包。
- [ ] 在真实 ZCode Desktop 4.2.0 实机跑通：
  - `tool` 单行 `Verdict:` 解析与侧栏账本统计；
  - `hybrid` 终审防重复计费与终审失败提示（面板/快捷按钮 + 下回合一次性提示）；
  - `proactive` / `final` 超时 3/10/30 分钟冷却及配置修复恢复；
  - 连续失败熔断（含 preflight）与 `/advisor ask` 重置；
  - 真实多供应商 Prompt Cache 命中率观测。
- [ ] 同步更新 `docs/2026-12-16-optimization-survey.md` §3 头部勘误指针指向 `docs/2026-12-16-sibling-review-roadmap.md` §2.2。
