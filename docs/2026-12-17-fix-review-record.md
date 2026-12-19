# 2026-12-17 审计修复与交叉评审记录

本文记录 `docs/2026-12-17-full-audit.md` 审计结论在跨模型修复工作流中的执行结果、验证证据与停止时的遗留项。审计报告本身保持原样，未因修复结果改写。

## 总体结论

- 审计报告的 10 项发现（2 项 P0、3 项 P1、3 项 P2、2 项 P3）已完成代码修复并补充回归测试。
- 本地最终门禁（typecheck、build、test）通过：325 项测试，316 通过，9 项仅 Windows 用例跳过，0 失败。
- 第二轮交叉评审因额度停止在第 5 轮，未完成最终独立复核；停止快照可见 11 项低风险或未确认项，另有 14 份评审报告未展开，因此本次只能视为阶段完成，不能视为最终全量签核。
- 工作区附带此前未提交的 Linux 64 位支持改动，随本批次一并提交。

## 工作流运行记录

工作流采用自定义草稿 `.zcode/workflow-drafts/fix-verify-review-cross-model.dwf.ts`：修复实现者使用 `deepseek/deepseek-flash$max`，评审与最终独立复核使用 `account:bigmodel-individual-coding-plan/GLM-5.4$max`。每轮依次执行修复、确定性门禁（typecheck、build、test）与只读评审。

| 运行 | 状态 | 轮次 | 结果 |
| --- | --- | --- | --- |
| `dwfrun-3c118e7e-6239-4399-9fac-dcb06ce457e4` | 已完成，评审未通过（`approved: false`） | 2 轮 | 10 项审计发现全部实现修复，门禁通过 314 项测试；最终独立复核指出 1 项中等回归：`record()` 的 `redactMedia` 与 `preservedMedia` 未保留 sidecar 重放中的部分图片，包括 JSON 字符串形式的 `base64` 键，以及对象形式 `data` 键中的 data URL。 |
| `dwfrun-ca597879-f961-4bed-b956-fb52595cf069` | 用户因额度原因主动停止 | 已完成 4 轮，第 5 轮中止 | 门禁与 GLM 评审已完成 4 轮，尚未进入最终独立复核；停止快照显示 171/172 步已结算，累计 25 份评审发现报告，其中 11 份在停止预览中可见，14 份未展开。首轮指出的 sidecar 图片重放回归已修复并补充回归测试。按用户要求未恢复、未修改、未重建该工作流。 |

## 审计发现修复对照

| 审计发现 | 状态 | 主要改动 |
| --- | --- | --- |
| P0：结构化工具输出中的复合/带前缀凭据键泄漏进顾问提示词与侧写日志 | 已修复 | `src/core/redact.ts` 增加凭据键识别与复合键、容器结构处理；`src/core/transcript-reader.ts`、`src/hooks/dispatch.ts` 共用严格的键判定与脱敏路径。 |
| P0：sidecar JSONL 的结构化 `tool_input` / `tool_response` 凭据字段明文落盘 | 已修复 | `src/hooks/dispatch.ts` 用能保留图片的结构化清洗器替换通用 JSON replacer；`src/core/config.ts` 的共享 redactor 统一执行媒体与凭据脱敏。 |
| P1：共享 redactor 漏掉 base64 媒体 URL | 已修复 | `redactMedia` 接入共享 redactor、reader 文本清洗与 dispatch sanitizer；覆盖长 base64 与折行 payload。 |
| P1：hybrid 工具咨询失败清空未审步骤并跳过 Stop 终审 | 已修复 | `src/core/consultation.ts` 仅在取消或未评审且未中断的 tool 咨询时返还预留步骤/压缩标记；`finalDue` 统一终审条件。 |
| P1：合成用户消息无条件保留运行时标签，可伪造 `<advisor-review>` / `<advice>` | 已修复 | `src/core/transcript-serializer.ts` 仅对真实评审包装的合成消息保留外层标签，并对引用内容做边界保护。 |
| P2：仅压缩而无工具步的回合 Stop 不触发终审 | 已修复 | `finalDue(state)` 包含 `compacted`，Stop 路径统一使用该判断。 |
| P2：图片预算按最新优先分配，第 13 张截图改写最老消息并击穿 Prompt Cache 前缀 | 已修复 | `src/core/artifact-loader.ts`、`src/core/transcript-reader.ts` 改为稳定前缀分配：保留旧前缀槽位，新图优先填补失败或空余槽位。 |
| P2：超预算滑动窗口的 `[omitted N messages]` 计数逐条变化 | 已修复 | `src/core/transcript-serializer.ts` 对省略计数做滞回量化，减少前缀抖动。 |
| P3：缩进的 4 空格/Tab 代码围栏吞掉后续顶层 Verdict | 已修复 | `src/core/prompts.ts` 区分缩进围栏与顶层围栏，保留顶层 Verdict 解析并提供边界测试。 |
| P3：Linux CLI 与 Windows relay 的 hook 输入校验不一致 | 已修复 | `src/hooks/events.ts` 抽出共享 `parseEvent` 字段校验，`src/hooks/relay.ts` 与 `src/hooks/cli.ts` 复用。 |

## 第二轮补充修复与停止时遗留项

第二轮针对首轮复核回归和后续评审发现继续补强：

- sidecar 重放保留 JSON 字符串与对象形式的图片字段，修复 `record()` 回归。
- `src/core/transcript-reader.ts` 对未落入布局遍历预算的隐藏图片 JSON 做结构化脱敏，同时保留原始 JSON 文本。
- `src/hooks/dispatch.ts` 扩展媒体载荷边界识别、嵌套对象/数组清洗与递归栈保护。
- 新增对应回归测试，覆盖 media data URL 单遍替换、长行折行、隐藏二进制字段、凭据转义、合成标签与缩进围栏。

停止快照中仍可见的低风险或未确认项（尚未完成最终独立复核）：

1. `canonicalImage` 对 MIME 覆盖结果与声明 MIME 不一致的处理仍可能有边界偏差。
2. `wrappedPayloadEnd` 在极长纯 base64 下一行、短折行尾部等边界上仍可能过吞或漏吞。
3. `sanitizeText` 将未使用的 data URL 叶子节点转为嵌套图片对象时仍可能保留 base64。
4. `sanitizePlain` 在约 8000 层深递归输入下仍可能触发 `RangeError`。
5. `jsonBinary` 对双重编码长二进制字段的识别仍有缺口；`jsonBinaries` 对象形式 blob 仍可能保留。
6. reader 的媒体识别仍主要依赖已知键名路径。
7. 极小窗口 `keptTail=1` 的滞回边界与引号内逗号 data URL 仍需复核。
8. slot 的 `!== undefined` 判断与 reader 的 `??` 对 `null` 的语义差异仍待统一。
9. `mediaHit` 指令优先级相关边界仍未确认。
10. 停止快照中另有 14 份评审报告未展开，不能视为已覆盖。

## 验证结果

- `npm run typecheck`：通过。
- `npm run build`：通过。
- `npm test`（Node v26.3.0，Linux x64）：`325` 项测试，`316` 通过，`9` 跳过（Windows 限定用例），`0` 失败，退出码 `0`。
- 审计基线为 `299` 项测试（`290` 通过、`9` 跳过）；首轮门禁后为 `314` 项，四轮修复后为 `325` 项。
- 工作区同时包含此前未提交的 Linux 64 位支持改动与本次审计修复；提交时将作为同一批次一并入库。

## 后续建议

- 额度恢复后，从停止点重新发起针对剩余低风险/未确认项与未展开的 14 份报告的独立复核；不要直接把本轮停止快照当作全量通过。
- 在 Windows 环境运行完整测试，覆盖当前 Linux 主机跳过的 9 项用例。
- Linux 桌面侧栏 9335 冷启动路径仍需在真实 ZCode Desktop 环境补一次端到端验证。

## 推送后 CI 发现与补修（2026-12-17）

- 批次以 `258dfc8` 推送后触发 CI run 49981319234，`test-linux-x64` 与 `test-win-x64`（均 Node 22）同挂一个用例：`sidecar media sanitization matches live reader decisions and keeps only decodable payloads`（`test/hooks.test.ts:3214`），其余 315 通过、9 跳过；本地开发机（Node v26.3.0）当时全绿，属运行时版本差异掩盖。
- 根因：该用例以 8000 层嵌套 `tool_input` 验证「深输入不得使 `record()` 失败或丢行」。二轮加固已把 `sanitizePlain` 改为迭代式，但清洗结果原样保留全深嵌套，`record()` 末尾的原生 `JSON.stringify` 在 Node 22 的 V8 上仍抛 `RangeError: Maximum call stack size exceeded`。这是「停止时遗留项」第 4 条的另一半——遗留记录只覆盖清洗器本身，序列化半段（stringify/parse）当时未被覆盖。推断（未经旧版本实测，旧树中尚无该测试）：该缺陷在批次推送前的 Node 22 环境同样存在——二轮加固前的清洗器为递归实现，同深度同样会爆栈；本批次新增的回归测试将其暴露到 CI。
- 复现：nvm 安装 Node v22.24.0 本地实测 `test/hooks.test.ts` 91/92，仅该用例失败，与 CI 同因同位。
- 修复（经用户确认）：`sanitizePlain` 迭代循环加入深度计数，容器嵌套达 200 层即以 `[depth omitted]` 截断子树。`sanitizeMedia` 递归超 64 层即委托 `sanitizePlain`，`sanitizeText` 结构化媒体比较亦复用其输出，因此 `record()` 与 `sanitizeText` 两处 `JSON.stringify` 及回放侧 `JSON.parse` 的嵌套深度全部有界；合法载荷（远浅于 200 层）输出逐字节不变。
- 验证：Node v22.24.0 与 v26.3.0 双版本全量门禁通过——typecheck 0 错、build 通过、`npm test` 双版本均为 325 项 / 316 通过 / 9 跳过 / 0 失败。
- 遗留清单第 4 条就此关闭。CI 复跑 run 49982493627 已出结论 success，main 转绿。

后续独立复核的交接入口见 `docs/2026-12-17-review-resume-brief.md`。

## 2026-12-19 独立复核与根因修复补录

- 在 Windows x64（Node `v22.24.0`）补跑全量门禁，此前 Linux 跳过的 9 项 Windows 限定用例全部通过（基线 325 项 / 312 通过 / 13 Linux-POSIX 跳过 / 0 失败）。
- 更正上一节第 77 行的不实表述：此前 `sanitizeText` 末尾仍对未封顶的 `parsed` 调用 `JSON.stringify(parsed)`，在 Node 22 上深度 ≥ 2500 的含截图 JSON 字符串仍会触发 `RangeError` 并静默丢弃截图（`liveImgs=1, replayImgs=0`）。现改为基于 `SanitizeState` 的变更标记，彻底移除 `JSON.stringify(parsed)`。
- Linux 支持一致性修复：`widget/loader.ts` 的 `renderer()` 放宽 Linux 目录名约束（与 Windows 对齐，仍保留 macOS `.app` 严格校验）；`widget/standalone.ts` 的 `trustedInstall` 复用 `validInstall()`（不影响 PowerShell 路径校验）；补充 `.gitattributes` 锁定 `*.sh` LF / `*.cmd` CRLF、`widget/start-advisor.sh` 支持自身软链解析、`scripts/build.mjs` 在非 Windows 下显式 `chmodSync(0o755)`；同步澄清 `README.md` / `README.en.md` 冷启动查找路径。
- 媒体脱敏与 sidecar 对齐修复：`src/core/redact.ts` 修复 `dataUrlParam` 引号内逗号/转义逗号、`wrapSignal`/`wrappedPayloadEnd` 边界，并以线性时间 `redactJsonBinary`/`redactEscapedJsonBinary` 覆盖折行短 base64 与末尾反斜杠边界；`src/core/transcript-reader.ts` 为 `binaryValue`、`serialized()` 与 `redactHiddenImageJson` 补充 `mime`/`media_type` 识别与折行 base64 检测；`src/hooks/dispatch.ts` 对齐 `depth <= 16` 与 `remaining = 4096` 预算、修复 `rawCarrier` 未校验 `slot`/可解码性、`binaryKey`/image-like `data` 漏脱敏、`stdoutMedia` 幽灵图复活、`type:'text'`+`content`+`text:dataUrl` 丢图及 `tool_input` 未开启二进制脱敏。
- 补充 `sanitizePlain` 200 层边界断言及上述全部回归用例。
- 最终双平台门禁（Node v22.24.0）：Windows x64 通过（typecheck、build、329 项 / 316 通过 / 13 跳过 / 0 失败）；WSL2 Ubuntu Linux x64 隔离环境通过（typecheck、build、329 项 / 320 通过 / 9 跳过 / 0 失败；dist/marketplace/dist/start-advisor.sh 权限 755 且纯 LF）。
