# zcode-advisor 后续待办清单（Follow-up Backlog）

> 记录时间：2026-12-16（Wave 1 + Wave 2 + Wave 3 有保留验收通过后）
> 当前基线：`main` 分支（记录时基于 `a907a61` v0.2.5；现 HEAD 已是 `3f33614` v0.2.6，下文行号以符号名为准），`npm run typecheck && npm run build && npm test` 全绿（201 项：200 过 / 0 败 / 1 跳过）。
> 验收新铁律（自下轮生效）：多路径回退逻辑必须做**分支级变异验证**，所有新增正则必须纳入线性复杂度压测基线。

---

## 1. 强制后续清单（Wave 3 ROUND3 终审遗留，下轮优先清零）

1. **Pass 2 分支级判别测试（`test/hooks.test.ts`）**
   - 现状：当前 Pass 2 用例使用 ~182k `tool_result`，在 Pass 2（`128k` 阈值）和 Pass 3（`32k` 阈值）下均被 `keepChars = 32_000` 钳位成相同 32,086 字节，因此整段删除 Pass 2 分支时测试仍绿（行级删除 `redact: clean` 已必红）。
   - 目标：使用 **32k–128k 区间**（例如 ~50k）的 `tool_result` + 中段标记存活断言，并把哨兵升级为证明 Pass 2 实际执行（删整段 Pass 2 分支必红，因为回落 Pass 3 会截掉中段标记）。
2. **跨 Pass 冲突 B→A 方向用例（`test/transcript.test.ts`）**
   - 现状：仅覆盖了 A→B 方向（`Verdict: proceed\n...\n## Verdict\nstop`）。
   - 目标：补齐 B→A 方向（`## Verdict\nproceed\n...\nVerdict: stop` → `'unknown'`）。
3. **CLI `store.close()` 抛错保留非 `{}` 输出断言（`test/hooks.test.ts`）**
   - 现状：当前 `close-throws` 用例使用 `PostToolUse`（正常返回 `{}`），stdout 断言无法区分「保留 `dispatch` 原始输出」与「外层 catch 覆盖为 `{}`」（目前仅靠 stderr 文案区分）。
   - 目标：改用会产生非 `{}` `additionalContext` 的事件（如 `UserPromptSubmit` 发送 `/advisor status`），断言 `close()` 抛错后 stdout 仍保留完整合法的 `hookSpecificOutput` JSON 且无二次追加。
4. **`isIntentStub` 词元级变异用例（`test/transcript.test.ts`）**
   - 现状：部分词元级正则分支（情态词组、名词/实义词子项、`–` en-dash、单侧弯引号）被其他重叠门槛掩蔽。
   - 目标：补齐单门槛、单词元判别用例并跑变异确认可杀。
5. **列表项内嵌围栏劫持（`src/core/prompts.ts` `stripFencedLines`）**
   - 现状：`- \`\`\`\nVerdict: stop\n\`\`\``（含缩进列表变体）在 `parseVerdict` 中仍可被误判为顶层 `'stop'`。
   - 目标：在严格保证线性复杂度与不误伤行内代码的前提下处理列表项内围栏，并补回归与压测用例。

---

## 2. HEAD 既有性能债（独立性能轮，非本轮引入）

1. **`foreignProse` 弯引号/引号剥离正则（`src/core/prompts.ts:237`）**
   - 实测存在二次方退化（4096 / 8192 / 16384 字符耗时约 39.5ms / 155ms / 621ms）。
   - 建议改写为单次线性扫描或无回溯字符类，并纳入对抗压测基线。
2. **`ENGLISH_SECTION_HEADING` 海量换行匹配（`src/core/prompts.ts`）**
   - 实测海量换行输入下存在退化（12ms / 33.8ms / 176ms）。
   - 建议改为逐行或线性前缀扫描，并纳入对抗压测基线。

---

## 3. 既有 2026-12-15 只读审计 P2 残留（独立修复轮，实施前先复核是否仍成立）

- `src/ui/controls.ts` 世代校验边界（本轮未触碰 `src/ui/controls.ts`）
- `retryLocked` abort 行为复查
- `src/core/redact.ts` 两类边界用例复查

---

## 4. 发版与实机端到端检查（发布 v0.2.6 前）

- [x] 决定是否同步升级 `package.json` / `.zcode-plugin/plugin.json` / `marketplace.json` / `src/mcp/server.ts` 版本号（已于 v0.2.6 同步升级）并打 Release 包
- [ ] 在真实 ZCode Desktop 4.2.0 实机跑一遍：`tool` 单行 `Verdict:` 解析与侧栏账本统计、`hybrid` 终审防重复计费、连续失败熔断与 `/advisor ask` 重置、真实多供应商 Prompt Cache 命中率观测
- [x] 确认 `docs/` 下的调研/待办文档是否随代码一并提交，或仅保留在本地开发目录
