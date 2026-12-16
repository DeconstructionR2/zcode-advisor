# zcode-advisor 同类项目对比、三轮评审结论与实现路线图

- 日期：2026-12-16
- 基线版本：本项目 DeconstructionR2/zcode-advisor v0.2.6（commit 3f33614）
- 文档目的：供后续实现者（人或 AI）直接落地或独立复核。所有论断带证据位置与可信度分级；已裁决的设计决定注明裁决方与理由；开放决策单独列出，不替所有者拍板。
- 产出过程：4 个外部仓库浅克隆 → 4 个子代理只读静态深读（未执行任何克隆代码）→ 主审逐条直读抽查承重论断 → 本项目顾问（插件自身）两轮框架与结论审查 → 两个外部模型（GLM-5.4 max、DeepSeek flash max）独立盲审并各自直读源码 → 主审对盲审新论断再验证（含宿主源码快照逐行核对）。

## 0. 给实现者的使用说明

1. **可信度标签**（全文通用）：
   - 【实测·主审】主审在本会话逐行读过该位置，内容如实。
   - 【实测·评审】外部评审模型声明直读过该位置，主审对其承重子集抽查一致；未抽查部分按其声明采信。
   - 【转述】来自子代理报告或二手引用，主审只抽查了承重论断；实现前建议按符号名定位复核。
2. **行号会漂移**：不同评审者引用的行号存在 ±40 行级别的分歧（例：`consultation.ts` 终审 steps 清零被分别引为 `:176` 与 `:212`；`transcript-serializer.ts` 的 `select()` 被引为 `:139-199` 与 `:173-234`）。**定位请用符号名（函数/常量/正则字面量），行号只作入口参考。**
3. **基线门禁**（改动前后都要跑）：`npm run typecheck && npm test`。2026-12-16 于 3f33614 实测：typecheck 干净，201 用例 / 200 过 / 0 挂 / 1 跳过（既有 Windows symlink 跳过）。
4. **不要重新论证已否决项**（见 §5），除非你发现了本未记录的新证据。
5. 本项目旧调研文档 `docs/2026-12-16-optimization-survey.md` §3 的部分"缺失"结论已过时，勘误见 §3.2——**不要按它排期**。

## 1. 证据源与仓库位置

### 1.1 本项目

- 仓库：https://github.com/DeconstructionR2/zcode-advisor（本文件所在仓库；撰写时基线 main @ 3f33614 = v0.2.6）。本文所有 `src/…`、`test/…`、`hooks/…` 相对路径均以该仓库根为基准。
- ZCode 宿主源码参考：§3 的宿主行为论断核对自 2026-12-13 的宿主源码快照，引用路径均为**宿主官方仓库的仓库相对路径**（形如 `apps/zcode-cli/packages/core/src/runtime/methods/hooks.ts`、`packages/shared/src/workspace-hook-config.ts`、`apps/zcode-cli/packages/contracts/src/hooks/index.ts`）。实现者在宿主官方 GitHub 仓库 main 按相同相对路径定位即可；若 main 已漂移，以目标机器已安装 ZCode Desktop 的发行产物（安装目录下 `resources\glm\zcode.cjs`，默认布局为 `%LOCALAPPDATA%\Programs\ZCode\`）做行为复核。
- 旧调研文档：`docs/2026-12-16-optimization-survey.md`（§3 基线有勘误，见本文件 §2.2）；`docs/TODO-followup.md`（v0.2.6 残留债）。

### 1.2 四个同类仓库（从 GitHub 浅克隆获取即可，均为单 commit 小仓库；本文引用其 HEAD 时的快照日期 2026-12-16）

在实现机器上获取（任一工作目录执行，分析时保持只读，勿执行其中代码）：

```bash
git clone --depth 1 https://github.com/Seller-1990/zcode-advisor.git
git clone --depth 1 https://github.com/at-least/zcode-advisor.git
git clone --depth 1 https://github.com/jannotix/advisor-mode-for-zcode.git
git clone --depth 1 https://github.com/startnew/zcode-advisor-mode.git
```

| 代号 | GitHub | 撰写时 HEAD | 许可证 | 规模 |
|---|---|---|---|---|
| S = Seller-1990/zcode-advisor | https://github.com/Seller-1990/zcode-advisor | 未记录（快照 2026-12-16） | MIT | 核心约 12,802 行 + 测试 16,714 行（约 947 用例） |
| A = at-least/zcode-advisor | https://github.com/at-least/zcode-advisor | `bffbd9e` | **无 LICENSE**（只借思想，禁止复制代码） | Go 877 行，零依赖，零测试；仓库内有一个 9,494,738 字节已提交二进制 `zcode-mcp-advisor`（不要执行） |
| J = jannotix/advisor-mode-for-zcode | https://github.com/jannotix/advisor-mode-for-zcode | `1bad7e3`（插件实体在仓库根下同名子目录 `advisor-mode-for-zcode/`） | Apache-2.0 | hook 单文件 457 行 + 测试 264 行 |
| St = startnew/zcode-advisor-mode | https://github.com/startnew/zcode-advisor-mode | `a1e9ae3`（插件实体在 `plugins/advisor-mode/`） | MIT | 运行时 JS 1,165 行 + 测试 1,020 行（61 用例） |

四个仓库中 J 与 St 存在明确的思路传承（St 的 NOTICE 致谢 J 的 hook 门禁思路），A 的核心技巧另有出处说明（见 §2.2）。若上游 HEAD 已前移导致行号漂移，按 §0 的符号名定位法处理。

## 2. 本项目 v0.2.6 已验证基线

### 2.1 架构与既有机制（全部【实测·主审】，除单独标注外）

- 形态：TypeScript MCP 插件。单一无参 advisor 工具（agent 自主咨询）+ 宿主 hook 六事件（`SessionStart` / `UserPromptSubmit` / `PreToolUse`（matcher 限定 advisor 工具）/ `PostToolUse` / `PostToolUseFailure` / `Stop`，`hooks/hooks.json`；Windows 经 `dist/relay.exe` 订阅，非 Windows 构建由 `scripts/build.mjs:81,89` 改写为 `node ... dist/hook.mjs` 回退）+ proactive/final 双运行时审查（Stop 终审 `{decision:'block'}`）+ 侧栏 widget。
- 上下文工程：直读宿主会话 SQLite（`src/core/transcript-reader.ts`，`MAX_HISTORY = 48 * 1024 * 1024` 字节帽 :16）；`transcript-serializer.ts` 的 `select()` 做 200K token 语义预算（`DEFAULT_ADVISOR_CONTEXT_WINDOW`，3 字节/token CJK 估算）、钉首任务 + 最新尾、插 `[omitted N messages]`；thinking 有意保留（`<prev_model_think>` + "不得当事实"规则）；脱敏在序列化之后逐块执行（`consultation.ts` finalize 处调 `redactor`）；sidecar 落盘带 key/password 字段名单 + 文本级脱敏（`dispatch.ts:62-69`）。
- 输出纪律：工具模式首行 `Verdict: proceed | proceed with changes | stop` + 双通（Pass A 行式 / Pass B `## Verdict` 节）容错解析、矛盾降 `unknown`（`src/core/prompts.ts:50` 提示词、`:373` 附近解析注释，完整解析器约在 :273-411 区间【实测·主审+评审】）；review 模式 `NO_CONCERNS` 哨兵 + 6 条介入条件 + 200 词上限 + `<advisor-review>` 回注。
- 失效安全：14 种 outcome 兜底文案；**工具模式限次三闸**（`src/core/consultation.ts:35-37`：`MAX_TOOL_CONSULTS_PER_TURN=4`、`MAX_CONSECUTIVE_TOOL_CONSULTS=2`、`MAX_CONSECUTIVE_TOOL_FAILURES=3`）+ busy 互斥槽（约 :183）；`retryLocked` 退避（:127-139）。
- 状态层：SQLite `state.sqlite`（`state-ledger.ts:98` `timeout: 1200`）；`Store.atomic` `BEGIN IMMEDIATE`（:205-216）；`busy` owner lease + steer 轮询（`consultation.ts:203-241,353-370`）；`audit_original` 表 `ON DELETE CASCADE` 且逐连接强制外键（state-ledger.ts:104,106）。
- 凭据与网络：RSA-OAEP 密封传凭据、secrets 0600+Windows ACL、换端点禁复用旧 key、导入器拒绝标签/模型名/URL 内含密钥、SSRF/元数据/DNS 固定/禁重定向防护、debug 仅白名单标识符（`src/core/debug.ts:1-4`："A line holds identifiers only… none of them is ever read"，opt-in 且只进 stderr）；本地 widget 端口校验监听 pid + ZCode 可执行路径（`widget/launch.ts:63-71` `trustedPort`）。
- 测试：13 文件 8750 行，201 用例；`test/package.test.ts` 已断言发行物/manifest（:14-57）与 matcher==toolName（:38）；`test/transcript.test.ts:375` 有 "NO_CONCERNS but verify this." 必须当建议的防伪用例；`test/mcp.test.ts:209-210` 锁定一次性绑定。

### 2.2 对旧 survey §3 的勘误（实现者必读，防止按过时缺口排期）

| 旧结论 | 现状 | 证据 |
|---|---|---|
| "无咨询限次/冷却" | 工具模式已有限次三闸 + busy 互斥；**review/final 侧确实仍无 block 上限与去重**（见 §4 P0-1） | 【实测·主审】consultation.ts:35-37,183-200 |
| "工具模式无 verdict 枚举" | 已有三态 `Verdict:` 行式解析 | 【实测·主审】prompts.ts:50,:373 |
| "无跨厂商路由" | 7 协议多供应商路由早已存在 | types.ts:27-35【转述→survey §7 外审已修正】 |
| "仅有 48MB 字节截断" | 已有 200K token 语义预算 + select() 钉首尾 | 【转述→survey §7 已修正】 |
| "Bash 侧编辑不可见是洞" | **本项目不成立**：终审按任意工具步触发（dispatch.ts:142-144），Bash 的 tool_use/tool_result 均进转录（transcript-serializer.ts:119-129、transcript-reader.ts:548-615【实测·评审】）。该洞只属于 J/St 的"文件工具集合+哈希批准"模式 | 【实测·评审】GLM/DS 一致 |

### 2.3 本项目已确认的真实缺口（本路线图的靶子）

1. Stop 终审无插件侧 block 上限与意见去重；到宿主上限时静默（见 §3.3 宿主事实）。
2. 终审失败静默放行：`dispatch.ts:153`（`outcome` 非 `advice/truncated` 直接 `return {}`），用户无从知道"交付前复核没跑成"。
3. review/final 通道无熔断：端点挂起时每个审查点干等 `timeoutMs`（`config.ts:60` 默认 180000ms【实测·评审】）；401/403 与 404 同归 `unavailable`（`provider-client.ts:167-168`【实测·评审】），无确定性停机。
4. 无卡关诊断（PostToolUseFailure 目前只录音落盘，dispatch.ts:111-117）。
5. 无失败分类计数/滑窗告警；无状态与侧写回收（`src` 内无 DELETE/VACUUM/过期逻辑【实测·评审，主审抽验 grep 一致】）。
6. review 模式哨兵过严：整段必须恰好匹配 `/^[*_`\s]*no[_ ]?concerns[*_`.!\s]*$/iu`（prompts.ts:421 附近），"NO_CONCERNS. 已验证。" 会被当建议 block。
7. 工具模式会话绑定单点（见 §7 开放决策 1）。

### 3. 宿主事实（实现者依赖的行为约束，均【实测·主审】对照宿主源码快照逐行验证）

宿主源码定位方式见 §1.1（官方仓库按相对路径定位）。以下前五条是本路线图多处的直接依据，第六条为补充事实：

1. **Stop 续跑每轮硬上限 3 次**：`apps/zcode-cli/packages/core/src/runtime/methods/hooks.ts:14`（`MAX_STOP_HOOK_CONTINUATIONS = 3`）与 :232-241（`shouldContinueAfterStopHooks` 要求 `stopShouldContinue === true && additionalContexts.length > 0 && continuationCount < 3`）；每轮归零 `turn.ts:904`（`stopHookContinuationCount: 0`）。推论：①终审最多烧 3 次咨询/轮，非无限；②README.md:127 的"最多连续打回 3 次"在系统级为真（机制在宿主），但插件代码内无对应计数（dispatch.ts:142/156 无任何计数器，consultation.ts 仅工具模式三闸）——文档不算失实但机制归属应澄清；③到上限后续跑路径不再执行，钩子输出被丢弃且无人被告知。
2. **非续跑路径宿主不保存 Stop 钩子的 additionalContext**：`turn-stop.ts:221-236` 只有 `shouldContinueAfterStopHooks` 为真时才 `persistAnnouncements`。推论：**终审失败/跳过的告知不能在 Stop 上做**，必须记状态、下一条 UserPromptSubmit 送达（§4 P0-4）。
3. **异步 command 型钩子输出不回流**：`runner.ts` 约 :160-162 注释原文"async command 的生命周期独立于当前 turn；输出不得反向改变已经继续执行的动作"。推论：不得用异步钩子承载审查决策。
4. **钩子自身出错默认 fail-open**（`runner.ts` 约 :250-257，注释"hook 自身出错，原先一律放行"；可按 hook 配 `onError:"deny"` 改走 deny 路径）：与本项目失效安全方向一致。
5. **钩子超时取 `timeoutMs` 原值（仅下限 1ms，不压缩）**：`packages/shared/src/workspace-hook-config.ts:120-133`。推论：`hooks/hooks.json` 里 PostToolUse/PostToolUseFailure/Stop 的 `timeoutMs: 600000` 有效【实测·主审，hooks.json:19-36】；SessionStart/UPS/PreToolUse 为 5000。
6. 宿主共 7 个 hook 事件，第 7 个为 `PermissionRequest`（contracts/src/hooks/index.ts:7-15【实测·评审】），本项目用不上。

## 4. 实现路线图

优先级标注：P0 = 本轮必做（两家外审一致或经裁决为最高价值）；P1 = 应做；P2 = 可选。每项给出：目标 / 机制来源（仓库:位置）/ 本项目落点 / 已裁决设计 / 陷阱 / 验收。**各 P0 项相互独立，可并行实现。**

### P0-1 终审循环守卫（block 上限 + 意见处理 + 到顶告知）

- **目标**：杜绝"顾问每轮都有意见 → 反复 block-重审烧 token"，并在到顶/跳过时让用户与模型知情。
- **宿主事实**：每轮续跑上限 3（§3.1）；插件不知道上限、到顶白付一次终审且静默。
- **机制来源**：
  - S `hooks/advisor-hook.js:243-247`（读宿主 stop 标志）、`:877-882`、`:1006-1012`（标志为真跳过审查）【实测·评审】；
  - J `scripts/advisor-hook.mjs:362-370`（`stopContinuations >= 2` 后不再强制，降级为"明确告知终审缺失"的诚实警告——比 S 的哈希环更值得抄的形态）；
  - St `scripts/advisor-hook.mjs:32`（`MAX_BLOCKS_PER_TURN = 1`）与 `:775-788`（`consultedAfterEdit` 序号比较）。
- **本项目落点**：`src/core/state-ledger.ts`（`State` 增 `stopBlocks?: number`、`finalNotice?: string`）；`src/hooks/dispatch.ts` Stop 分支（:128-156）；真实用户回合分支（:87-110）清零。
- **已裁决设计**（GLM 方案，DS 的哈希环方案被否，见 §5）：
  1. 插件自建 `stopBlocks` 计数，上限建议 2（留一次"返工后再核"；宿主 3 是兜底不是设计）。`due = state.steps > 0 && stopBlocks < 2`；返回 block 前在同一事务内自增。
  2. 清零只认两个信号：真实用户消息（dispatch.ts:93-99 既有分支）；Stop 事件上 `h.stop_hook_active ?? h.stopHookActive` 为假（本轮第一次 Stop）。**布尔量只当信号不当计数**：标志为真但 `stopBlocks === 0` 说明其他 Stop 钩子占过额度，将自身预算减 1（防御性）。
  3. 因上限或重复跳过时写 `finalNotice = 'cap'`（P0-4 的通道送达），并记 `audit.outcome = 'final_capped'`。
- **陷阱**：
  - 不做意见正文哈希去重（换措辞即绕过；真问题被驳回一次后 20 轮内无法重提——S 的 `NOTE_DEDUPE_RING=20` 缺陷，`advisor-hook.js:343-353`）。语义级去重放 P2 提示词规则。
  - 保留 `steps === 0` 放行逻辑不变（dispatch.ts:142）。
  - `types.ts` 的 `Hook` 是宽松 `Record<string, any>`（core/types.ts:22【实测·评审】），`stop_hook_active` 字段名以契约实测为准，两个拼写都试。
- **验收**：连续 2 次 block 后第 3 次 Stop 不发咨询请求且 `finalNotice='cap'`；控制命令轮（`state.controlTurn`）、用户中断（`h.is_interrupt`）、`steps=0` 均不受影响；新用户消息后计数归零。
- **文档联动**：README.md:127 补充"上限由插件(2)与宿主(3)双层构成"或按实现后实际值改写。

### P0-2 审查通道熔断（连续失败冷却 + 确定性停机）

- **目标**：端点挂起/凭据失效时不再每个审查点干等 180s 或反复 401。
- **机制来源**：
  - S `hooks/advisor-hook.js:332-340`：`HALT_ERROR_RE = /^llm_http_(401|403)$/` 立即停机、404 连续 3 次（`primary404Streak`）、注释明言"重试与降级都救不了的错每轮照付成本"；`:355-364` `clearHalt` + `haltEpoch`（换配置后作废在飞结果）；`:752-803` 一次性 UPS 告知停机原因与恢复动作；`:330` 降级只对白名单错误。
  - S `hooks/lib/reviewer.js` 429/5xx 单次短退避（一处引 :398-412，一处引 :510-528，行号漂移，按符号定位）。
- **本项目落点**：`src/core/provider-client.ts`（`failure()` 给 Error 挂 `httpStatus`，不携带响应体；现 :167-168 把 401/403 与 404 同归 `unavailable`）；`src/core/consultation.ts` 准入事务（:179-216）最前加 `if (state.halt) return denied('halted')`；`src/core/config.ts` 的 `select()` 在 provider/model/effort 变更或 off→on 时 `delete state.halt` 并 `state.rev++`（`command.ts` 的 `/advisor on`、`/advisor model` 走同路径）；`src/core/prompts.ts` 增 `halted` preflight 文案（说清确定性失败与恢复动作）。
- **已裁决设计**：
  1. `State` 增 `breaker?: { streak; until; cause }`：`timed_out` 结算时 streak+1，冷却 3/10/30 分钟递增；`model_unavailable`（401/403/404）暂停到配置变更；任何成功结局删除 breaker。
  2. **新用户消息不清除 breaker**（否则每轮重新卡满 180 秒）；只有换配置/成功清除。
  3. 告知复用 P0-4 的 `pendingNotice` 通道，不新增 hook。
  4. 工具模式咨询不受 breaker 影响或独立计（保守做法：只对 proactive/final 生效，第一版如此）。
- **陷阱**：401/403 不该重试；`retryLocked`（consultation.ts:127-139）退避结束后未复查 `signal.aborted` 是已知 P2 残留（docs/TODO-followup.md / advisor-references 记录），动准入逻辑时顺带确认不与其叠加。
- **验收**：模拟连续 3 次超时——第 2 次起不发请求且冷却递增；模拟 401——立即 paused 且 UPS 告知一次；换模型立即恢复；工具模式不受影响。

### P0-3 卡关检查点（PostToolUseFailure 签名诊断）

- **目标**：同一错误连击时给模型一行"先咨询/触发巡检"的注入，不自动调模型（第一版）。
- **机制来源**：
  - J `scripts/advisor-hook.mjs:84-97`：签名 = `cmd::exitCode::normErr`，归一化把 ISO 时间戳→`<timestamp>`、8+ 位十六进制→`<hash>`、独立整数→`<num>`、折叠空白（"换端口重试仍判同错"）；有测试背书（J `tests/advisor-hook.test.mjs:107-114`）。
  - A `hooks.go:76-107`：连续失败阈值 2、每会话预算 5、冷却 5 分钟的触发形态；**不学**它"先写状态再调 API"（hooks.go:92-95 先于 :101——瞬时故障也吃额度）与自带 API 调用。
  - 宿主事实：Bash 非零退出与 MCP isError 只触发 `PostToolUseFailure`，`error` 即模型所见正文（契约 `core/src/tool/executor/call-runner.ts:679-708`【实测·评审】）。
- **本项目落点**：`src/hooks/dispatch.ts`（现 :111-117 把失败事件只录音落盘——改为进入 :128-146 的同一事务记账）；`State` 增 `fail?: { tool; signature; count }`。
- **已裁决设计**（GLM/DS 收敛）：
  1. 签名 = 工具名 + 归一化错误文本（截 512 字符）；同签名 +1、异签名重置 1；同工具成功一次清零。
  2. 达 2 次：工具/混合模式经 `context()`（dispatch.ts:10-14，`additionalContext` 截 10000）返回一行提示；proactive/hybrid 模式改为强制一次中途审查（复用既有 `consult('proactive')`，但须有独立限次）。
  3. 每轮至多提示 2 次；跳过 `is_interrupt`、advisor 自身工具、面板工具。
  4. 不用 deny（工具已失败，阻断无意义——两家一致）。
- **陷阱**：提示里不含原始错误全文（转录里已有）；若未来升级为自动咨询，必须接 P1 的全局并发名额并为新 `kind` 定义独立限次/冷却。
- **验收**：同签名两次才注入；两次不同签名不注入；中断不计入；成功后计数清零。

### P0-4 终审失败/跳过告知（finalNotice 通道）

- **目标**：消灭 `dispatch.ts:153` 的静默放行——用户以为有交付前复核，实际没跑成。
- **机制来源**：本项目自身工具模式规则（`prompts.ts:127`、:197-201 附近的"不得声称已复核"）扩展到审查通道；S 的 UPS 一次性告知形态（`advisor-hook.js:752-803`）。
- **本项目落点**：dispatch.ts Stop 分支写 `finalNotice`；UPS 真实回合分支把一行固定告知放 `additionalContext` 最前并删除；`src/ui/contract.ts` `View` 增 `lastFinal`（`state-ledger.ts` `summary()`（:245-275）按参数绑定查最近一条 `kind='final'`）；`widget/extension.ts` `paint()`（约 :240-274【实测·评审】）在 `lastFinal` 非 `advice/no_concerns` 时用告警样式。
- **已裁决设计**：
  1. 触发集合：`timeout / provider_error / unavailable / overflow / halted / cap`（即除 `advice`、`truncated`、`no_concerns` 外的全部终审结局）。
  2. 告知带独立去重（一次性，发送即删）；`/advisor` 控制命令轮不消费告知。
  3. **为什么不在 Stop 上告知**：非续跑路径宿主不保存 additionalContext（§3.2）；用 block 通知等于多付一轮模型。
- **验收**：模拟终审超时 → 下一条用户消息可见一行告知且只出现一次；`no_concerns`、被打断、被取代不告知；角标状态随之变化。

### P0-5 失败分类计数 + 滑窗告警

- **机制来源**：S `hooks/lib/state.js:452-490`（`bumpDrop` 分类计数 + `isFailStreakReason` 白名单：`llm_*` 前缀 + unparsed/parse_empty/no_transcript/ledger_write_failed 才算"审查失败"，busy/queue_overflow 属"没跑成"）；S `hooks/advisor-hook.js:54-66,760-777`（连击 ≥3 告警）、`:584-586,804-825`（滑窗：近 10 轮 ≥8 败且失败率 ≥50%，治"成功失败交替洗零连击"）、独立去重阶梯 1h→3h→6h→24h；`:1549-1568`（status 按类给修复提示）。
- **本项目落点**：outcome/reason 枚举集中定义（`prompts.ts` 或 `types.ts`，现有 fallbacks 键表在 consultation.ts:57-67 附近，新增 `halted/final_capped/final_repeat_skipped/paused`）；`consultation.ts` catch/finalize 与 dispatch 早退路径统一调 `store.recordOutcome(id, reason)`（每会话最近 10 次 + 按 reason 计数）；`Store.summary()` 增 `outcomes` 透传面板与 `/advisor status`；告警写 `pendingNotice` 走 P0-4 通道，独立去重阶梯。
- **验收**：构造 busy/timeout 混合序列，滑窗条件触发一次告警且 1h 内不重复；status 文案按类给修复提示。

### P1-1 中间省略时钉住全部真实用户消息

- **来源**：St `scripts/advisor-hook.mjs:511-573`（`renderExcerpt`：最新用户消息 1500B、最早任务 3000B、其余新→旧各 1200B，裁过头有回填通道 :541-553）；头部完整性自述见 P1-2。
- **落点**：`transcript-serializer.ts` `select()`——被省略区间内的非合成用户消息逐条钉住（每条先整体脱敏再限幅；预算不足按"最新→最早→其余由新到旧"放弃）；同步改 `RULES.omittedMessages`（prompts.ts:32-33 附近）。
- **理由**：顾问的核心职责含需求核对；用户原话被省略 = 需求核对无从谈起。两家外审一致列 P1。
- **验收**：构造超预算转录，断言所有真实用户消息（或其限幅版本）在输出中；预算耗尽时按裁决顺序牺牲并计数。

### P1-2 转录完整性自述头（放 trailer，不是 opening）

- **来源**：St `scripts/advisor-hook.mjs:585-589`（"用户消息共 N 条；收录 X 条，省略 Y 条"）。
- **落点**：`transcript-serializer.ts` `select()` 返回值增 `total/kept/omitted/source/budgetNote`（区分 200k 默认、模型真实窗口、overflow 三档）；自述行放 `closing()` 产出的 trailer。
- **关键陷阱（DS 发现）**：`opening` 位于首个 cache 块（约 :267-271,294-299），Anthropic 通道 `cache_control` 断点覆盖前缀（`provider-client.ts:102-112`）——自述行若放 opening 且条数随轮变化，会击穿整段 Prompt Cache；trailer 本就是独立非缓存块。文案例：`Transcript covers 42 of 57 messages (15 omitted). Budget: 200k token cap.`
- **验收**：断言 trailer 含统计行、opening 不含；缓存前缀块字节级稳定（现有 oversized truncation 测试已有"keeps prompt cache stable"先例可仿）。

### P1-3 占位符 key 守卫

- **来源**：A `main.go:66-74` `isRealKey`（含 REPLACE/YOUR_/YOUR- 视为未设置；源自真实 401 事故——config 里 `sk-REPLACE-ME` 以最高优先级遮蔽整条 key 解析链）。
- **落点**：`src/core/importer.ts` 的 `credential()`（约 :114-128）与 `config.ts` 的 `saveProvider`（约 :142-148）拒绝入库；`consultation.ts` 的 `eligibilityOf()`（约 :140-158）对已存占位符返回 `missing_key`（或新增 `placeholder_key`）。
- **裁决**：**只匹配模式（`REPLACE`、`YOUR_`、`YOUR-`、`your[-_]?api[-_]?key` 等），绝不按长度判**——`config.ts:213-219` 有意放行 `local`、`test` 等本地网关短密钥（GLM 提醒）。
- **验收**：占位符导入被拒且提示可操作；本地短密钥照常工作。

### P1-4 状态、账本与侧写回收

- **来源**：S `hooks/lib/state.js:397-445`（会话 7 天/留 50；旁文件 .corrupt/.tmp/残留锁 24h 回收）、`advisor-hook.js:954-964`（"保留最近若干、绝不删刚写的"）。
- **落点**：`state-ledger.ts` 新增 `Store.prune({maxAgeDays, maxAuditRowsPerSession, logMaxAgeDays})`：`BEGIN IMMEDIATE` 内删无活跃 lease 且超龄的 sessions 行（audit 行随删，`audit_original` 靠已验证的 CASCADE）；侧写 `*.jsonl`（state-ledger.ts:112-129，文件名为 digest(id) 无需反查）按 mtime 清理，先关 `this.logs` 中对应 fd；触发点 SessionStart（每日一次，`dataDir/gc.json` 记时间戳节流）+ MCP server 启动；异常只 `debug('store','prune_failed')` 不阻断。
- **前置**：sessions 表增 `updated_at`（用 `PRAGMA user_version` 做一次性迁移——当前库只有 `CREATE TABLE IF NOT EXISTS` 无版本号）。
- **背景**：off 模式也落盘且永不过期（README.md:136 已披露）——隐私与磁盘双债务。
- **验收**：构造超龄会话/侧写被清、活跃 lease 会话保留、最近 K 条 audit 保留；迁移只发生一次。

### P1-5 429/5xx 单次退避重试

- **来源**：S `hooks/lib/reviewer.js`（429/5xx 一次短退避且只吃剩余预算；共享同一 deadline）。
- **落点**：`consultation.ts` 的 `retryPlan()`（约 :91-119）加同档位单次重试（建议 1500ms），重试成功不计入 P0-2 熔断 streak。
- **验收**：模拟一次 429 后成功——不产生用户可见失败且 breaker.streak 不变。

### P1-6 CI 矩阵补课（不抽象 relay）

- **事实**：非 Windows 构建已回退 node 钩子（build.mjs:81,89）与 `relay.ts:145` 提前返回，但 `ci.yml:14` / `release.yml:19` 仅 `windows-latest`——回退路径从未被 CI 验证。
- **做法**：CI 加 ubuntu/macos 矩阵跑 typecheck+test；`widget/loader.ts:103-108` 的端口校验为 Windows 专用（【实测·评审】，主审未复核），标"仅侧栏可用"或在非 Windows 跳过加载。
- **明确不做**：Unix socket/C relay 抽象（负 ROI，见 §5）。

### P1-7 review 模式哨兵健壮化（与 P2-1 二选一或分步）

- **来源**：DS 发现；现有防伪测试 `test/transcript.test.ts:375` 必须继续通过。
- **最小改法**：放宽 prompts.ts:421 附近正则——允许**首行独立** `NO_CONCERNS`（忽略大小写/markdown/标点/单层围栏），其余文本不含实质性建议（复用 `SUBSTANTIVE_ADVICE_RE`，prompts.ts:249）时放行；"NO_CONCERNS. All verified." 不 block，"NO_CONCERNS but verify this." 仍 block。
- **彻底改法见 P2-1**。先补测试锁定 verbose 模型行为再动提示词。

### P2-1 review 输出结构化（severity 四级帧）

- **来源**：S `hooks/lib/reviewer.js:842-852`（输出契约 `{"severity":"none|nit|concern|blocker","note":"…"}`）+ :110-199 解析阶梯（normalizeFrame 枚举校验/码点截断 → 线性花括号配平扫描 → 有界 lenient 回退（≤64 起点 × 16K 跨度）→ 散文救回三守门：JSON 形状不救/过短不救/一律降 nit）。
- **落点**：`reviewSystemPrompt`（prompts.ts:84-111）改要求 JSON 帧（`NO_CONCERNS` 作兜底兼容）；新增 `parseReview(raw)`；review 类结果返回 `{severity, text}`，`audit.severity` 落账；**dispatch.ts 只在 `concern|blocker` 时 block，nit 只入账/作 proactive context，不拦停**——这是"小毛病不拦交付"的最终形态，也是 P0-1 的上游减负。
- **已裁决警告（两家一致）**：**不要**对现有行式 `Verdict:` 搬 S 的 take-last——本项目"矛盾降 unknown"更安全（顾问引用转录里的 "Verdict: stop" 会误覆盖真实判定）；take-last 只适用于 JSON 帧形态。
- **验收**：帧解析单测覆盖：整文 JSON/包裹文本取末帧/双帧对抗（注入帧在前真帧在后）/半截 JSON 不注入/散文救回降 nit；`test/transcript.test.ts:375` 语义不回退。

### P2-2 语义级去重规则（"已解决不重提、撤回要明示"）

- **来源**：St `templates/advisor.md:25`（第三段"对之前建议的跟进"：逐条采纳/有理由拒绝/遗漏，新证据推翻时明确撤回，不坚持旧建议）。
- **落点**：`prompts.ts` review 规则区（约 :102-110）加一条；配合 P0-1 后替代正文哈希环——哈希换措辞即绕过，语义跟进才是根上的去重。
- **验收**：提示词变更后跑既有 review 用例 + 新增"此前建议已修复"场景断言不重复拦截。

### P2-3 多次能力探针

- **来源**：S `hooks/lib/reviewer.js:650-840` `probeModel`：生产参数跑 N 次，给通过率/耗时分位/失败分类，并诚实标注"N=5 全过仍有约 45% 的 95% 失败率上界"（`1-0.05^(1/N)`），拒绝输出可用/不可用判决。
- **落点**：`src/mcp/actions.ts` 的 `test` 分支（约 :82-89）旁新增 `probe` 动作（app 工具 + 面板按钮），不改 `test` 现有语义。
- **验收**：5 次短请求返回成功率/p50/p95/失败分类与固定上界文案；不写会话账本原文。

### P2-4 单轮 Context-request（顾问自主补料，不做 tool-use 循环）

- **来源**：St `scripts/read-transcript.mjs:148-183`（分页、UTF-8 边界/代理对回退、页脚给 shellQuote 转义好的下页命令）；协议思想参考旧 survey §2.3 的 consult-llm `## Context request`（该仓库不在本批克隆内）。
- **裁决**：两家一致降级到 P2 且限定形态——本项目顾问是无工具的单轮 completion，照搬"顾问自己跑命令"不成立；实现为**单轮文本协议**：仅 `kind === 'tool'` 启用，输出允许单独一节 `## Context request`（JSON 行 `{"kind":"message_range"|"file",...}`）；`message_range` 从已读 Transcript 按 id 区间重取；`file` 仅限会话 cwd、扩展名白名单、64KB 上限；补料放新 user block，复用同一 signal 重发一次即终版；每轮 1 次、不递归、失败静默忽略。
- **验收**：请求解析/越界拒绝/单次上限/第二次结果为终版。

### P2-5 全局跨会话并发名额（若做 P0-3 的自动诊断则升 P1）

- **来源**：S `hooks/lib/state.js:356-373` `admitGlobalWorker`（"数+取"原子化；注释记录 limit=1 时 8 进程 8/8 开工的实测竞态）、`config.js:56` `maxGlobalWorkers=4`。
- **落点**：**不移植文件锁**——用现有 SQLite：新表 `leases(owner TEXT PRIMARY KEY, id, kind, until)`；`Store.admitGlobal()` 在 `BEGIN IMMEDIATE` 内先 `DELETE ... WHERE until < now` 再计数插入；与 `state.busy` 放同一事务；超限返回 `busy/global_busy`。默认上限 4。
- **背景**：本项目现只有会话级 busy lease，多会话 proactive/hybrid 可无上限并发付费调用。

## 5. 已否决方案（不要重新论证；推翻需新证据）

| 方案 | 来源 | 否决理由（裁决方） |
|---|---|---|
| 终审异步化（detached worker + 转录快照） | S `advisor-hook.js:935-997` | 插件承诺"交付前复核"，异步等于交付后才到；宿主异步钩子输出不得回流（§3.3）；S 的快照是为"每轮即删的临时转录"设计，本项目第一方读 SQLite 无此问题（两家一致 + 主审） |
| 中途巡检立即异步化 | S | 暂缓：默认 `midTurn` 关闭，痛点未实测；若将来做，形态为"PostToolUse 先同步序列化 → 不等待发起咨询 → 结果存状态 → 下一次 PostToolUse/UPS 的 additionalContext 送达"，终审仍同步权威（GLM） |
| 意见正文哈希去重环 | S `advisor-hook.js:343-353` | 换措辞即绕过；真问题被驳回一次后 20 轮内无法重提；被挤意见撤回哈希的机制复杂度不值（GLM 否、DS 有条件，最终采 GLM） |
| 文件哈希钉死的批准状态机 | J `advisor-hook.mjs:282-360` | 本项目终审是转录级审查非 diff 审查；按文件哈希需要钩子追踪编辑——而钩子只看得见 Write/Edit，Bash 改动静默不可见（正是 J/St 共有洞）；且 J 有"删文件过门"洞（`:354-356` `if (diskHash && ...)` 跳过空哈希）——若坚持要做必须先修这个洞（两家一致降级/否决） |
| jannotix 三道 PreToolUse deny 门禁 | J `:239-253` | 产品定位变化（顾问是建议、主模型保留决定权是本项目提示词的既定立场）；Bash 盲区照旧；"调用即解锁不看裁决"（`:302-310`）是反面教材 |
| 顾问 tool-use 循环 | — | 同步 Stop 下成倍放大等待；7 协议各实现一遍；破坏 advisory-only 边界（顾问获得执行面）；真实缺口由 P1-1/P2-4 覆盖（两家一致） |
| relay 跨平台抽象层 | — | 传输层已解耦（dispatch 不关心来源；node 脚本回退已存在于 build.mjs:89）；非 Windows 用户量未验证，维护每平台 launcher 是负 ROI；缺的只是 CI 验证（P1-6）（两家一致） |
| 状态层换文件锁协议 | S `state.js:257-354` | SQLite `BEGIN IMMEDIATE` + WAL + busy lease 更强；S 的锁协议是"无事务文件系统上的替代品"，需处理锁属主死亡/tmp 残留/尸文件（两家一致） |
| take-last 帧解析用于行式 Verdict | S `reviewer.js:160-168` | 行式 Verdict 的"矛盾降 unknown"更安全（转录注入的 "Verdict: stop" 会误覆盖）；仅 JSON 帧形态采用 take-last（两家一致） |
| 给 Bash 加 PreToolUse 拦截 | — | 脆弱、误报多、与用户已有的 secret-guard/mimosa 钩子重叠（GLM） |
| 用 PermissionRequest 做顾问提醒 / 用 block 做通知 | — | 越界打断 / 多付一轮模型（GLM） |
| 不吸收清单 | — | S 的单句 120 字输出提示词（与本项目三段式冲突，只取其解析器）；St 的"简报永不脱敏"（被其测试固化的行为，本项目 redact 全覆盖更优）；A 的 rollout 反查侧信道（本项目直读会话库是第一方路径，且 A 对宿主私有布局五重耦合静默退化）与未脱敏 debug 落盘（A `hooks.go:207-219` 每次全量落盘用户 prompt 原文；本项目 debug.ts:1-4 标识符-only 无此洞） |

## 6. 文档修正项（随实现一并落）

1. `README.md:127`："最多连续打回 3 次"补充机制归属（插件自建上限 + 宿主 `MAX_STOP_HOOK_CONTINUATIONS=3` 双层），实现 P0-1 后按实际值改写。
2. `docs/2026-12-16-optimization-survey.md` §3：按 §3.2 勘误表更新（或在文档头部加勘误指针指向本文件）。
3. `docs/TODO-followup.md`：GLM 报告 §4 的 v0.2.6 真机端到端检查复选框全部未勾【实测·评审】——实现后一并处理；其中"列表围栏劫持"等既有 P2 项与本路线图无冲突可并行。
4. `test/package.test.ts`：现有 :29-37 只断言 hooks.json 键存在，未与 `relay.ts:14-21` 的 events 集交叉校验（DS 发现）——补 manifest 一致性断言（参照 St 的做法：`plugins/advisor-mode/tests/advisor-hook.test.mjs:384-395` 有 matcher 必须覆盖脚本处理的每个工具的回归先例）。

## 7. 开放决策（需要所有者拍板，实现者不要擅自选）

1. **工具模式会话绑定是否放宽**（GLM 认定为本项目唯一架构级缺陷）：现状是即使宿主 payload 带 `_meta.session_id`，也必须有 PreToolUse 钩子写的 pending 行（`src/hooks/binding.ts:21-35`、`src/mcp/server.ts:101-109`）；钩子没跑时报"模型不可用"（consultation.ts:159-163 附近），误导排障方向。至少要做：报错文案改为"会话未绑定，PreToolUse 钩子未运行"。可选档：`_meta.session_id` 存在时直接当权威、跳过 pending 行——代价是失去一次性绑定防重放（`test/mcp.test.ts:209-210`）与问题摘要比对（binding.ts:12-16,27-30）；GLM 判断防重放可由"每次调用都是宿主发起"替代、摘要比对由统一脱敏兜底（consultation.ts 序列化后 redact），但明确说这是威胁模型决定。**背景事实**：ENVIRONMENT.md §4 记录子智能体会话不运行 PreToolUse 钩子【转述·评审引记录，未复核】。
2. **P0-1 上限取值**：插件自建上限 2（GLM 建议，留一次返工复核）还是 1（对齐 St）。
3. **P0-2 熔断作用域**：第一版仅 proactive/final（保守），还是连工具模式一起（工具模式已有三闸，叠加语义需定义）。
4. **P0-3 是否升级为自动咨询**：第一版只注入提示（零 API 成本）；自动诊断要为新 kind 定义独立限次/冷却并接 P2-5 名额。
5. **哨兵路线**：P1-7 最小改法先行，还是直接上 P2-1 JSON 帧（改提示词契约，测试面更大）。

## 8. 实现者的验证协议

1. 每项落地后：`npm run typecheck && npm test` 全绿；新增逻辑配正向 + 反向防误伤 + 边界用例（本项目测试惯例）。
2. 关键回归锚点（不得回退）：`test/transcript.test.ts:375`（NO_CONCERNS 防伪）；`test/mcp.test.ts:209-210`（一次性绑定——若拍板放宽绑定则改写并说明）；oversized truncation 的"keeps prompt cache stable"用例；`test/package.test.ts` 发行物断言。
3. 涉及 hook 协议形态的改动（P0-1/P0-3/P0-4）：先对照宿主源码快照 §3 列出的行为（续跑上限/非续跑不保存 additionalContext/fail-open/超时不压缩），Desktop 升级后复核快照是否过期。
4. 性能敏感点：P1-2 必须验证缓存前缀稳定；P1-4 的 prune 必须验证不删活跃 lease 会话；P0-2 熔断不得影响工具模式既有三闸语义。
5. 外部模型评分分歧备忘（供独立判断参考，不影响实现排序）：三方排名骨架一致（本项目与 S 同属第一梯队，St 第三，J、A 垫底）。GLM-5.4 给本项目 80.0 / S 79.5（等权下 S +2.1，称差距属噪声，主要扣分：Windows-only 构建测试发布、终审失败静默、无熔断）；DS flash max 给本项目 85.3 / S 80.8（明确第一，理由：B 维上下文工程独一档 + 触发覆盖最全，且指出 S 的提示词侧无注入防线、转录零内容脱敏）。两者对本项目 C/F 维是否被低估方向相反，但对 §4 全部 P0 项的必要性判断一致。

## 9. 附录：本路线图未逐行复核、实现前建议顺手确认的转述点

以下位置来自评审/子代理报告，主审未亲自读过该行（或仅抽查相邻逻辑），实现触碰时先实读：

- `prompts.ts` verdict 解析器完整边界（:273-411 区间内各 Pass 的容错次序）。
- `widget/loader.ts:103-108`（Windows-only 端口校验）、`widget/extension.ts:240-274`（paint）、`src/ui/contract.ts:5-26`（View）。
- `provider-client.ts:73-129`（单轮 messages 构造；其 :102-112 cache_control 已实测）。
- `transcript-reader.ts:65-84,88-145,548-615`（SQLite 读取/probe/工具结果投影）。
- 源码快照 `core/src/tool/executor/call-runner.ts:679-708`（失败路由到 PostToolUseFailure）。
- S 仓库 `hooks/lib/reviewer.js` 的 429/5xx 退避精确行（:398-412 或 :510-528，行号漂移）。
- ENVIRONMENT.md §4"子智能体会话不运行 PreToolUse 钩子"。

~~`consultation.ts` 终审 steps 清零的精确行~~ **已定案：:212**（2026-12-16 二次审计实测；survey §3 与 DS 引用的 :176 为旧版行号）。

## 10. 自审计记录（2026-12-16 二次核验）

文档成稿后，主审按会话记录对全文引用做了一轮幻觉/漂移审计，分三批共核验约 30 处引用，**未发现内容性幻觉**；发现并已修正的问题：①§3 原文"以下五条"实列六条（已改）；②§9 所列 steps 清零行号漂移已定案为 `consultation.ts:212`（survey/DS 的 :176 系旧版行号）；③§2.3 第 5 条"无 DELETE/VACUUM/过期逻辑"的 grep 当时未实际执行，审计中补跑（`state-ledger.ts` 内 `DELETE FROM`/`VACUUM`/`PRAGMA user_version` 均无命中），断言成立、标签自此为真。

二批核验新增【实测·主审】的引用（原文均与文档表述一致）：`prompts.ts:127`（`NO_REVIEW_CLAIM`）与 `:197-201`（`toolFallback` 追加）；`state-ledger.ts:205-216`（`atomic` BEGIN IMMEDIATE）、`:245`（`summary`）；`consultation.ts:159-163`（`unavailable()`）；`binding.ts:21-35`（pending 行消费，`pending.length !== 1` 即失败）；`src/mcp/server.ts:101-109`（绑定失败回 `unavailable().text`）；`transcript-reader.ts:16`（MAX_HISTORY）；`test/transcript.test.ts:375`（NO_CONCERNS but verify this 防伪）；`test/package.test.ts:29-40`（hooks.json 六键 deepEqual + :38 matcher 断言）；`test/mcp.test.ts:209`（`toolFallback('model_unavailable','missing_key')`）；`config.ts:60`（timeoutMs 180000）、`:213-219`（`MIN_REDACTED_SECRET_LENGTH=8` 及本地短密钥注释原文）、`:86-121`（`select()` 的 changed/revokeReview 分支，P0-2 清 halt 接入点）；`provider-client.ts:165-170`（401/403/404 与网关码→unavailable）、`:102-112`（cache_control 断点，注释原文"never infer one from the changing closing note"，与 P1-2 的 trailer 裁决互证）；源码快照 `contracts/src/hooks/index.ts:7-16`（七事件枚举含 PermissionRequest）。S 仓库：`advisor-hook.js:243-247`（`isStopHookActive` 双拼写强转）、`:877-882`（标志为真早退）、`:752-759,800-803`（恢复/停机一次性 UPS 告知原文）、`:584-586,804-808`（滑窗 WIN_SIZE=10/WIN_MIN=8/WIN_RATE=0.5 与告警）、`state.js:397-412`（prune 7d/50 + 侧写 24h + hasFreshWrLock 保护）、`:452-457,472-478`（白名单与 bumpDrop）、`reviewer.js:842-852`（severity JSON 契约 + 120 字 note + advisory-only 框架原文）、`:650-669`（probeModel 45% 上界与生产参数注释）、`config.js:56`（maxGlobalWorkers=4）。St 仓库：`templates/advisor.md:21-27`（三段式，第三段跟进/撤回原文）。本项目 `docs/TODO-followup.md:50-52`（三处 `- [ ]` 未勾复选框）。

仍维持【转述】或【实测·评审】未经主审直读的引用，已全部收敛到 §9 清单。

——完——
