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

---

## 5. 2026-12-28 拆批与范围增补（所有者拍板）

> 以下为 2026-12-28 晚间所有者在三轮合并复验暂停后的正式增补裁决（不改写第 0–4 节与附录历史条款）；后续 PR 1 至 PR 4 均以原条款加本节增补为准。

### 5.1 四批顺序拆 PR 交付

原六项合并交付方案改为 **4 个小 PR 顺序交付与验收**（三轮合并试作快照已封存于本地分支 `wip/phase1-bundled-round3`，不推送）：

1. **PR 1（P0-1 + P0-5 + 登记/勘误/本节增补）**：`redactMedia` 反斜杠线性扫描、`README.md` 第 66 行口径、交接文档勘误、`docs/roadmap.md` 第 1–3 节登记与本增补节。
2. **PR 2（P0-4 + P0-6）**：多层转义引号栈（深度 1–3）、`isJsonValueBoundaryAfter` `</` 边界与 `compactText` 块尾 JSON 边界修复（防 `['{"r":"..."}', 'tail block']` 吞掉闭合引号与后槽）、深度 2 键后跟凭据键名裸值的回归修复。
3. **PR 3（P0-3，按 5.3 方案 B）**：参数化 `Authorization` 折行续行。
4. **PR 4（P0-2，按 5.2 增强版方案 A + 5.4 方案 C）**：Cookie 与 Set-Cookie 脱敏及单遍有界 O(N) 线性门禁。

每个 PR 独立通过双 Node（`26.3.0` 与 `22.24.0`）隔离门禁（主检出 `dist/` 零变动）、针对本 PR 范围的新旧差分与定向变异验证后，再进入下一个 PR。

### 5.2 对 2.2 节（P0-2）的增补：增强版方案 A（三通道正向文法）

自由文本中无引号的 `cookie` 标识符在 TS/JS/YAML/散文中高频出现，继续通过散文/类型/函数白名单兜底会导致误伤与漏脱敏交替出现。P0-2 改为三通道正向匹配，**不再维护散文、类型标注、JS 函数签名和 YAML `cookie:` 映射块白名单**：

1. **通道 1（结构化叶子）**：`secretKey` 匹配 `cookie`、`set-cookie`、`Set_Cookie`、`set_cookie`（含前缀段如 `x-cookie`），拒绝 `cookie_banner`、`cookieConsent`、`cookie_policy`、`max_cookie_size`、`enable_cookies`、`cookies.txt` 以及驼峰方法名 `setCookie` / `SetCookie` / `getCookie`。
2. **通道 2（带引号字符串与 JSON 数组）**：在 `collectNamedSpans` 中，对 `cookie` / `set-cookie` 键**仅**脱敏带引号的值（如 `{"cookie": "…"}`、`headers: { Cookie: "…" }`、`document.cookie = "…"`，覆盖深度 0–3）与 JSON 数组值（如 `{"Set-Cookie": ["…", "…"]}`）；不匹配无引号的表达式、类型标注、标识符赋值或 YAML `cookie:` 映射块。
3. **通道 3（显式 HTTP 头行）**：无引号全行脱敏**仅**在同时满足以下结构条件时触发：
   - 键名精确为 `Cookie` 或 `Set-Cookie`（大小写不敏感，`cookie:`、`set-cookie:` 同样匹配；不含点号/复合前缀，分隔符严格为 `:`）；
   - 位于行首（串首、真实换行后或同层深 JSON 转义换行后）或紧贴开引号内（如 `curl -H "Cookie: …"`、`-H 'Set-Cookie: …'`）；
   - 头值满足以下任一结构特征：同行任意位置含无空格键名的 `name=value` 对（覆盖 `Cookie: session <密钥>; csrf=<密钥2>`）；或含 `;`-分隔的 RFC 6265 属性（如 `; Path=`、`; HttpOnly`、`; Secure`、`; SameSite=`、`; Max-Age=`、`; Domain=`）；或去掉首尾空白后整个头值是单个不透明令牌（不含空白、引号与 `;`，例如裸会话 ID 或 JWT）。折行的字面与 JSON 转义空格/制表符续行并入头值后一并判断。
4. **新增反向用例**：`interface Req { cookie: Cookie }`、`interface Session { cookie: Cookie | undefined; id: string }`、`const cookie = await jar.get(url);`、`headers.cookie = readCookie(req);`、`const opts = { cookie: cookieValue, accept: acceptValue };`、`session:\n  cookie:\n    secure: true\n  rolling: true`（含 JSON 转义形态）、`To set a cookie: call document.cookie with name=value`、``Use the `Set-Cookie:` response header...`` 全部原样保留。
5. **明确登记为已知限制（不进本批）**：无引号 YAML `cookie:` 映射块、不含 `=`、不含 RFC 6265 属性且由多个词组成的畸形 `Cookie:` 行（单令牌行首值已归入通道 3，不在此列）、`curl --cookie`/`-b`、复数键 `cookies:`、`res.cookie("sid", "…")` 位置参数。
- **补充登记的已知限制（2026-12-31，独立评审后所有者带限制接受，不改写上文条款；独立评审 run `dwfrun-a555ea90-1031-478b-8266-8139ade812fd` 判不通过，两条高危均经第二道复证成立并在 Node `26.3.0` 与 `22.24.0` 复现）**：
  - ① **泄漏回归（两条路径）**：`cookie` 键并入 `namedHead` 后，`src/core/redact.ts:resolveSingleHeadOpen` 在转义引号串前是字母数字时把引号跟踪器的停点放进反斜杠串内部，其后同一字符串里的 `password=`、`api_key:` 等旧凭据不再脱敏（`HEAD` 脱敏；深度 1 即可触发）；另有一条与 `namedHead` 无关的通道 3 路径，`"cookie: Ax-api-key:"<密钥>"` 里单令牌规则把键名 `Ax-api-key:` 当成 Cookie 值吞掉，其后的密钥失去锚点。两条都经单串、`redactParts` 单块与两遍 `serialize` 传播。触发形态是字母或数字紧贴一个引号、引号后紧贴 Cookie 键、再无分隔地粘着另一个凭据键；独立评审落盘的 25 个回归样本在双 Node 上全部复现，本机真实语料 306 个含 Cookie 的字符串里 0 次。修法方向（未实施）：`namedHead` 停点那条要动 PR 2 的 `resolveSingleHeadOpen`；把通道 3 挪到 `redactNamed` 之后可修掉吞键名那条（对 12,000 条差分等价）。
  - ② **平方级耗时**：同一行内紧邻的深度 0 裸双引号开引号内、值被拒的 Cookie 锚点，每个都扫到行尾而 `lastIndex` 只退回冒号后，4,000 个约 955 毫秒（两遍 `serialize` 可达，后果是卡顿，不泄漏；5.4 节门禁的 9 组形态不含这一类）。修法方向（未实施）：`src/core/redact.ts:scanCookieLine` 在闭合引号后同一行仅隔水平空白紧跟另一个双引号时视为闭合。
  - ③ **相邻引号参数被吞（仅多脱敏）**：`curl -H "Cookie: <值>" "https://…"` 的后一个引号串被并入脱敏范围（参数化 `Authorization` 形态 `HEAD` 同样，`Bearer` 形态不同）。
  - ④ **行首单令牌误伤（仅多脱敏）**：行首（含缩进后）的 `cookie: true`、`cookie: string` 与多行 interface 成员 `cookie: Cookie`（不带逗号或分号结尾）被脱敏，上文通道 3 字面允许。
  - ⑤ **跨块覆盖不全**：工具结果的多段文本被 `src/core/transcript-reader.ts:toolResult` 映射为首段 `output` 加后续 text 块时，块边界落在值中间的后半段不脱敏（`HEAD` 同样）。
  - ⑥ **非行首头行不脱敏（`HEAD` 既有，合同范围外）**：`curl -v` 输出的 `> Cookie:` 与 `< Set-Cookie:`、列表项 `- Cookie:`、无引号 `curl -H Cookie:`、`Cookie=…`、`headers["Cookie"] = "…"`。
  - ⑦ **测试债**：「接受后推进 `lastIndex`」与「`unclosedAt` 受换行约束」两处守卫未被用例钉住；新增代码里转义制表符缩进回扫等分支从未执行；`redactParts` 切分用例的首槽文本以自身为期望值；线性门禁里「4k Cookie rejected single-line anchors」一组实际只有第一个锚点在行首。
  - ⑧ `rejectedFoldEnd` 快跳在外层与内层 `keyIndent` 不一致时会跳过本应脱敏的内层锚点（形态牵强）。

  验收方对本机真实语料的直接对比：56 个干净会话文件、306 个含 Cookie 的字符串值里，新版多脱敏 12 处、少脱敏 0 处、泄漏签名 0 处。排期与后续处置见 `docs/roadmap.md` 第 2 节「阶段 1 PR 4 遗留」与「2026-12-31 收口审视发现」。

### 5.3 对 2.3 节（P0-3）的增补：方案 B（折行续行只走单串与 `nlText`）

真实生产路径（`src/core/transcript-serializer.ts:redactMessageSlots`）传给 `redactParts` 的是按 `\n` 渲染的 `Message.blocks`，而非任意字节切分。P0-3 调整为：

- 折行续行在**单串路径**与**换行拼接视图 `nlText`** 中完整覆盖（兼容 `\n` / `\r\n`、空格/制表符续行、带外层引号与不带两条分支、缩进键同宽续行与同级 `Key:` 头停止，并尊重 `afterBreak` 图像屏障，不在图像前后跨槽折行）。
- **紧凑视图 `compactText` 不再做折行续行跨块判断**，保持单块截断，不再维护跨块折行启发式状态机；PR 2 同步为 `isJsonValueBoundaryAfter` 补上块尾边界识别，保证 `['{"r":"..."}', 'tail block']` 不吞闭合引号与后槽。
- **拼接处不得制造人为空行**：`nlText` 拼接时，若上一块已以 `\n`、`\r` 或 `\r\n` 结尾，则不再补换行。该修正不引入任何内容启发式，随 PR 3 与折行一并交付，并补两条并入用例：`['Authorization: Digest a=1,\n', '  response="…"']` 与切在 `\r`、`\n` 之间的 `['Authorization: Digest a=1,\r', '\n  response="…"']`。
- 2.3 节分块矩阵调整为贴合真实 `Message.blocks` 的切分：首行独立块 + 续行缩进块（`['Authorization: Digest a=1,', '  response="…"']`，分别验证 `afterBreak: [false]` 并入与 `afterBreak: [true]` 阻断）、首行内令牌拼接（`['Authori', 'zation: Digest …']`）、块尾 JSON 串与后续独立文本块隔离；以下两种切分登记为已知限制：缩进整段留在首块尾部、次块直接以值开头（`['Authorization: Digest a=1,\n  ', 'response="…"']`）；续行值中间被切开（`['Authorization: Digest a=1,\n  response="AB', 'CD"']`）。
- **补充登记的已知限制（2026-12-29，不收窄折叠语法）**：① **obs-fold 吸附缩进内容**：首行本身为完整单行头（如 `Authorization: Digest realm="r"`）时，紧随其后的所有连续缩进行（缩进代码块、列表散文、YAML 子键、JS 对象更深属性等）均按上述折叠规则一并纳入脱敏，不引入「首行是否完整」的内容启发式；② **首行被纯拼接切开且续行在后续块**：当首行值域或键令牌被非换行结尾的纯拼接缝切开且续行落在后续块时，因 `nlText` 对纯拼接缝补 `\n` 截断首行，续行不并入（需要相邻文本块把首行从键名或值域中间切开，真实转录中尚未观察到；其中**前置头的块内折叠恰好结束在块边界**，导致 `advancePattern` 回退到该边界并跳过跨纯拼接缝且起点在边界之前的下一个头键令牌的子形态，`HEAD` 不漏；其余纯拼接子形态 `HEAD` 同样漏、非回归）；③ **续行行首为非 Authorization 凭据键且值在下一行不缩进**（如 `Authorization: OAuth a=1\n  api_key =\nSECRET_A`）：折叠吞掉键行后，后续串行执行的命名收集器看不到锚点，该值不再脱敏（`HEAD` 脱敏）；④ **被吞续行中间藏有另一锚点且其值域跨出折叠范围**：折叠吞掉该行后不再脱敏（`HEAD` 靠 `\s*` 跨行覆盖）；⑤ **两遍交互吞掉相邻块首行**（仅多脱敏）：一遍 `redactParts` 的紧凑拼接吃掉相邻块首词后，二遍把余下以空格开头的行当作缩进续行吞掉（`HEAD` 二遍保留该行）；⑥ **续行行首为裸的 Authorization 族键而分隔符落在下一行**（如 `Authorization: OAuth a=1\n  Authorization\n: OAuth nonce="…"`）：`nestedAuthHeadAt` 要求分隔符与键同行，停止规则不触发，折叠吞掉键行后其跨行值不再脱敏（`HEAD` 靠 `\s*[:=]\s*` 跨行覆盖；字段名与冒号分属两行属畸形写法，2026-12-29 在本机约 5060 万字符的真实会话语料中出现 0 次）；⑦ **两遍交互吞掉结构标签**（仅多脱敏）：块以「缩进的无值凭据键行加缩进的无值 Authorization 键行」结尾时，二遍把不缩进的 `</prev_model_think>` 或 `</user>` 当作跨行值脱敏（`HEAD` 两遍保留；根源是 `HEAD` 既有的凭据键跨行取值，同样属畸形写法）。另有两处与 `HEAD` 一致的既有行为需要说明：首行只有方案没有值时（如 `Authorization: OAuth` 独占行尾），方案后的 `\s*` 先跨过空行或纯空白行再落到下一个不缩进行，「遇空行、纯空白行即停」只对首行值域非空的情形成立；`afterBreak` 只有布尔 `true` 被视为图像屏障（`HEAD` 对任意真值生效，类型签名 `readonly boolean[]` 内无影响）。③④⑥ 的共同根源是各收集器按中间文本串行执行，而 `HEAD` 对这些形态的覆盖来自宽松的跨行取值；架构级并行收集留作后续事项。
- **补登记（2026-12-31 收口审视）**：`afterBreak` 图像屏障阻断折行是上文既定设计，但其后果此前没有登记——工具结果里折行的头（如 `Set-Cookie: sid=…;` 加缩进的续行）两行之间夹一张图片时，续行上的值在两遍 `serialize` 加兜底重扫后仍是明文；去掉图片的对照组正常脱敏。需要截图恰好夹在同一个头的两行之间，概率极低。

### 5.4 对第 3 节通用门禁的增补：方案 C（单遍有界线性扫描不变量）

- `src/core/redact.ts` 中任何按锚点触发的前向检查都不得在未推进 `pattern.lastIndex` 且未计入全串 `O(N)` 预算的前提下扫描超过常数窗口（如 `<= 256` 字符）；PR 4 须采用单遍前向扫描（遇首个闭合引号或非折行转义换行即停并推进 `pattern.lastIndex`），禁止按锚点重复扫到外层 JSON 串尾。
- PR 4 须新增线性耗时回归测试：单个 JSON 串内含 4,000 个 `Set-Cookie` / `Cookie` 锚点，进程内耗时低于 `250 ms`。

### 5.5 阶段 1 PR 2 带限制接受的已知限制（2026-12-29 登记，2026-12-31 自路线图迁入）

PR 2（P0-4、P0-6）于 2026-12-29 经所有者带下列限制接受并合入，独立评审的不通过结论留在 PR #7 正文。除第一条是第 2.4 节合同的内置取舍外，其余四条均为多脱敏或测试债，不泄漏：

- **合同内置取舍**：因 `}`/`]` 后紧跟 `</` 视为合法闭合边界，同一行里闭合标签之后若再出现认证参数（如 `msg="sent Authorization: OAuth token="}</tag>", oauth_signature="..."`）会停在闭合引号处而留在明文（真实 `<tool_call>{...}</tool_call>` 闭合标签后无后续参数，普通 `<` 仍不误截断）。
- ① 两遍 S5 产物的开引号 3 反斜杠串按 1+2 被切开时吞掉尾部 `\"}</tool_call>`，其余切分位置保留。
- ② `src/core/redact.ts:isBalancedLaterChunkQuote` 的跨块 lead+tail 合并会让前一槽尾部的奇数个反斜杠翻转后槽首引号奇偶，后槽自平衡引号串连同中间槽被并入前一槽未闭合值的脱敏范围（该合并同时修掉一处既有泄漏，不能简单回退）。
- ③ 切分用例里 `custom` 与 `keys` 子断言相对被测机制是同义反复，让位逻辑「键头后是完整闭合值」守卫与 `validCloseQuote` 未被用例钉住（测试债，汇总见 `docs/roadmap.md` 第 3.1 节）。
- ④ 畸形输入上二遍扫描的幂等性劣于 PR 2 之前的版本（不引入泄漏，144 个真实种子全部幂等）。

①② 只在分块函数处理消息 `text` 与 `result` 块时出现；兜底重扫对每个拼装块整串执行，`call` 块是结构边界。

> **回溯说明（2026-12-31）**：第 1 节表格与附录 A.3 提到的工程调优交接文档（`docs/2026-12-27-engineering-tuning-handoff.md`）已于 2026-12-31 清理，其勘误已在阶段 1 PR 1 补录；原文见 git 提交 `ec310d4` 中的同名文件。
