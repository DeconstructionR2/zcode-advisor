# zcode-advisor 架构评估与性能优化建议（2026-12-27）

> **评估基线**：仓库 `main` @ `9bcce1b`（v0.3.0）叠加 2026-12-27 工程面调优工作区状态（交接记录已于 2026-12-31 清理，原文见 git 提交 `ec310d4` 中的 `docs/2026-12-27-engineering-tuning-handoff.md`），并已按 2026-12-27 本机实测与三轮交叉复核结果校准。
> **定位**：本文记录架构体检、评分与提速路线判断，供后续排期参考；仓库唯一权威待办与裁决总账仍为 [roadmap.md](./roadmap.md)，本文中的建议在未获拍板前不视为已立项任务。
> **证据标签**：**【源码直读】**（直接核对当前源码与结构）、**【实测】**（本机门禁、构建或基准脚本直接观测）、**【上限估计】**（基于非生产桩实现测得的理论上限）、**【静态推断】**（基于调用路径与运行时机制推导，尚未在目标宿主/平台做实机基准测量）。

---

## 1. 系统规模与架构全貌

【源码直读】【实测】当前生产代码规模约 **14.1k 行**（精确 **14,128 行**：`src/` + `widget/` + 276 行 freestanding C + 构建/门禁脚本，51 个文件；含测试共 30,769 行），仅保留 **4 个运行时 npm 依赖**（`@modelcontextprotocol/ext-apps`、`@modelcontextprotocol/sdk`、`ipaddr.js`、`zod`），零前端框架、零 ORM，直接依托 Node 内置 `node:sqlite` 与原生 `http`/`https`/`tls`/`dns`。

| 层级 | 目录 / 核心文件 | 职责边界 |
|---|---|---|
| 领域引擎 | `src/core/`（**9,056 行**，18 文件） | 转录读取与序列化、跨块凭据/媒体脱敏、7 协议适配与 SSRF 加固网络层、SQLite WAL 状态与审计账本、单轮 `Context request` 补料、咨询状态机 |
| 钩子与绑定 | `src/hooks/`（**1,244 行**，6 文件） + `native/relay.c`（276 行） | 同步 Hook 分发、一次性 `PreToolUse` 票据与子智能体父链绑定、Windows 命名管道中继服务与无 CRT 原生客户端、非 Windows 独立 Node CLI 回退 |
| 协议与桥接 | `src/mcp/`（431 行，3 文件） | Stdio MCP Server、仅绑定 `127.0.0.1` 的本地 HTTP/SSE 挂件桥、面板动作路由与 RSA-OAEP 凭据密封 |
| 界面与挂件 | `src/ui/`（1,433 行） + `widget/`（1,298 行），合计 **2,731 行** | 零框架 Shadow DOM 面板与对话栏快捷挂件、带进程/端口归属校验的 CDP 注入器 |
| 构建与门禁 | `scripts/`（390 行） + `test/`（16,641 行） + `.github/workflows/` | esbuild 打包与空树暂存、统一输出根目录、版本号单一来源同步、360 项单测与双 Node/双平台 CI |

核心构建产物尺寸【实测】（基于 2026-12-27 调优工作区构建）：`dist/server.mjs` **1.51 MiB**（1,581,940 B）、`dist/hook.mjs` **1.04 MiB**（1,095,581 B）、`dist/standalone.mjs` **19.2 KiB**、`dist/cdp.mjs` **16.9 KiB**、`dist/zcode-pro.mjs` **16.7 KiB**。其中 `dist/hook.mjs` 包体构成【实测】：`zod` 占 **68.7%**（752 KB），项目源码占 **27.7%**（303 KB），`ipaddr.js` 占 **2.6%**（29 KB）。

---

## 2. 架构评估与综合评分：**8.5 / 10**

整体定位：在本地 AI Agent 插件生态中属于**架构边界清晰、安全与可靠性工程水准极高的一梯队实现**；主要扣分点不在架构选型，而在少数超大模块的体积膨胀、热路径本地开销以及跨平台真机验证缺口。

| 评估维度 | 评分 | 核心优点与主要短板 |
|---|---:|---|
| **架构分层与依赖克制** | **9.0 / 10** | 4 层职责清晰，仅 4 个运行时依赖，只读宿主 SQLite（`mode=ro`）+ 私有 WAL SQLite，零侵入宿主安装文件；前后端均采用零框架原生实现，长期演进与供应链风险极低。 |
| **安全与可靠性工程** | **9.3 / 10** | `src/core/network.ts:post` 具备 DNS 固定、公网/TUN 假 IP 校验、禁重定向、CONNECT 隧道内层 SNI 校验；`src/mcp/bridge.ts:bridge` 具备精确 `Host`/`Origin` 校验，`src/mcp/actions.ts`（`keyPair`/`act`）与前端面板实现 RSA-OAEP 凭据密封；`src/core/state-ledger.ts:atomic` 严守 `BEGIN IMMEDIATE` 且不在事务内 `await`，配合租约、`rev`/`configGen` 世代与全局并发上限防并发错写；Hook 严格 fail-open；Prompt Cache 前缀稳定性设计细致。短板：`Cookie`/`Set-Cookie` 头与键目前不在脱敏范围；本轮复核另检出两处 `redact.ts` 参数化认证头既有缺陷【实测】：① 折行 `Authorization` 头只脱敏首行，缩进续行（`nonce=`、`response=`）的明文会进入最终提示词与本地侧写，属于脱敏缺口（严重度评估：中，触发条件少见）；② `consult()` 兜底重扫因 `isJsonValueBoundaryAfter` 拒认 `}` 后的 `<` 而回退到行尾，吞掉 `</tool_call>` 闭合标签，不漏密钥但损坏上下文结构（严重度评估：中低）。 |
| **工程门禁与可测试性** | **8.8 / 10** | Node `26.3.0` 与 `22.24.0` 均达 **360 项测试 / 351 通过 / 0 失败 / 9 平台跳过**，行覆盖率 ~93.8%【实测】；具备变异验证纪律、版本号单一来源、路线图符号锚点门禁。短板是 Windows 原生中继链路与真实 ZCode Desktop 宿主 E2E 仍缺实机自动化验证，且 `scripts/bench.mjs` 仅支持 Windows（非 `win32` 直接抛错），缺少跨平台 Hook 与真实会话分布的转录准备基准；脱敏测试只覆盖单行 `Digest` 形态，缺折行续行与参数化认证头叠加 `tool_call` 闭合标签的用例。 |
| **运行性能** | **7.8 / 10** | Windows 侧 `native/relay.c:start` 仅在 `--publish` 延迟加载 `advapi32.dll`（`scripts/bench.mjs` 以 `<15ms` 为统计阈值，本机 Linux 无法实测【源码直读】）；Linux 侧每次 Hook 冷启 Node 解析 1.04 MiB `hook.mjs` 实测 p50 约 **80 ms**（`zod` 独占包体 68.7%）【实测】；真实大会话本地转录准备实测 **198–303 ms**（约 80% 耗在脱敏，主因是 `serialize()` 在裁剪前对 80%–87% 将被丢弃消息全量脱敏 + 4 个未锚定正则占脱敏耗时 ~94%）【实测】；`src/core/redact.ts:escapedJsonBinaryHead` 存在已知 O(n²) 回溯隐患【实测】。微缓存类项（`config`/`secrets`/`redactor`/DDL）实测仅微秒级，并非热路径瓶颈。 |
| **可维护性与模块内聚** | **7.5 / 10** | 6 个核心文件集中了全仓 **45.5%** 代码（6,429 / 14,128 行）：`src/core/redact.ts`（2,382 行）单文件过重；`src/core/consultation.ts:consult` 单函数串联准入、序列化、重试、补料、裁决与结算全流程；`src/hooks/dispatch.ts`（779 行）混杂 Hook 状态路由与 **421 行媒体清洗逻辑**（第 81–501 行；若含通用递归脱敏 `sanitizePlain` 第 502–579 行共 499 行），阅读与修改认知负担偏高。 |

---

## 3. 现在的项目是否需要优化？

**结论：不需要做大规模架构重构，只需“定点止血 + 补齐观测基线 + 实机验收驱动”。**

1. **当前应优先落地（高 ROI；各项的风险评级见 §5）**
   - 关闭 [roadmap.md](./roadmap.md) 第 2 节已实测的两个遗留 P0 缺陷，并同步登记本轮复核新检出的参数化 `Authorization` 头既有缺陷：
     - 修复 `src/core/redact.ts:escapedJsonBinaryHead` 的 **O(n²) 回溯**（独立复测 1 万连续反斜杠约 24 ms、2 万约 103 ms、5 万约 661 ms、20 万约 10.6 s，会直接卡死单线程 MCP 事件循环），并补线性度回归测试。
     - 补齐 `src/core/redact.ts:AUTH_KEY_CORE` 的 **`Cookie`/`Set-Cookie` 脱敏**（`cookie` 在普通文本与配置中常见，建议限定 HTTP 头形态与 JSON/对象键形态，并配反向误伤用例）。
     - 登记并修复 `src/core/redact.ts:collectParameterizedSpans` 与 `src/core/redact.ts:isJsonValueBoundaryAfter` 的两处既有缺陷。两处可以独立修复，但第一处同时是 §4.2 路径 1 的前置条件：
       - **折行参数化 `Authorization` 头的续行漏脱敏**（严重度评估：中）【实测】【源码直读】。认证头按折行格式写成多行时，首行之后是以空格或制表符开头的续行；`collectParameterizedSpans` 对未加引号的参数化方案只取到本行行尾，而 `nonce`、`response` 又不在凭据键名表里，所以三遍扫描都只脱敏首行。【实测】把折行 `Digest` 头放进用户消息、助手正文或纯字符串工具结果，三遍之后续行的 `nonce` 与 `response` 仍明文留在最终提示词里，单行形态则正常。同一份文本出现在 `tool_call` 参数里时没有漏，是被下一项的过吞意外遮住。【源码直读】侧写落盘用的是同一个 redactor（`src/hooks/dispatch.ts:record`），续行同样会明文写进本地侧写。HTTP 头折行已被 RFC 7230 弃用；【静态推断】多数工具一行输出一个头，实际出现频率低，但一旦出现，明文会送达外部顾问模型。**验收**：以空格或制表符开头的续行并入脱敏范围；反向用例要求紧随其后、不缩进的一行保持不变，现有单行用例的行为不变。
       - **兜底重扫吞掉 `</tool_call>` 闭合标签**（严重度评估：中低）【实测】【源码直读】。`tool_call` 参数里含未被引号包住的参数化认证头（`Digest`、`AWS4-HMAC-SHA256`、`OAuth`）时，序列化层那一遍先吞掉该参数字符串里认证头之后的余下内容；随后 `consult()` 的兜底重扫在已拼装的文本里遇到 `}` 后面紧跟的 `<`，`isJsonValueBoundaryAfter` 的白名单里没有这个字符，于是回退到行尾，把 `"}</tool_call>` 一并吞掉。【实测】六种参数形态里五种复现，只有把认证头包在 shell 单引号里的那一种幸免。这一处不漏密钥，但该工具调用的参数被截断，元素也没有闭合。**验收**：`}` 后紧跟 `</` 时视为合法边界并停在该处；反向用例要求 `}` 后是逗号、右括号或换行时既有行为不变，并补 `AWS4-HMAC-SHA256`、`OAuth`、折行 `Digest` 三种形态的回归用例。
       - **测试缺口**：现有脱敏用例只有单行 `Digest` 形态，没有折行续行，也没有参数化认证头叠加 `tool_call` 闭合标签的组合。
   - **优先完成真实 ZCode Desktop + 真实供应商的端到端实机验收**（尤其是 ext-apps 2.2.0 面板、真实 Prompt Cache 命中率、Linux/Windows 工具调用附加延迟与大模型端到端耗时分布），**先于一切性能改造**，用实机指标指导后续投入。
   - 补齐观测基线与文档勘误：为仓库补跨平台 Hook 冷启动基准（解除 `scripts/bench.mjs` 仅限 Windows 的限制）与贴近真实会话分布的转录准备基准（合成小样本会低估 2–4 倍）；修正 `README.md` 第 66 行“默认状态，零额外开销”（与同文件第 142/148 行自相矛盾，英文版 `README.en.md` 第 66 行为 `Default; zero extra model cost`，应至少改为“零额外模型开销”或结合 `off` 模式侧写决策同步调整）。
2. **现阶段不建议投入**
   - 大范围纯重构拆分模块（建议等后续需要改动 `redact.ts` / `consultation.ts` / `dispatch.ts` 时按子职责渐进拆分，避免纯重构引入回归）。
   - 进程内微观缓存类改造（缓存 Zod 校验后的 `config`/`secrets`/`redactor`、缓存 SQLite 预编译语句、按 `user_version` 跳过 DDL、缓存 `summary()`、改写 `probeSession` 探针）：实测均为微秒级至 ~2 ms，无论在冷进程还是常驻进程中收益都微不足道，ROI 为负。
   - 在没有实机瓶颈证据前引入复杂的异步状态机、连接池或高风险改造。本项目的核心价值在于**安全边界、脱敏不变量与并发正确性**，任何性能优化都不得破坏既有的脱敏完整性、Prompt Cache 前缀稳定性和 SSRF/权限防线。

---

## 4. 如果为了运行得更快，该怎么做？

系统真实耗时的构成可拆成三层：**主会话每次工具调用的 Hook 附加延迟**、**触发顾问时的本地 CPU/IO 准备**、**顾问调用的大模型推理与网络往返（占端到端体感 90%+）**。按实测数据、收益与风险拆解如下：

### 4.1 第一层：降低主会话日常延迟（Linux 每次工具调用实测约 80 ms）

1. **Linux 侧 Hook 冷启动：真正的大头是 `zod`（占包体 68.7%），纯懒加载咨询层收益有限**【实测】【上限估计】
   - **现状【实测】**：`src/hooks/relay.ts:startRelay` 在非 `win32` 平台直接返回，Linux 构建将全部 6 个 Hook 改写为 `node dist/hook.mjs`（`scripts/build.mjs`）。在 Node 26 / 22 上实测 `PostToolUse` 进程端到端 p50 约 **80 ms**（`off` 500 KB 输出约 90–92 ms），拆解如下：
     - 裸 `node -e 0` 运行时启动约 **23 ms**（任何 Node JS 方案的硬底）；
     - 仅加载 `hook.mjs` 包体（不建 `Store`）约 **70 ms**（即包体加载净开销约 **47 ms**；V8 编译 ~15.7 ms、内置模块加载 ~6.4 ms、Node 26 ESM 导入 `node:http` 触发 undici ~5–7 ms、GC ~5.8 ms）；
     - 包体 1,095,581 B 中 **`zod` 独占 752 KB（68.7%）**，项目源码 303 KB（27.7%），`ipaddr.js` 29 KB（2.6%）。
   - **各提速方案实测/估计对比**：
     - *仅拆分咨询/网络/命令层（保留 `zod` 与 `transcript-reader` 静态导入）*【实测】：快路径（`off` 或未达步数）仅省 **13–21 ms**（p50 降至 ~58–67 ms，主要避开了 `network.ts` 触发的 undici 与 127 KB 咨询块）；而真正触发咨询的步骤（每次必触发实测）仍需 **78.6–81.8 ms**（对比基线 82.7–84.0 ms 几乎无收益）。
     - *将 `zod` 移出快速路径*【上限估计】：因为快路径每次 Hook 都会调 `config(store)` 与 `redactor(store)` → `secrets(store)`，**无法仅靠动态 `import('zod')` 避开 `zod`**，必须拆分或手写轻量配置校验（中等风险、安全敏感）。在变体 B 基础上仅以恒等 `parse` 桩替代 `zod`（单一变量），测得快路径上限约 **39–45 ms**、触发咨询步约 **63.3–65.9 ms**；真实手写校验会吃掉一部分收益。
     - *剥离 `dispatch.ts`/`state-ledger.ts` 对 `transcript-reader.ts` 的静态依赖*【静态推断】：当前两处静态导入把 951 行的 `transcript-reader.ts` 留在快路径中，属可叠加的后续减重方向，**尚未单独实测**。
     - *Node 编译缓存（`module.enableCompileCache()`）*【实测】：单独用于 1.04 MiB 全量包可省 **6–11 ms**（Node 26: 78.5→72.5 ms；Node 22: 81.2→70.5 ms；首次空缓存约 90 ms，盘占 ~0.35 MiB）。注意若叠加移除 `zod`，待编译包体缩小 ~4 倍后边际收益会同步缩水，不可直接相加。
     - *Unix Domain Socket 薄中继*【静态推断】：与 Windows `native/relay.c` 对称，可将 Linux Hook 压至 `<5ms`（相对 80 ms 约省 75 ms），但 [roadmap.md](./roadmap.md) 第 6 节已判跨平台原生 IPC 维护成本为负 ROI 否决；仅当所有者确认 40–80 ms 仍显著影响体验时才重新评估。
2. **`off` 模式侧写与 README 口径对齐**【实测】【源码直读】
   - `src/hooks/dispatch.ts:dispatch` 在 `mode === 'off'` 时仍对每次 `PostToolUse` 同步执行 `record()` 侧写落盘（2 B 输出几乎不增耗时，500 KB 输出额外增加 ~10 ms）。是否跳过 `off` 侧写属于产品取舍（影响中途开启时的历史补全），需所有者拍板；若保持现状，应修正 `README.md` 第 66 行口径。
3. **经实测确认不建议做的微开销项（已排除出 P1）**【实测】【源码直读】
   - 以下项目实测耗时极低（Node 26 热进程）：`Store` 构造+关闭（已有目录 **0.09–0.21 ms**，全新目录 0.97 ms）、8 条 `IF NOT EXISTS` DDL（**9.5 µs**）、`config()`（1–3 供应商 **4.4–15.1 µs**）、`secrets()`（**4.6–4.8 µs**）、`redactor()`（**5.4–5.7 µs**）、`db.prepare()`（**2.1 µs**）、`store.update()` 空事务（**10.7 µs**）、`summary()` 满载 500 行（**2.14 ms**，面板按 `src/ui/panel.ts` 每 1.5–3 s 轮询一次，CPU 占比 `<0.15%`）、`probeSession` 压缩探针（真实大会话 **0.65–1.24 ms**；8,000 消息合成样本在无 `semantics.kind` 强制全走 `part` 关联子查询的最坏情况下为 **8.0 ms**）。
   - 在 Linux 冷进程 Hook 下，进程内缓存无法跨事件复用；即便在常驻 MCP Server 或 Windows 命名管道中继（`src/hooks/relay.ts`）进程中，上述单次收益仍仅为微秒级至 ~2 ms，**全部不建议投入**（尤其不要按 `user_version` 跳过 DDL，避免引入迁移风险）。

### 4.2 第二层：压缩顾问调用前的本地 CPU / IO 准备（真实大会话实测 198–303 ms，可压至数十 ms）

- **实测瓶颈构成**【实测】：在真实大会话（2.87–4.39 MiB `part` 数据、713–1,291 条消息）上，冷进程准备耗时 **198–303 ms**（热进程 176–273 ms），其中：
  - SQLite `SELECT` + `JSON.parse` 下限仅 **14.3–19.0 ms（占 6%–7%）**；
  - 纯序列化/格式化/预算裁剪（不含脱敏）仅 **5.6–10.1 ms（占 3%）**；
  - 约 **80% 以上**耗在脱敏：例如最大会话（总文本 **3.87 MiB**）中，读取层 `readTranscript()` 114.3 ms（其中第一遍脱敏 ~73.1 ms）、序列化层 `serialize()` 169.0 ms（其中第二遍脱敏 **151.7 ms**）、兜底第三遍（仅扫裁剪后的 **0.51 MiB** 最终提示词）**22.5 ms**。
  - *注意*：直接删除读取层 `cleanText` 里的 `redactCredentials` 不仅只提速 1.22–1.31×（仍需 160–232 ms），还会引发**真实安全回归与上下文破坏**【实测】——根因是 `transcript-reader.ts:serialized`（同时服务于 `toolInput` 和非字符串对象型 `tool_response`/`error`）在 `JSON.stringify` **之前**对原始未转义字符串叶子脱敏，而 `transcript-serializer.ts:formatMessageLines` 的 `case 'call'` 及后续纯文本通道是在 `JSON.stringify` **之后**脱敏：一旦去掉读取层对非字符串对象的叶子级凭据脱敏，JSON 转义产生的 `\n` 会被 `redact.ts` 的 `BARE` 跨行吞并，且 YAML 列表凭据与二次转义 JSON（`\\\"`）凭据会直接明文泄漏。

若实机验收后确认 200–303 ms 本地准备值得压缩，真正高杠杆且能压至**约百毫秒内/数十 ms**的三条路径是：

1. **裁剪驱动的按需脱敏 + 修复 `case 'call'` 脱敏顺序（核心杠杆，冷热进程均有效）**【实测】【源码直读】
   - `src/core/transcript-serializer.ts:serialize` 目前在 `select()` 裁剪预算**之前**对全部消息执行 `formatMessageLines`（最大会话 3.87 MiB 经 200k 窗口裁剪后仅 **0.51 MiB / 13.2%** 进入最终提示词，**86.8%** 在脱敏后被直接丢弃；另一大会话仅 20% 保留）。
   - **安全与无损前提**：
     - 将 `toolInput` 的“按字符串叶子脱敏（保留 `secretKey` 拦截与异常兜底）再 `JSON.stringify`”下沉到序列化层 `case 'call'`；**读取层 `transcript-reader.ts:serialized` 处理非字符串对象型 `tool_response`/`error` 的叶子级凭据脱敏必须保留**（否则对象型工具返回值在 JSON 化后会漏出 YAML 列表等密钥【实测】），仅移除纯字符串 `toolResult` 的冗余凭据扫描。
     - 这两项前置修复就是 §3 列出的两处既有缺陷，验收条件见该节；在它们完成之前，路径 1 做不到“不漏不吞”【实测】：① `collectParameterizedSpans` 要覆盖折行 `Authorization` 头的缩进续行。【实测】叶子优先而去掉兜底时，折行 `Digest` 续行里的 `nonce` 与 `response` 会漏出；② 兜底重扫不得再对已 JSON 转义、包裹在 `<tool_call>...</tool_call>` 内的文本二次吞并（例如修补 `isJsonValueBoundaryAfter` 对 `</tool_call>` 的边界判断，或让它遇到替换标记就停）。
   - 在此基础上，改为由 `select()` 裁剪驱动、仅对入选提示词及中途真实用户消息执行脱敏（生产实现应确保“先脱敏后截断”并避免未脱敏估算与脱敏后长度偏差导致假 `overflow`；`context-request.ts:fulfillMessageRange` 本就会按需调用 `formatMessageLines` 脱敏，`diffSpans` 仅用于工作区文件读取不受影响），同时在 `overflow` 降档重试（`consultation.ts` 最多连跑 3 次 `serialize()`）间复用已脱敏结果。
   - **实测效果【实测】**：保留 `serialized()` 叶子脱敏例外后对修正版原型重测，三个真实大会话（冷进程、8 次中位数、**含兜底第三遍**）将总准备耗时由 **308.2 / 261.7 / 201.1 ms** 压至 **99.4 / 104.3 / 82.0 ms**（提速 **2.45–3.10×**，最终提示词 **8/8 逐字节一致**，合成用例零泄漏且与现状逐字节一致）。
2. **优化 `redactCredentials` 四个热点正则（直接削减 94% 脱敏耗时）**【实测】【源码直读】【静态推断】
   - V8 CPU profile 证实 `redactCredentials` 内部采样耗时 **94.2%** 落在 4 条正则上：`namedHead`（36.4%）、`digestHead`（34.7%）、`userinfo`（14.1%）、`knownSecret`（9.0%）（含薄 JS 包装子函数共 96.7%）。
   - `src/core/redact.ts` 的跨块分支已现成实现锚定核心词的 `digestCoreHead`/`namedCoreHead`（配合 `resolveCoreKeyHead`）与线性 `text.indexOf('://')` 扫描（`collectUserinfoSpans`）。在会话 #1（3.87 MiB 文本）上的原始扫描对比【实测】：凭据键名 **51.2 → 15.8 ms（3.2×）**、`authorization` 头 **50.2 → 3.0 ms（16.7×）**、URL userinfo **20.4 → 0.6 ms（34×）**，原始命中数相同。
   - 【静态推断】单串路径偏慢的原因大概率在于无锚定前缀 `BOUNDARY + open + KEY_PREFIX` 妨碍 V8 字面量快扫。**注意**：上述对比仅测了原始扫描耗时与原始命中数，单串与跨块扫描的完整语义等价性**尚未验证**，若立项需配完整等价性与对抗测试（叠加路径 1 后总准备有望进一步压至约 50–75 ms，这是按四个热点正则的实测降幅折算出来的，属静态推断）。
3. **常驻 MCP 进程内按消息增量缓存已脱敏结果（仅当常驻路径仍有必要时）**【源码直读】【静态推断】
   - 纯 SQLite 读取 + `JSON.parse` 仅占 ~6%，只缓存原始解析对象收益极小；但在常驻 MCP Server（覆盖全平台 `tool`/`hybrid` 手动咨询及 Windows 全部 Hook）内，若按 `(session_id, message_id, redactor_gen)` 增量缓存不可变历史消息的已脱敏/格式化结果（检测 DB inode、压缩或消息数回退时整表失效），则针对的是 75%–80% 的历史消息脱敏。Linux 冷进程自动 Hook 仍依赖上面两条。

### 4.3 第三层：缩短顾问端到端等待（占总耗时 90%+，决定真实体感）

1. **Prompt Cache 命中率与输入/推理预算治理（提速倍率最高）**【源码直读】【静态推断】
   - 实机核验 Prompt Cache 命中率（命中缓存通常可将大模型 TTFT 缩短 3–10 倍）。
   - `src/core/consultation.ts:DEFAULT_ADVISOR_CONTEXT_WINDOW` 当前为 `200_000` tokens；若实机体感偏慢，为 `proactive` 中途巡检提供更紧凑的默认上下文窗口（如 64k–128k）或独立更轻档 `effort`，收益远高于微观代码优化。
2. **安全边界内的短 TTL 连接复用（仅在真机测出握手占比后立项）**【源码直读】【静态推断】
   - `src/core/network.ts:connection` 当前固定 `agent: false`，且 `src/core/network.ts:resolveAddress` 每次用 `Promise.allSettled` 同时等待 IPv4 与 IPv6 DNS 完成，再做冷 TCP + 冷 TLS（走代理时还含 CONNECT + 内层 TLS），重试和 `Context request` 二轮补料会重复支付建连延迟。
   - 待真机实测确认建连耗时占比显著后，再在严格保留 SSRF 守卫与防 DNS rebinding 的前提下，按已校验的 `(origin, pinned_ip)` 维护短 TTL（如 30–60s）TLS 会话/有限连接池。
3. **中途巡检异步化（仅在实测阻塞主循环严重时按需立项）**
   - 沿用 [roadmap.md](./roadmap.md) 第 6 节预留形态：`PostToolUse` 同步拍快照后在后台请求，结果于下一次 `PostToolUse` 或 `UserPromptSubmit` 送达；`Stop` 终审必须保持同步权威。
4. **次要清理（包体卫生）**
   - `src/core/version.ts:version` 通过 JSON 导入把整份 `package.json`（含 `scripts`/`devDependencies`）内联进了 `server.mjs` 与 `panel.html`（约 700 字节），可在 `scripts/build.mjs` 用 `define` 注入版本号消除冗余。

---

## 5. 建议执行优先级

| 优先级 | 事项 | 预期收益 | 风险 / 复杂度 |
|---|---|---|---|
| **P0** | 修复 `redactMedia` 的 O(n²) 回溯（`escapedJsonBinaryHead` + 线性度测试）+ 补齐 `Cookie`/`Set-Cookie` 脱敏（含反向误伤测试） | 消除事件循环卡顿与脱敏盲区 | 低 |
| **P0** | 把参数化 `Authorization` 头的两处既有缺陷登记入 `roadmap.md` 第 2 节并修复，验收条件见 §3：折行续行漏脱敏（严重度评估：中）、兜底吞 `</tool_call>`（严重度评估：中低） | 续行的明文不再送达外部顾问模型与本地侧写；`tool_call` 结构恢复完整 | 低–中（都要改 `redact.ts`，折行续行需要正反用例与变异验证） |
| **P0（前置）** | 真实 ZCode Desktop + 真实供应商端到端验收（先于一切性能改造） | 取得真实 TTFT、缓存命中率、宿主附加延迟基线 | 低 |
| **P1** | 补跨平台 Hook 冷启动基准（扩展 `scripts/bench.mjs`）与贴近真实会话的转录基准；修正 `README.md` 第 66 行口径 | 建立可复现的性能门禁并消除文档自相矛盾 | 低 |
| **P2（有条件）** | 若所有者判定 Linux ~80 ms Hook 需优化：拆分/替换快路径 `zod` 校验（可另行评估编译缓存，其收益不可与移除 `zod` 直接相加；也可另行评估剥离 `transcript-reader` 静态依赖）；同步拍板 `off` 模式是否跳过侧写 | Linux 快路径 Hook 降至 ~40–50 ms（相对 ~80 ms 省 ~30–40 ms）；触发咨询步仍约 63–66 ms | 中（安全敏感） |
| **P2（有条件）** | 若实机确认大会话 200–300 ms 转录准备值得降：`serialize()` 改为裁剪驱动按需脱敏 + `case 'call'` 叶子脱敏下沉（**必须保留读取层 `serialized()` 对对象型 `tool_response`/`error` 的叶子级凭据脱敏**，并以 §3 两处既有缺陷的修复为前提）+ `overflow` 复用；在完成语义等价性验证后，`redact.ts` 单串路径复用核心词锚定与 `indexOf('://')` | 保留 `serialized()` 例外重测已由 201–308 ms 压至 **82–104 ms（2.45–3.10×）**；叠加正则锚定后有望进一步压至数十 ms，冷热进程均受益 | 中（脱敏不变量敏感） |
| **P3** | 依据真机实测数据决定：`proactive` 独立窗口/`effort`、常驻 MCP 按消息增量缓存已脱敏结果、安全边界内短 TTL keep-alive，或中途巡检异步化 | 缩短端到端等待与连续咨询开销 | 中–高 |

**明确不建议立项（已实测否决）**：`config()`/`secrets()`/`redactor()` 进程内微缓存、SQLite 预编译语句与 `summary()` 缓存、按 `user_version` 跳过 DDL、`probeSession` 探针改写、不修正 `case 'call'` 与 `serialized()` 叶子脱敏顺序的朴素单遍去重、仅缓存裸 `JSON.parse` 的增量读取。
