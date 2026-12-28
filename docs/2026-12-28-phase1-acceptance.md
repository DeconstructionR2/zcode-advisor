# 阶段 1 验收清单与裁决记录（2026-12-28）

> 验收方是 GLM-5.4，施工方是原计划作者。本文件是阶段 1（脱敏修复批次）的唯一验收依据：施工方交付时按本文件逐项附证据，验收方逐项实测。
> 本文件随 2026-12-28 的纯文档 PR 合并进 `main`；`.gitignore` 里的 `decisions.tsv` 一行在同一个 PR 里加入，决策账本本身按技能默认不入 git。

## 0. 前置与裁决

- 前置批次（2026-12-27 工程面调优）已通过第三轮独立评审，并以 PR #4 合并进 `main`。
- 2026-12-28 所有者裁决（账本见仓库根目录 `decisions.tsv`）：
  1. 角色：GLM-5.4 任验收方，施工交原计划作者；完工后按本清单逐条实测验收。
  2. 工作区：工程面调优先验收、单独提交；阶段 1 在干净工作区开工。
  3. 范围：六项（第 2 节的 P0-1 至 P0-6）。`curl -u` 无键名形态只登记为观察项，不进本批。已授权把本批条目登记进 `docs/roadmap.md` 第 2 节；安全评分不动。
  4. off 模式继续记录脱敏侧写，`README.md` 第 66 行改为「默认状态，零额外模型开销」。

## 1. 开工第一步：登记（动代码之前）

`docs/roadmap.md` 第 2 节「2026-12-27 整体 review 遗留」已经登记了 P0-1 至 P0-5，不要重复登记。需要新增的是：

| 目标 | 条目 | 依据 |
|---|---|---|
| 第 2 节 | P0-6 编码深度断层（见 2.6） | 本文 2.6 节 |
| 第 2 节 | 观察项：`curl -u admin:<密钥>` 形态没有键名，深度 1 就不脱敏；是否纳入范围待所有者裁决 | 本文 2.6 节 |
| 第 2 节，低优先级 | `scripts/sync-version.mjs` 在 `npm version --no-git-tag-version` 下仍会把两份清单 `git add`，索引变成 2 个已暂存加 2 个未暂存 | 第三轮评审实测；该脚本只判断是否在 git 工作区内 |
| 第 3 节，测试债 | `test/docs.test.ts` 词法器有三条规则没有用例钉住：符号边界、EOF 失步断言、位于「正则可起始位置」的块注释样本。改坏任一条，3 项用例仍全部通过 | 第三轮评审变异 MX5、MX7、MX8 |
| 第 3 节，测试债 | R2-1 在 `widget/loader.ts:connector` 上的回归守卫只在设置了 `ZCODE_ADVISOR_DIST` 且检出目录没有 `dist/` 时生效；默认环境（有 `dist/`、不设变量）下把 `connector()` 退回 `../dist/extension.js`，全量 360 项仍全绿 | 本文附录 A.2 |
| 交接文档勘误 | 在 `docs/2026-12-27-engineering-tuning-handoff.md` 末尾追加「勘误」小节，不改写历史行；内容见附录 A.3 | 第三轮评审发现 |

锚点一律用「文件:符号」，并让 `test/docs.test.ts` 通过。

## 2. 六项验收标准

每项都必须配齐三件套：正向全路径用例、反向误伤与边界用例、定向变异验证（撤掉守卫后新增测试变红，恢复后变绿，记录被杀死的变异体）。

### 2.1 P0-1 `redactMedia` 在长反斜杠串上的二次方耗时

- 锚点：`src/core/redact.ts:escapedJsonBinaryHead`、`src/core/redact.ts:collectEscapedJsonBinarySpans`。
- 现状【实测，2026-12-28】：裸反斜杠串 25k 341 ms、50k 1371 ms、100k 5805 ms、200k 24075 ms，每翻一倍约 4 倍；同一输入交给 `redactCredentials` 只要 3 到 11 ms。反斜杠串如果紧跟 `\"base64"` 之类的键，10 万个只要 1 ms，因为最左匹配一次就命中；爆炸的是后面没有键的裸串。
- 要求：以键字面量为锚点、线性计数；保持旧语义，包括大小写不敏感、按整段极大反斜杠串计数（4 个反斜杠是直接拒绝，不是退成 3 个重试）、`((k + 1) & k) === 0`。
- 用例：主用例必须是裸串，给明确的耗时预算（20 万个在进程内低于 250 ms）；紧跟假头的串做次用例。反向：非 2^L−1 长度、Windows 路径、短的非 base64 值不误脱敏。
- 等价证明：新旧实现差分测试（固定种子语料加现有夹具），输出逐字节一致。
- 附证据：`src/core/config.ts:346`、`src/core/transcript-reader.ts:34` 与 `redactor()` 三个调用点的输入上限，用来支撑严重度。

### 2.2 P0-2 Cookie 与 Set-Cookie 脱敏

- 锚点：`src/core/redact.ts:CREDENTIAL_KEYS`、`src/core/redact.ts:AUTH_KEY_CORE`、`src/core/redact.ts:secretKey`。
- 现状【实测，2026-12-28】：`Cookie: sid=…; csrftoken=…`、`Set-Cookie: …; Path=/; HttpOnly`、`curl -H "Cookie: …"`、`{"cookie": "…"}`、`{"Set-Cookie": […]}`、`headers: { Cookie: "…" }` 全部原样输出；`secretKey` 对 cookie、set-cookie、Set_Cookie、set_cookie 均为 false。
- 要求：整段头值脱敏，覆盖分号多段、引号与 JSON 转义边界、折行续行；覆盖 HTTP 头形态与 JSON、YAML、对象键形态（含数组值）；`secretKey` 要认 cookie 的几种拼写，否则结构化叶子拦截那条路照样漏；覆盖跨块 `redactParts`。
- 反向：`cookie_banner: true`、`cookieConsent = false`、`cookie_policy`、`max_cookie_size = 4096`、`enable_cookies: true`、`cookies.txt`，以及含 cookie 一词的普通英文散文，都原样保留。

### 2.3 P0-3 折行参数化 Authorization 头的续行

- 锚点：`src/core/redact.ts:collectParameterizedSpans`。回退到行尾的分支有两条，带外层引号与不带的两条都要处理。
- 现状【实测，2026-12-28】：Digest、OAuth、AWS4-HMAC-SHA256 折行后，续行里的 `response=`、`oauth_signature=`、`Signature=` 明文留下；单行形态正常；JSON 串内用 `\n` 转义留在同一行的折行会被整串脱敏，不漏。
- 要求：以空格或制表符开头的非空续行并入脱敏范围；遇空行、非缩进行、闭合引号即停；兼容 `\n` 与 `\r\n`；分块路径按切点矩阵测试（首行行尾之后、`\r` 与 `\n` 之间、续行缩进起点、续行值中间）。
- 用例位置：用户消息、助手正文、纯字符串 tool_result、侧写落盘（`src/hooks/dispatch.ts:record`）。
- 反向：紧随其后的非缩进行、空行之后的缩进文本保持原样；既有单行行为不变。

### 2.4 P0-4 兜底重扫吞掉 `</tool_call>`

- 锚点：`src/core/redact.ts:isJsonValueBoundaryAfter`。
- 现状【实测，2026-12-28】：闭合引号后只有一层 `}` 再接 `</tool_call>` 时，`"}</tool_call>` 被吞到行尾，真实形态与转义形态都复现；`}}` 不复现。「六种参数形态」只存在于原评估的复现记录里，评估文档没有列出，动代码前先固化成夹具表并录下现状输出。
- 要求：`}`（以及 `]`）后跳过水平空白紧跟 `</` 时视为合法边界，停在闭合引号处；验证必须走真实的「序列化加兜底重扫」两遍路径，不能只靠单发 `redactCredentials`。
- 反向：`}` 后是逗号、右括号、换行的既有行为不变；`}` 后是普通 `<`（非闭合标签）不得误截断导致后续认证参数泄漏；认证头被引号包住的形态保持现状。

### 2.5 P0-5 口径与文档

- `README.md` 第 66 行改为「默认状态，零额外模型开销」（off 模式保持记录侧写，行为不变），与 `README.en.md` 对齐。
- `docs/roadmap.md`：按第 1 节登记；完工后把已闭环项移入第 1 节；安全评分不动。

### 2.6 P0-6 编码深度断层（2026-12-28 新发现）

- 现状【实测，函数级】：同一密钥按 `JSON.stringify` 逐级套层再交给 `redactCredentials`。`{"api_key":"S"}` 在深度 1、2 正常，深度 3 起泄漏；`export api_key="S"` 与 `export PASSWORD="S"` 在深度 2 起泄漏，输出形如 `api_key=[REDACTED]"S`；`Authorization=\\\"Basic …\\\"`、OAuth、Digest 同样泄漏，只有 Bearer 被后续 `redactBearer` 救回。
- 机制【推断，与代码吻合】：`quoted()` 的转义分支只认单个反斜杠开头的引号，遇到 `\\\"` 退到 BARE，只吃掉开头两个反斜杠。
- 可达性【源码直读】：`consult()` 用 `redactor(store)` 处理转录数据，侧写落盘用同一个 redactor，所以用户消息、助手正文、工具结果里的自由文本都会经过这个函数。真实会话端到端没有验证。
- 要求：深度 1 到 3 的阶梯测试，覆盖 api_key、password、Authorization（Basic、OAuth、Digest、Bearer）；`[REDACTED]` 标记之后不得残留明文。
- 反向：深度 1 的 `\"` 形态行为不变；偶数反斜杠串（`\\"`，转义反斜杠加真实引号）先录现状再保持不变。
- 观察项：`curl -u admin:S` 在深度 1 就不脱敏，但没有键名，不在本项范围。

## 3. 通用门禁（交付时一并附证据）

- 隔离验证：`/tmp` 镜像，或 `ZCODE_ADVISOR_DIST=<临时目录>`；主检出 `dist/` 零变动；临时目录清理。
- `npm run typecheck` 0 错误；Node 26.3.0 与 22.24.0 各自的 `npm test`、`npm run test:coverage` 0 失败，新增测试数与覆盖率如实报告。
- 不碰红线（`docs/roadmap.md` 第 4、6 节）：不缓存 Zod 校验结果，不做单遍去重，不做纯模块拆分，不复活已否决方案。

## 4. 交付物

新增测试清单；变异体清单（名称、撤掉的守卫、被哪个测试杀死）；差分测试结果；门禁输出摘要；未实测声明（Windows 跳过的 9 项、真实 ZCode Desktop、GitHub Actions）。

## 附录 A　第三轮独立评审的遗留（2026-12-28）

### A.1 五条低级别发现

1. `test/docs.test.ts` 词法器三条规则没有用例钉住（符号边界、EOF 失步断言、等号后的块注释样本）。复核员在镜像里做 MX5、MX7、MX8 三个变异全部存活；把样本挪到 `2 /* … */` 位置后 MX8b 立即变红。验收方没有复做这一条。
2. `scripts/sync-version.mjs` 在 `npm version --no-git-tag-version` 下仍会 `git add` 两份清单。验收方读源码核实：脚本只判断是否在 git 工作区内。
3. 交接文档第 4 节 Node 22 覆盖率是一次采样，见 A.3。
4. 交接文档第 2.3 节与第 3.4 节相对 roadmap 不完整，见 A.3。
5. R2-1 回归守卫依赖环境，见 A.2。

### A.2 验收方抽检记录（均在 `/tmp` 镜像，主检出未动）

- MG1（撤掉 `scripts/sync-version.mjs` 的 `git add`）：对照组 `test/package.test.ts` 7 项全过；变异后 6 过 1 败，失败的是「npm version 脚本改写并暂存两份清单」那条；恢复后 7 项全过。
- M1（把 `widget/loader.ts:connector` 退回 `new URL('../dist/extension.js', import.meta.url)`）：
  - 无 `dist/` 的镜像加 `ZCODE_ADVISOR_DIST`：对照组 `test/bridge.test.ts` 20 项全过，变异后 18 过 2 败，报 `ENOENT …/dist/extension.js`。
  - 默认环境（镜像里有刚构建的 `dist/`、不设变量）：`test/bridge.test.ts` 20 项全过；带变异体跑全量 `npm test` 为 360 / 351 / 0 / 9。也就是 CI 和日常 `npm test` 保护不到这条隔离路径。
- Node 22.24.0 覆盖率汇总行：93.78 / 89.53 / 94.13，与复核员两次实测一致。

### A.3 交接文档勘误（待施工方追加到 `docs/2026-12-27-engineering-tuning-handoff.md` 末尾）

1. 第 4 节 Node 22 的覆盖率「行 93.78% / 分支 89.54% / 函数 94.26%」是一次采样；2026-12-28 三次独立实测（两次第三轮评审镜像、一次验收方镜像）均为「行 93.78% / 分支 89.53% / 函数 94.13%」。差异约等于一个函数加一个分支；`widget/procfs.ts` 里只在进程目录于扫描间隙消失时执行的 `.catch` 回调会随活动进程集合变化，这是成因推断，没有做定向实验。
2. 第 2.3 节 roadmap 一行漏了本次 diff 实际新增的内容：测试规则新条目、基线句更新、第 2 节与第 6 节引言，以及两条「已否决」记录（进程内微缓存、朴素单遍去重）。
3. 第 3.4 节只列了两处缺陷；`docs/roadmap.md` 第 2 节「2026-12-27 整体 review 遗留」实际登记了六项：`redactMedia` 二次方耗时、Cookie 与 Set-Cookie、ext-apps 2.x 面板真机验收、折行参数化 `Authorization` 续行漏脱敏、兜底重扫吞 `</tool_call>`、README 对 off 模式的口径。
4. 第 3.2 节的变异 M1 只在「无 `dist/` 的镜像加 `ZCODE_ADVISOR_DIST`」下被杀死，默认环境下存活，见 A.2。

## 附录 B　复现探针

2026-12-28 的三份探针直接导入源码，不碰 `dist/`，运行方式是 `node --experimental-strip-types probe3.mjs`：`probe.mjs`（四条根因的原始复现与反斜杠计时）、`probe2.mjs`（双重转义值的最小化、叶子到拼装再到兜底的管线模拟、单层花括号形态）、`probe3.mjs`（编码深度阶梯）。持久副本在施工方的 scratch 目录；`/tmp` 下的原件不保证长期保留。
