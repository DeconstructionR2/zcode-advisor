# 三轮独立复验待办清单与重构方案（2026-12-23）

> **当前基线**：基于 `main` @ `da10583` 演进至版本 `0.3.0`；前置记录见 [Phase 1](./2026-12-23-phase1-fixes.md)、[Phase 2](./2026-12-23-phase2-storage-resilience.md)、[Phase 3](./2026-12-23-phase3-context-concurrency.md) 与 [D1 裁决与前两轮复核记录](./2026-12-23-decisions-and-d1-subagent.md)。
> **最新状态（2026-12-23 收口）**：本清单 **P0–P2 全部施工项**及后续外部三模型独立审计（GLM-5.4 / Kimi3.2-Flash / GLM-5.3-Flash）指出的 **16 项成立缺陷（1 High / 7 Medium / 8 Low）**均已修复落地，并经只读安全复验子代理多轮对抗复检；14 项核心安全/包络/回溯/PEM/冷却变异体全杀，`diffSpans`（16,000 标记）降至 3.8 ms，13,000 短 token 密文补料在 70 ms 内完成。
> **本地确定性门禁**：`npm run typecheck`、`npm run build`、Node `26.3.0` 与 Node `22.24.0`（`--test-concurrency=1`）全量测试均通过（**355 tests / 346 pass / 0 fail / 9 skipped**，跳过项均为 Linux 下的 Windows 专属用例）。
> **使用说明**：本清单全部代码阻塞项与复核残余均已并入 `v0.3.0`；真机桌面端与 Windows 跨平台手工验收项继续在 [roadmap.md §3.3](./roadmap.md#33-真实-zcode-desktop-与真实供应商端到端验收) 跟踪。

---

## 1. 二轮 15 项问题在三轮复验后的真实状态

| 原编号 | 议题 | 三轮复验状态 | 说明与剩余缺口 |
|---|---|---|---|
| **P2** | 多 text 块跨块密钥泄露 | **已闭环（已重写并定向复验 `APPROVED`）** | 废除 `redactMessageTextBlocks` 相等早退、`byIndex` 回退与 `role === 'tool'` 特判；在 `redact.ts`/`config.ts`/`transcript-serializer.ts` 落地原生跨块区间投影（`redactParts` + `redactMessageSlots`），覆盖 `user`/`assistant`/`tool` 及夹图跨槽、保留相对顺序与 `preservesRuntime`，并修复定向复验查出的跨块引号窃取、引号状态污染、`stopsCrossChunkExtension` 误停/过吞、512 字符单调回退窗口与 O(N) 线性扫描 |
| **P1** | `file` 补料脱敏覆盖缺口 | **已闭环** | 非黑名单文件中的 `private_key`/PEM/`client_secret` 等已脱敏；`> 256 KiB` 补读窗口扩大至 `MAX_PEM_SPAN + 1024`（33 KiB）+ 32 KiB 行首回溯并复用 `diffSpans` 消除 JSON 引号标记漂移；收紧 `CONFIG_BARE_TOKEN_RE`（保留中文、URL、`${{}}`，覆盖冒号分隔 bare token）；敏感文件名黑名单支持空格/复数、`tokens.*`/`auth.*`/`id_dsa` 并区分配置与源码文件 |
| **P3** | M5 包络测试假阳性 | **已闭环** | 4 个包络缩水变异体（`worstId1`/`maxRanges1`/`emptyRanges`/`maxIdCap64`）结合单调性断言全杀变红 |
| **Med #1** | v2 迁移遇坏 JSON 崩库 | **已闭环** | `json_valid(s.state)` 实测拦住损坏 JSON 与非对象 JSON 行 |
| **Med #2** | H1 字节偏移漂移 | **已闭环** | `<= 256 KiB` 与 `> 256 KiB` 路径统一走 `diffSpans`（仅从 `cleanText` 切片），兼容 `"[REDACTED]"` 与 `"Bearer [REDACTED]"`，零漂移、零泄露、零半截占位符 |
| **Med #3** | `worstCoverage` 假 `overflow` | **已闭环** | `select()` 区分 `completeCoverage` 快速路径并按实际最大可能空隙数（无中途钉住用户且 `task <= 0` 时为 1）构造 `worstRanges`；`serialize()` 最终 `overflow` 按实际渲染 `system` + `blocks` 成本与 `limit` 严格重算，根治 8 条 1KB 长 ID 假报且保持零溢出与 M5 4 变异全杀 |
| **Med #4** | 存活变异与测试空转 | **已闭环** | H1 `[namedStart+4, 40]` 已补齐 `slice(4, 16)` / `slice(12, 24)` 断言，10 项核心安全/包络变异体全杀 |
| **8 项 Low** | 低危与文档同步 | **已闭环** | `splitPreservingIndent` 保留首行 4 空格缩进，L5 注释已改 `on unomitted inputs`，中英文 README 与路线图同步 |

---

## 2. P2 屡修屡漏的根因与重构硬约束

P2 在前两轮叠补丁后仍出现 3 个复证变体，根本原因在于实现范式本身存在结构性死穴：

1. **启发式早退死穴**：`redactMessageTextBlocks` 拿 `join('\n')` 与 `join('')` 跑 `redact` 再与 `perBlock` 比较是否相等来决定是否早退返回 `byIndex`——当 `join('')` 把前块字母数字尾粘到 `ghp_` / `sk-proj` / `api_key` 前破坏左词边界、同时 `join('\n')` 又把密钥拦腰截断时，两者恰好都退回等于 `perBlock`，于是把未脱敏片段原样放行。
2. **漏掉 `role === 'tool'`**：`toolResult()` 会把 `tool_response` 数组首串放 `result.output`、后续字符串拆成多个独立 `text` 块，而序列化器显式跳过 `role === 'tool'` 的联合脱敏，导致已配置密钥与 RSA-2048 PEM 私钥（可完整还原原始 DER，SHA-256 一致）跨块外发。
3. **`merged` 乱序与错误转义**：一旦进入 `merged`，把整条消息所有 `text` 块塞进第一个 text 槽位，把原本位于图片或 `reasoning` 之后的文本前移，并硬编码 `quote(merged, false)` 导致合法 `<advisor-review>`/`<advice>` 包装被转义。

### 必须遵守的 5 条设计硬约束（禁止再叠启发式早退）

1. **彻底废除「比较相等就早退」与 `role === 'tool'` 特判**：删除 `byIndex` 原始块回退和 `role === 'tool' ? {} : ...` 分支，保证任何路径输出的内容都经过统一脱敏管道。
2. **按「连续文本段」就地处理，绝不跨非文本块合并**：同一消息内仅合并相邻文本段（`tool` 角色将 `result.output` 与紧随其后的同源 `text` 块视为同一连续文本段），遇 `image` / `reasoning` / `call` 等非文本块立即断开；每段留在原槽位渲染，不打乱相对顺序，并正常透传 `preservesRuntime`。
3. **脱敏本身原生支持段内跨换行匹配（不再靠 `join('')` 硬拼）**：段内文本用 `\n` 连接（天然保住 `knownSecret` 与 `CREDENTIAL_KEYS` 左词边界），同时让精确配置密钥、`knownSecret`、字段名/值与 PEM 规则兼容段内换行（如基于去换行索引映射在紧凑串上匹配并映射回脱敏区间，类似已验证零漂移的 `extractRedactedRawSlice`，但绝不回退原始明文）；严格遵守「整段 `redact` → `quote` → 按预算裁剪」。
4. **三条渲染路径共用同一脱敏实现**：`formatMessageLines`、`formatPinnedUserLines` 与 `message_range` 补料统一走该段级脱敏渲染函数（补料末尾 `redact` 仅作纵深防御，不作主防线）。
5. **出站级双判据测试 + 变异验证**：覆盖 4 类秘密 × 多种拆分与粘连布局，同时校验出站最终文本 `includes(secret) === false` 及**去掉空白与 `[image omitted]` 标记后不可拼回完整密钥/私钥 DER**，并确保删掉任意段脱敏调用必导致测试变红。

---

## 3. 待办施工清单（按优先级）

### P0｜必做阻塞项：结构性重写 P2 跨块脱敏（已完成）

涉及文件：`src/core/transcript-serializer.ts`、`src/core/redact.ts`、`src/core/config.ts`、`src/core/consultation.ts`、`src/core/context-request.ts`、`test/transcript.test.ts`

- [x] 移除 `src/core/transcript-serializer.ts` 中 `redactMessageTextBlocks` 的相等早退、`byIndex` 回退与 `role === 'tool'` 特判。
- [x] 实现按「连续文本段」与夹图跨槽的原位区间投影脱敏渲染（`redactMessageSlots` + `redactParts`）：
  - `tool` 角色将 `result.output` 与紧邻的同源 `text` 块纳入同一脱敏组（夹图跨槽原位投影不搬移文本）；
  - 遇 `reasoning` / `call` / 新 `result` 断开，各块留在原槽位渲染，保留正常换行与相对顺序；
  - 正常传递 `preservesRuntime`，不破坏合法 `<advisor-review>` / `<advice>` / `<system-reminder>` 包装。
- [x] 在段级脱敏中同时基于 `\n` 视图与显式块边界 `compactText` 视图收集并合并区间（覆盖已配置密钥、`ghp_`/`sk-proj`/JWT/`AKIA` 等 `knownSecret`、跨块拆开的字段名/Base64/冒号凭据/Bearer/Digest/userinfo 与多行/跨块 RSA PEM 私钥），支持 `redactor(store)` 原生 `.redactParts` 与自定义回调零明文回退兜底。
- [x] 统一 `formatMessageLines`、`formatPinnedUserLines` 与 `context-request.ts` 的 `message_range` 补料共用该脱敏实现。
- [x] 补齐出站级回归测试与 5,000 块线性性能测试（覆盖普通渲染、全量 `serialize`、超预算钉住裁剪、`message_range` 补料、`consultation.ts` 二次 `clean`、H1–H4 / M1 / M3 / NH1–NH4 / NM1 全部对抗用例，及去空白/`[image omitted]`/`[image #N]` 后 DER 与密钥不可复原双重断言）。

### P1｜强烈建议同批收尾：2 项剩余中危（已完成）

- [x] **根治残留假 `overflow`**（`src/core/transcript-serializer.ts`、`test/transcript.test.ts`）：
  - `worstCoverage` 仅用于预选留余量，并新增 `completeCoverage` 快速路径；无中途钉住用户且 `task <= 0` 时最大空隙数严格收窄为 `1`；
  - 最终 `overflow` 在 `serialize()` 组装真实 `system` + `blocks`（含真实 `closing()`）后按 `actualCost > limit` 严格重算；
  - 补齐 8 条 ~1KB 长 ID 短正文/中正文消息回归测试与 M5 单调性断言，4 项包络缩水变异体全杀且零溢出不变量成立。
- [x] **大文件（`> 256 KiB`）补读窗口对齐**（`src/core/context-request.ts`、`src/core/redact.ts`、`test/transcript.test.ts`）：
  - `REDACT_PAD_BYTES` 扩大至 `MAX_PEM_SPAN + 1024`（33 KiB）并支持最多 32 KiB 向前行首回溯；`extractRedactedRawSlice` 复用 `diffSpans` 修复 JSON 引号标记偏移漂移；
  - 补齐 `> 256 KiB` 文件中 `> 12 KiB` 单行凭据、多行 PEM、32 KiB 极限长度 PEM 尾部与 10 KiB JSON 属性漂移回归测试。

### P2｜顺带清理：低危边界与测试/注释小尾巴（已完成）

- [x] **收紧配置文件裸 `token` 规则防误伤**（`src/core/context-request.ts`、`test/transcript.test.ts`）：`CONFIG_BARE_TOKEN_RE` 裸值限定为 ASCII 凭据字符类（含 `:` 覆盖 Telegram 等冒号分隔令牌，排除 `http://`/`https://` URL），避免误抹 `.txt` 中文整句与 `${{ ... }}` 模板表达式，已补正反用例。
- [x] **微调敏感文件名黑名单与首行缩进清理**（`src/core/context-request.ts`、`test/transcript.test.ts`）：黑名单支持空格分隔符、复数 `service-accounts`、`tokens.*`/`auth.*`/`id_dsa`，并将 `credential`/`secret`/`vault` 收窄至配置与数据文件（放行 `src/core/credential.ts` 等源码且读出仍走全量脱敏）；`splitPreservingIndent` 仅去首尾空行，保留首行 4 空格代码块缩进。
- [x] **修正测试盲区与注释措辞**（`test/transcript.test.ts`）：
  - 修正 H1 `[namedStart+4, 40]` 断言，补齐 `namedSecretBody.slice(4, 16)` / `slice(12, 24)` 校验；
  - 将 L5 英文注释 `on unclipped inputs` 改为 `on unomitted inputs`。

### P3｜改完后的收尾门禁、复验与发版前验收

- [x] **本地确定性门禁**：已执行 `npm run typecheck`（0 错误）、`npm run build`（成功）、Node `26.3.0` 与 Node `22.24.0`（`--test-concurrency=1`）全量测试，均为 **355 tests / 346 pass / 0 fail / 9 skipped**；14 项定向变异全杀。
- [x] **外部三模型审计 16 项修复（H1 / M1–M7 / L1–L8）**：
  - **H1（高危）**：`readSafeFileSlice` 对 `>256 KiB` 文件强制校验行首锚定，无行首超长单行（>65 KiB）与无头多行 PEM 内部（含 56/140 KiB、超宽行、前跳 1–3 行未闭 PEM、256 KiB 回溯封顶）均 fail-closed 拒读；`END` 之后代码仍正常可读。
  - **M1（中危）**：`collectPemSpans` 改为无 32 KiB 截断悬崖的 O(N) 线性扫描（支持 53 KB+ 闭合/未闭合、RFC 1421、JSON 转义 `\n` 与紧凑跨块 PEM），不留明文 DER 尾部也不吞后续正常代码/散文。
  - **M2 & L1（中/低危）**：`diffSpans` 缓存标记位置消除 `[media omitted]` 二次扫描（16,000 标记从 ~1,200 ms 降至 ~3.8 ms；260 KB 密文补料线性完成），并合并相邻替换标记消除零长 span。
  - **M3（中危·低生产可达面）**：`redactParts` 自定义回调的换行视图严格按 `afterBreak` 图像屏障分组（绝不跨图以 `\n` 拼接），跨图仅做相邻组对/全串紧凑防拼回检查，且 `applySpansToParts` 仅在起始槽位输出一次替换标记（不跨图重复吐标记、不卷入独立中间组），并递归复扫被贪婪前置内置区间遮蔽的内层切片。
  - **M4 / M5 / M6 / M7（契约中危）**：`toolSystemPrompt` 补齐 1–3 条上限、可选参数与白名单约束；`hasContextRequestHeading` 改为对任何缺少正式 `1. Requirements`/`2. Risks` 建议节的围栏外 `## Context request`（无论是否夹杂 `Verdict:` 行或过渡附言）统一按 `withheld` 拦截；二轮重复补料改为独立 `context_request_recursive` 文案；收紧 `isPlaceholderKey` 修复 `your-local`/`ab-replace-cd`/`my-your-key` 误杀并覆盖 `YOUR API KEY`/`change me`/`api-key-here`。
  - **L2–L8（低危与文档）**：`truncateSurrogateSafe` 对非有限数 fail-closed；`context-request.ts` 改用 CommonMark 围栏字符与长度匹配；`collectNamedSpans` 支持 YAML 列表项（含引述认证方案与跨块键名）保留 `- ` 并脱敏真值；补实冷却原因切换测试并击杀 `prevReason === reason` 变异；收紧提示词/兜底/`global_busy` 断言；修正 `roadmap.md` §1 与 `README.en.md` 节流范围描述。
- [x] **轻量定向复验**：已由只读安全复验子代理对 P0–P2 改动范围执行对抗性复验（首轮发现并修复 11 项、二轮发现并修复 6 项边界，终轮裁定 **`APPROVED`**）。
- [ ] **发版前真机与跨平台验收**（详见 [roadmap.md §3.3](./roadmap.md#33-真实-zcode-desktop-与真实供应商端到端验收)）：
  - 真实 ZCode Desktop 端到端链路（含子智能体真实 `_meta`、`db.sqlite` 落库时序、真实外部供应商补料往返）；
  - Windows 实机跑通 9 项跳过用例及原生 `relay.exe` 链路。
- [x] **整理提交**：已整理并入 `v0.3.0` 发布分支。

---

## 4. 验证边界备忘

- 截至 2026-12-23，全部三轮测试与复核均在 Linux 本机使用本地 SQLite 与假 `send` 桩执行，**真实 ZCode Desktop 桌面端与 Windows 实机端到端尚未验收**。
- `B3-2`（review 严重度分级 JSON 帧）已由所有者通过决策 `D4` 暂缓观察，不在本清单实施范围内。
