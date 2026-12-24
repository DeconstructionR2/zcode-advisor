# Phase 1 修复工作记录（2026-12-23）

> **基线**：`main` @ `da10583`（版本 `0.2.9`）
> **范围**：完成 [roadmap.md](./roadmap.md) 中的全部优先修复项——批次 1（`B1-1` 至 `B1-5`）、极小窗口滑窗缓存缺陷（`B3-0` / `N6`）以及发版版本号一致性测试门禁（`§3.3`），并同步更新中英文 README 与路线图状态。
> **验证状态**：`npm run typecheck`、`npm run build`、Node `26.3.0` 与 Node `22.24.0` 全量测试均已通过（**339 tests / 330 pass / 0 fail / 9 skipped**，跳过项均为 Linux 下的 Windows 专属用例）。

---

## 1. 修复内容清单

### B1-1：429 / 5xx 瞬时退避与 `rate_limited` 自动冷却

- **根因**：此前 `retryPlan()` 仅处理 `empty_response` 与 `retryableMaxTokens`，`reviewCooldown` 仅在 `timed_out` 时触发；自动巡检遇到 HTTP 429 既不做单次请求内退避，也不进入跨回合冷却。
- **改动**：
  - `src/core/network.ts`：新增 `parseRetryAfter()` 与 `MAX_RETRY_AFTER_MS = 5_000`，仅解析并封顶白名单响应头 `Retry-After`（支持整数秒与 HTTP-date），不透传其他响应头。
  - `src/core/provider-client.ts`：新增 `transientStatus()`（`408 | 429 | 502 | 503 | 504`）；`parse()` 为瞬时状态码附带数值 `httpStatus`（不附响应体），并在 `rate_limited` 或瞬时状态码下透传 `retryAfterMs`；普通 `400` / `500` 不附带瞬时元数据。
  - `src/core/consultation.ts`：
    - 对 `kind !== 'test'` 的 `rate_limited` 与瞬时 `408`/`502`/`503`/`504` 实施最多 1 次请求内退避重试（默认 `1500ms`，有 `Retry-After` 时取封顶值），共享同一 `signal` deadline，退避前后复查 `signal` 与租约 owner，并通过 `mergeUsage` 合并两次用量、只落一条 `audit`。`401`/`403`/`404`、`overflow`、`withheld` 与普通 `400` 绝不重试。
    - `finalize` 对 `proactive`/`final` 的持续 `rate_limited` 写入 `1 / 5 / 15` 分钟递增冷却（`reviewCooldown.reason = 'rate_limited'`，与超时冷却 `3 / 10 / 30` 分钟独立维护连击并在失败类型切换时重置 streak）；冷却期内跳过 `final` 时写入 `finalNotice = 'rate_limit_cooldown'`；手动 `tool` 咨询不受自动冷却阻断。
  - `src/core/state-ledger.ts`、`src/core/config.ts`、`src/mcp/actions.ts`、`src/ui/contract.ts`、`src/ui/ledger.ts`：扩展 `CooldownReason = 'timed_out' | 'rate_limited'`，`View` 透传 `reviewCooldownReason`，面板与快捷按钮提示按原因区分「自动评审超时」与「自动评审触发限流」以及「当时处于限流冷却期」；修改 `reviewEverySteps` 时可清除 `rate_limited` 冷却。

### B1-2：`reviewHalt` 停机恢复链路与文案对齐

- **根因**：纯 `proactive` 模式不支持手动 `tool` 咨询，但面板文案承诺「修正配置或成功手动咨询后恢复」；同时连接测试通过与已是开启状态下的 `/advisor on` 均不会清除 `reviewHalt`。
- **改动**：
  - `src/core/consultation.ts`：`kind === 'test'` 成功（`audit.outcome === 'connected'`）且未发生配置变更时清除 `state.reviewHalt`，并保持现有 `finalNotice` 语义不变（与其他恢复路径一致）。
  - `src/core/state-ledger.ts` & `src/core/config.ts`：给 `State['testing']` 增加 `settingsChanged?: boolean`，并在 `resetProviderFailures` 的查询与重置中覆盖 `$.testing`（撤销过期测试租约并递增 `rev`），防止配置变更后迟到的旧测试结果误清新的 `reviewHalt`。
  - `src/core/config.ts`、`src/hooks/command.ts`、`src/mcp/actions.ts`、`src/ui/controls.ts`：`select()` 支持独立选项 `{ clearHalt?: boolean }`（不污染 `config.json` schema）；`/advisor on` 在停机时清除 `reviewHalt`（无停机时不扰动 `rev`）；面板在停机且非 `off` 模式下展示「恢复自动评审」按钮，点击发送 `select({ clearHalt: true })`。
  - `src/ui/ledger.ts`：`reviewWarning()` 按当前模式渲染停机恢复指引，纯 `proactive` / `off` 不再提示「手动咨询」。

### B1-3：占位符 API Key 守卫（旧 P1-3）

- **根因**：导入器与手动保存均接受 `sk-REPLACE-ME`、`YOUR_API_KEY`、`changeme` 等常见占位字符串，直到实际发请求收到 401 才报错停机。
- **改动**：
  - 新增 `src/core/credential.ts`（零 Node 依赖，可供后端与 UI bundle 共用），提供严格线性正则 `isPlaceholderKey()`，按明确占位模式识别，**绝不按长度拦截**，保留 `local`、`test`、`none` 等本地网关短密钥。
  - `src/core/config.ts`：导出 `isPlaceholderKey` 与 `usableKey()`；`saveProvider()` 拒绝写入字面占位符密钥（保留 `${ENV_VAR}` 语法）。
  - `src/core/importer.ts`：`parseCredential()` 跳过占位符并计数，在导入反馈中提示 `（已忽略 N 个占位符凭据）`；若全部为占位符则不创建 `secrets.json`；重导入真实密钥时可覆盖修复既有占位符。
  - `src/core/consultation.ts`、`src/mcp/actions.ts`、`src/core/prompts.ts`、`src/ui/controls.ts`、`src/ui/provider-editor.ts`：统一改用 `usableKey()` 判定 `hasKey`、`eligibilityOf` 与 `consult` 预检（含环境变量解析结果为占位符的场景），并在前端表单提交前直接拦截占位符给出明确提示。

### B1-4：会话绑定失败错误区分与匿名兜底收紧

- **根因**：`consume()` 在缺少 `_session_id` 时存在仅凭 `question` 摘要与 `cwd` 消费其他会话 `pending` 的低危边界；且 `server.ts` 将会话绑定失败（含子智能体未运行 `PreToolUse`、host 不匹配、重放/过期）统一误报为 `model_unavailable`。
- **改动**：
  - `src/hooks/binding.ts`：`consume()` 强制要求存在 `_session_id`，彻底移除无 `_session_id` 匿名兜底，保持一次性票据与 `pending.length !== 1` 防重放/防歧义契约。
  - `src/core/prompts.ts`、`src/core/consultation.ts`、`src/mcp/server.ts`：新增独立结局 `session_unbound` 与 `unbound()` 辅助函数，绑定失败时返回专门提示文案，明确说明未向任何顾问模型发起请求（区分于绑定成功后的 `missing_key` 等预检错误）。

### B1-5：小口径修正包

- **`off` 状态优先返回**：`src/core/consultation.ts` 的 `eligibilityOf()` 将 `selection.mode === 'off'` 提前到首位，避免默认关闭状态下 `/advisor status` 报 `missing_model`；同时 `src/mcp/actions.ts` 在 `test` 成功后改用 `canAdvise()` 直接校验同模型冲突，确保 `off` 模式下点击「测试连通性」仍保留 `same_model` 警告。
- **账本统计口径统一**：`src/core/state-ledger.ts` 的 `summary()` 与 `src/ui/ledger.ts` 的前端 `loaded` 累加统一使用相同排除谓词（同时排除 `kind === 'test'` 与 `outcome === 'final_capped'`）统计 `calls`、`duration`、`input`、`output`、`cached`、`reported` 和 `verdicts`，单列 `tests` 计数；`entries` 继续维持总行数口径供分页游标使用，防止 `calls - reported` 为负。
- **review 提示词补充撤回规则**：`src/core/prompts.ts` 的 `reviewSystemPrompt` 规则区新增一条要求——当新证据推翻先前建议时明确撤回或修正，不继续维护过期结论。

### B3-0：极小窗口 `keptTail === 1` 滑窗滞回与头部缓存块稳定修复（N6）

- **根因**：当剩余预算仅够保留 1 条最新尾部消息（`keptTail === 1`）时，省略量子退化为 1，正文中的 `[omitted N messages]` 每轮变化且未在标记后切块，导致头部任务、变化标记与变化尾部消息落在同一 `cache: true` 块内，Anthropic `cache_control` 前缀每轮失效。
- **改动**：
  - `src/core/transcript-serializer.ts`：
    - 正文省略分隔文本改为字节恒定的静态 `[... earlier messages omitted ...]`；
    - 精确省略数量移入非缓存 `trailer`（`[omitted N earlier message(s)]`），并在 `select()` 预算计量中精确计入两者开销；
    - 仅在 `omitted > 0` 时于静态省略标记后显式调用 `endBlock()` 切出独立 `cache: true` 首块；若 `boundaries` 包含首条任务消息且紧邻省略标记，则抑制首条任务末尾的重复切块以避免浪费两个相邻缓存断点；未发生省略（`omitted === 0`）时块结构完全不变。
  - `src/core/prompts.ts`：静态精简更新 `RULES.omittedMessages`，说明行内标记与 `</transcript>` 后计数的位置。

### 发版版本号一致性单测门禁（roadmap §3.3）

- `test/package.test.ts`：补齐 `package.json`、`package-lock.json`（根与 `packages['']` 2 处）、`.zcode-plugin/plugin.json`、`marketplace.json`、`src/mcp/server.ts`（`new Server` version）与 `src/ui/panel.ts`（`new App` version）共 6 个文件 7 处版本号一致性断言。

### 文档同步

- 更新 `README.md` 与 `README.en.md`（限流退避与冷却、停机恢复方式、占位符密钥拦截、静态省略标记与非缓存尾注说明）。
- 更新 `docs/roadmap.md`，将 `B1-1` 至 `B1-5`、`B3-0` 与版本号测试门禁移入第 1 节「已闭环索引」。

---

## 2. 变更文件总览

- **新增源码**：`src/core/credential.ts`
- **修改源码**：`src/core/network.ts`、`src/core/provider-client.ts`、`src/core/state-ledger.ts`、`src/core/config.ts`、`src/core/importer.ts`、`src/core/prompts.ts`、`src/core/consultation.ts`、`src/core/transcript-serializer.ts`、`src/hooks/binding.ts`、`src/hooks/command.ts`、`src/mcp/actions.ts`、`src/mcp/server.ts`、`src/ui/contract.ts`、`src/ui/controls.ts`、`src/ui/ledger.ts`、`src/ui/provider-editor.ts`
- **更新与新增测试**：`test/provider.test.ts`、`test/hooks.test.ts`、`test/importer.test.ts`、`test/mcp.test.ts`、`test/controls.test.ts`、`test/transcript.test.ts`、`test/package.test.ts`
- **更新文档**：`README.md`、`README.en.md`、`docs/roadmap.md`

---

## 3. 验证记录

| 检查项 | 命令 / 环境 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 通过，0 错误 |
| 产物构建 | `npm run build` | 通过（MCP Apps 面板、Composer 挂件、`dist/marketplace`） |
| 全量测试（Node 26） | `npm test`（Node `v26.3.0`） | **339 tests / 330 pass / 0 fail / 9 skipped**（Linux 跳过 Windows 专属用例） |
| 全量测试（Node 22） | `~/.local/share/nvm/versions/node/v22.24.0/bin/node --disable-warning=ExperimentalWarning --experimental-strip-types --test --test-concurrency=1 test/*.test.ts` | **339 tests / 330 pass / 0 fail / 9 skipped** |

---

## 4. 下一阶段衔接（Phase 2）

Phase 1 修复全部闭环后，进入 [roadmap.md](./roadmap.md) 批次 2（存储治理与失败韧性）：
1. **B2-1**：状态、审计账本与侧写自动回收（`PRAGMA user_version` 迁移、`Store.prune()`、24 小时节流、孤儿侧写与 `.tmp` 清理）。
2. **B2-2**：卡关检查点（`PostToolUseFailure` 线性错误签名归一化与非阻断建议注入）。
3. **B2-3**：基于 `audit` 单一真相的失败分类统计与滑窗阶梯节流告警。
