# 工程面调优交接记录（2026-12-27）

> **当前基线**：仓库 `main` @ `9bcce1b`（v0.3.0）。本轮工作全部是**未提交的工作区改动**：24 个已跟踪文件有修改、1 个已删除、9 个未跟踪新文件（含本文档与架构评估文档），暂存区为空，没有任何 `git add` / commit / push。
> **当前状态**：第二轮独立评审的全部 5 条发现（R2-1 至 R2-5）与 `src/hooks/relay.ts` 导入路径阻塞均已修复并验证通过。当前工作区 `npm run typecheck` 通过；Node `26.3.0` 与 Node `22.24.0` 全量测试及覆盖率门禁均为 **360 项测试 / 351 通过 / 0 失败 / 9 跳过**，工作区处于静止待复审/待交付状态。
> **本机约束**：仓库的 `dist/marketplace` 是本机已登记的插件市场源，`npm test` 会先经 `pretest` 重建它。在本机验证可把工作区用 `rsync` 镜像到 `/tmp`（排除 `node_modules`、`.git`、`dist`）再跑；镜像里可以先 `npm ci`，也可以把仓库的 `node_modules` 软链过去。设置 `ZCODE_ADVISOR_DIST=<临时目录>` 再跑 `npm test` / `npm run test:coverage` 现已在无 `dist/` 的镜像上通过 Node 26 与 Node 22 完整验证，不会在检出目录内生成 `dist/`。

---

## 1. 本轮任务与范围

用户要求按整体 review 里的工程面改进项对项目做调优，范围由用户选定：

| 决策点 | 用户选择 | 含义 |
|---|---|---|
| 修复范围 | 只做工程面项 | 不处理两个产品缺陷（`redactMedia` 二次方耗时、Cookie 未脱敏），它们留在 `roadmap.md` 第 2 节 |
| 依赖升级 | 全部升到最新 | 含 `@modelcontextprotocol/ext-apps` 1.7.5 → 2.2.0、`typescript` 5.9.3 → 7.1.2 |
| `question` 参数 | 隐藏并修文档 | 行为不变，记为路线图裁决 D7 |
| 交付方式 | 只改工作区 | 不 `git add`、不提交、不推送 |

---

## 2. 工作区改动清单

### 2.1 新增文件（9 个，均未跟踪）

除下表 7 个文件外，还有本文档 `docs/2026-12-27-engineering-tuning-handoff.md` 与架构/性能评估文档 `docs/2026-12-27-architecture-and-performance-assessment.md`。

| 文件 | 作用 |
|---|---|
| `scripts/output-root.mjs` | 构建输出根目录的唯一出处：`out = resolve(process.env.ZCODE_ADVISOR_DIST \|\| 'dist')`，未设置时与 HEAD 的 `dist` 相同 |
| `scripts/output-root.d.mts` | 上一个文件的类型伴随声明，让测试能以 TS 导入它 |
| `scripts/manifest-version.mjs` | `versionOf(text)` 与 `withVersion(text, version)`：只替换清单里 `"version"` 的值，保留原有排版；旧版本出现在多处时抛错 |
| `scripts/sync-version.mjs` | 挂在 `npm version` 生命周期上：`package.json` 升版后把两份检出清单改成同一版本，并 `git add` 这两份清单（不在 git 工作区内时只改写不暂存） |
| `src/core/version.ts` | `import pkg from '../../package.json' with { type: 'json' }`，导出 `version` |
| `test/built.ts` | 测试侧入口：`dist`、`market`、`built(...parts)` 都从共享输出根目录取路径 |
| `test/docs.test.ts` | 路线图门禁：反引号里的源码路径必须存在；`文件:符号`（及 `#` 分隔、带 `.` 符号段）锚点必须在词法剥离注释、字符串/模板散文与正则字面量及 YAML/Shell `#` 注释与引号串后的代码中出现；不得残留任意扩展名的行号锚点，并附词法与边界单测 |

### 2.2 删除文件（1 个）

| 文件 | 原因 |
|---|---|
| `scripts/build.d.mts` | 它的用途是让测试在进程内导入 `build.mjs`；空树暂存用例改成子进程之后，仓库里没有任何地方再导入它 |

### 2.3 修改的文件

**依赖与配置**

| 文件 | 改动 |
|---|---|
| `package.json` | 依赖全部升到当时最新并固定精确版本；新增脚本 `pretest`（`npm run build`）、`pretest:coverage`、`test:coverage`（带 `--test-coverage-include="src/**"` 与 `"widget/**"`）、`version`（`node scripts/sync-version.mjs`） |
| `package-lock.json` | 随依赖升级重算 |
| `tsconfig.json` | 加 `"resolveJsonModule": true` |

依赖的具体版本：`@modelcontextprotocol/ext-apps` 2.2.0、`@modelcontextprotocol/sdk` 1.32.3、`ipaddr.js` 2.5.0、`zod` 4.6.7；开发依赖 `@types/jsdom` 30.0.0、`@types/node` 26.6.12、`esbuild` 0.28.2、`jsdom` 31.3.0、`typescript` 7.1.2。

**构建脚本**

| 文件 | 改动 |
|---|---|
| `scripts/build.mjs` | 输出根目录从 `output-root.mjs` 取；暂存两份清单时用 `withVersion` 盖上 `package.json` 的版本并保留排版（HEAD 是原样复制）；最后的日志改回相对路径 |
| `scripts/build-relay.mjs` | 同样从 `output-root.mjs` 取输出根目录（HEAD 在这里写死 `dist`） |
| `scripts/bench.mjs` | 检测到 `ZCODE_ADVISOR_DIST` 已设置时直接报错，因为它只测仓库的 `dist/` |

**源码**

| 文件 | 改动 |
|---|---|
| `src/mcp/server.ts` | `new Server({ name, version })` 的版本号从 `version.ts` 取（HEAD 写死 `'0.3.0'`） |
| `src/ui/panel.ts` | 同上，`new App(...)` 的版本号从 `version.ts` 取；ext-apps 2.x 适配：`result.structuredContent as View \| undefined`；一条注释按 2.2.0 的实际类型（`unknown`）改写 |
| `src/ui/contract.ts` | `View` 加可选字段 `snapshot?: string` |
| `src/hooks/relay.ts` | `startRelay()` 的“从源码运行”分支改为 `join(out, 'relay.exe')`，从 `../../scripts/output-root.mjs` 导入 `out` |
| `widget/loader.ts` | `program()` 与 `trustedFile()` 改为导出并合并了平台判断；`connector()` 的“从源码运行”分支改为 `join(out, 'extension.js')`（HEAD 是相对源码的 `../dist/extension.js`） |
| `widget/launch.ts` | 删除本地的 `program()`，改为从 `loader.ts` 导入 |
| `widget/standalone.ts` | 删除本地的 `trustedFile()`，改为从 `loader.ts` 导入 |

**测试**

| 文件 | 改动 |
|---|---|
| `test/package.test.ts` | 版本一致性核对改为五处（`package.json`、锁文件两处、暂存后的两份清单）；对 `server.ts` 与 `panel.ts` 断言不得手写版本号字面量；空树暂存用例改为在检出的临时副本里用落后一个版本的清单与预置 `dist/` 哨兵构建，并通过跳过符号链接的全树快照比对断言输出根目录之外无任何新增或改动、暂存产物来自声明的 `out`；新增输出根目录解析用例、`npm version` 同步脚本用例 |
| `test/mcp.test.ts` | 从 `initialize` 握手结果读回 `serverInfo.version` 并核对 |
| `test/bridge.test.ts` | 新增 Host 头负向用例：伪造的 Host 必须得到 403，精确的 Host 才走到 401 |
| `test/debug.test.ts`、`test/hooks.test.ts`、`test/relay.test.ts` | 所有 `dist/` 路径改为从 `test/built.ts` 取 |

**工作流**

| 文件 | 改动 |
|---|---|
| `.github/workflows/ci.yml` | Node 22 与 26 矩阵，`fail-fast: false`，最后一步改为 `npm run test:coverage`，Actions 固定到 commit SHA |
| `.github/workflows/release.yml` | Actions 固定到 commit SHA；checkout 的 `ref` 取 `inputs.tag \|\| github.ref`；两个作业各加一步标签守卫，拒绝与 `package.json` 版本不一致的 tag（PowerShell 用 `-cne`，bash 用 `!=`，都区分大小写） |

**文档**

| 文件 | 改动 |
|---|---|
| `docs/roadmap.md` | 行号锚点改成 `文件:符号`；新增 §1「工程门禁加固（2026-12-27）」、§2「2026-12-27 整体 review 遗留」、裁决 D7；发版一致性门禁与版本号一致性测试门禁两行按现状改写 |
| `README.md`、`README.en.md` | 说明跑测试需要 Node 22.22.2 及以上的 22.x，`npm test` 会先自动构建；代理本身必须是回环或公网地址；「路线图与开发记录」一节加上本文档的链接 |

---

## 3. 已查明的问题与当前状态

### 3.1 typecheck 阻塞（已修复并验证）

- **原现象**：`npm run typecheck` 报 `src/hooks/relay.ts(12,21): error TS2307: Cannot find module '../../../scripts/output-root.mjs'`。
- **修复与验证**：已将 `src/hooks/relay.ts` 第 12 行改为 `'../../scripts/output-root.mjs'`；`npm run typecheck` 通过（退出码 0），并已通过 Node 26 / 22 完整门禁。

### 3.2 第二轮独立评审的 5 条发现（已全部修复并验证）

两轮独立评审都由已保存的 `independent-review` 工作流执行，完整报告由工作流生成。第二轮结论为不通过，其中高危项（`npm version` 发布提交遗漏清单）此前已关闭，其余 5 条现均已修复并通过全量门禁与定向变异验证：

| 编号 | 级别 | 议题 | 状态 |
|---|---|---|---|
| R2-1 | 中 | 设置 `ZCODE_ADVISOR_DIST` 后，测试仍直接读检出目录的 `dist/` | **已修并验证** |
| R2-2 | 低 | 空树暂存用例末尾的 ino / mtime 断言空转 | **已修并验证** |
| R2-3 | 低 | 路线图锚点规则仍有残留空转 | **已修并验证** |
| R2-4 | 低 | `panel.ts` 一条注释与 ext-apps 2.2.0 的类型不符 | **已修并验证** |
| R2-5 | 低 | 路线图「版本号一致性测试门禁」一行过期 | **已修并验证** |

**R2-1 修复与验证。** `widget/loader.ts` 的 `connector()` 与 `src/hooks/relay.ts` 的 `startRelay()` 的 `import.meta.url.endsWith('.ts')` 分支均已改为从 `scripts/output-root.mjs` 导入 `out` 并 `join(out, …)`。在无 `dist/` 的 `/tmp` 镜像上设置 `ZCODE_ADVISOR_DIST` 跑完整 `npm test` 与 `npm run test:coverage`（Node `26.3.0` 与 `22.24.0`），均为 360 / 351 / 0 / 9 且未在检出目录生成 `dist/`；变异验证 M1（将 `loader.ts` 退回 `../dist/extension.js`）立即触发 `test/bridge.test.ts` 失败。

**R2-2 修复与验证。** 删除了 `test/package.test.ts` 中对主检出 `built('hook.mjs')` 的空转断言；改为在临时检出副本中预置 `dist/hook.mjs` 与 `dist/marketplace/keep.txt` 哨兵文件，构建前后对临时根目录下除 `out` 以外的所有路径（跳过递归符号链接/junction，记录路径、类型、大小、ino、mtimeNs 与 SHA-256）做全树快照比对，并断言暂存的 `out/marketplace/dist/hook.mjs` 与 `out/hook.mjs` 逐字节一致。变异验证 M2（向 `out` 外写文件）、M3（暂存改从检出 `dist/` 读）、M4（`rmSync` 误删检出 `dist/marketplace`）全部变红杀死。

**R2-3 修复与验证。** `test/docs.test.ts` 引入状态机词法剥离器（`stripCode` / `stripYamlOrShell`）：剥离 JS/TS/C 的行注释、`/* */` 块注释、单/双引号串、模板字面量散文（保留 `${...}` 内代码与嵌套模板）及正则字面量（按前序 token 与控制流括号栈区分 `/` 除号与正则，附带 EOF 失步断言，全仓 71 个文件实测 0 失步且全部导出符号保留）；剥离 YAML/Shell 的 `#` 注释与引号串；统一反引号路径匹配覆盖带 `.` 的符号段、`#` 分隔锚点与空/畸形后缀；行号守卫去除固定扩展名白名单并支持 `:`/`#` 及可选 `L`/行区间（同时跳过外部 `https?://` URL）；新增 1 项单元边界测试（用例总数由 359 增至 360）。变异验证 M5–M10（行尾 `//` 注释、字符串散文、YAML `#` 注释、坏 `.` 锚点、坏 `#` 锚点、`.d.mts:2` 行号锚点）全部变红杀死。

**R2-4 / R2-5 修复与验证。** `src/ui/panel.ts` 注释与 `docs/roadmap.md` 描述及最新门禁计数（360 / 351 / 0 / 9）均已更新并随全量门禁复验通过。

### 3.3 本轮查明并已修复的问题

以下问题都在本轮被发现、修复，并做过变异验证（把修复撤掉，对应测试必须变红）。

| 问题 | 来源 | 修复 |
|---|---|---|
| `npm version` 的发布提交只收 `package.json` 与锁文件，同步脚本改写的两份清单不在提交里，Release 在标签检出上会被一致性测试卡死 | 第一轮评审，高危，独立复证成立 | `sync-version.mjs` 改写后 `git add` 两份清单。实测：一次性仓库里真实执行 `npm version 0.3.1`，发布提交恰好四个文件，按标签检出后 Node 22 下 `npm test` 为 359 / 350 / 0 / 9 |
| 对构建产物做版本号正则匹配的断言空转：命中的是 esbuild 内联进去的整个 `package.json` 对象 | 自查 | 换成从 `initialize` 握手读回 `serverInfo.version`；另加“源文件里不得出现版本号字面量”的守卫 |
| `build-relay.mjs` 用 `join(root, 输出根目录)`，Windows 上遇到测试传入的绝对路径会拼出非法路径；Linux 门禁走不到这个分支 | 自查 | 收成共享的 `scripts/output-root.mjs`，用 `resolve` 解析 |
| Release 工作流里 `actions/checkout` 固定的是旧版本残留的 SHA，注释却写 v4.4.0 | 自查 | 按 `git ls-remote` 核对结果改正 |
| `sync-version.mjs` 用 `JSON.stringify` 整份重写清单，一次升版会变成整份文件的格式噪音 | 顾问模型提醒后实测确认 | 改用 `manifest-version.mjs` 的最小替换 |
| 设置输出根目录后测试读写死的 `dist/marketplace`，对旧产物假通过 | 第一轮评审 | 测试统一从 `test/built.ts` 取路径 |
| 暂存清单的版本断言区分不了“盖版本”与“原样复制” | 第一轮评审 | 在检出副本里用落后一个版本的清单构建，断言逐字节相等 |
| 路线图锚点对 `bridge`、`quote` 空转；工作流作业锚点含连字符，正则匹配不到 | 第一轮评审 | 符号允许连字符；注释行与紧贴引号的词不算符号（仍有残留，见 R2-3） |
| PowerShell 标签守卫 `-ne` 不区分大小写，与 bash 的 `!=` 不一致 | 第一轮评审 | 改为 `-cne` |
| 构建用 `JSON.stringify` 重排暂存清单 | 第一轮评审 | 改用最小替换 |

### 3.4 本轮没有处理、留在路线图里的事项

- `redactMedia` 在长反斜杠串上呈二次方耗时（`src/core/redact.ts:escapedJsonBinaryHead`）。
- Cookie 与 Set-Cookie 头不在脱敏范围（`src/core/redact.ts:AUTH_KEY_CORE`）。
- ext-apps 2.x 面板在真实 ZCode Desktop 里的端到端验收；2.2.0 把握手能力里的 `availableDisplayModes` 标为弃用，这次没有改协议输出，等确认宿主读取的是哪一处再定。
- `src/core/version.ts` 的 JSON 导入会把整份 `package.json`（含 `scripts`、`devDependencies`）内联进 `dist/panel.html` 与 `dist/server.mjs`，约 700 字节。第二轮评审作为观察项提出，没有违反验收标准，本轮未处理。

---

## 4. 验证记录

**最新完整通过的门禁**（R2-1 至 R2-5 全部修完后实测，所有临时镜像已清理，主检出 `dist/` 未触碰）：

- **`npm run typecheck`**：通过（退出码 0）。
- **Node `26.3.0`**（无 `dist/` 的 `/tmp` 镜像 + `ZCODE_ADVISOR_DIST`）：`npm test` 与 `npm run test:coverage` 均为 **360 项测试 / 351 通过 / 0 失败 / 9 跳过**（覆盖率仅统计 `src/` 与 `widget/`：行 93.81% / 分支 89.53% / 函数 94.13%），结束后镜像内确认无 `dist/` 生成。
- **Node `22.24.0`**（`/tmp` 镜像）：先在无 `dist/` + `ZCODE_ADVISOR_DIST` 下 `npm test` 为 **360 / 351 / 0 / 9** 且镜像内无 `dist/` 生成；再在默认 `dist/` 下 `npm run test:coverage` 为 **360 / 351 / 0 / 9**（行 93.78% / 分支 89.54% / 函数 94.26%）。
- **定向变异与词法不变量校验**：针对 R2-1（M1）、R2-2（M2–M4）、R2-3（M5–M10）共 10 项变异体 **10/10 全部杀死**；`test/docs.test.ts` 词法器在仓库全部 71 个源码/测试/脚本/工作流文件上 0 失步、行数 1:1 保持且全部顶层导出符号保留。

**尚未实测的事项**（环境限制，请勿当成已验证）：

| 事项 | 原因 |
|---|---|
| Windows 相关路径：`build-relay.mjs` 在 win32 下使用绝对输出路径、junction 形式的 `node_modules` 链接、CI 的 Windows 矩阵、`startRelay()` 在 Windows 上读 `relay.exe` 的链路 | 本机是 Linux（`relay.ts` 已通过 typecheck 与静态核对，但运行时分支仅在 win32 执行） |
| PowerShell 版标签守卫 | 本机没有 `pwsh`，只做过静态审阅 |
| 两个工作流在 GitHub Actions 上的真实运行 | 没有触发；Actions 只用 `git ls-remote` 核对过 SHA |
| ext-apps 2.x 面板在真实宿主里的表现 | 只在 jsdom 与单元测试里验证过 |

---

## 5. 后续建议顺序

1. 当前工作区已静止且 R2-1 至 R2-5 全部闭环，可直接启动新一轮独立评审（注意保持评审期间工作区不再变动）。
2. 独立评审通过后，由用户决定是否暂存、提交与推送。推送含 `.github/workflows/*` 的提交需要 `~/.config/environment.d/60-zcode-api-keys.conf` 里的 PAT，普通令牌会被拒。

---

## 6. 勘误（2026-12-28，第三轮独立评审与验收方复核补录）

> 以下按验收清单 [2026-12-28-phase1-acceptance.md](./2026-12-28-phase1-acceptance.md) 附录 A.3 追加，不改写上文历史记录行。

1. **第 4 节 Node 22 覆盖率**：上文「行 93.78% / 分支 89.54% / 函数 94.26%」为一次采样；2026-12-28 三次独立实测（两次第三轮评审镜像、一次验收方镜像）均为「行 93.78% / 分支 89.53% / 函数 94.13%」。差异约等于 1 个函数加 1 个分支；成因推断为 `widget/procfs.ts` 中仅在进程目录于扫描间隙消失时触发的 `.catch` 回调随活动进程集合变化（未做定向实验）。
2. **第 2.3 节 `docs/roadmap.md` 改动摘要**：漏记了该批 diff 实际新增的测试规则条目、基线句更新、第 2 节与第 6 节引言，以及两条已否决记录（进程内微缓存、朴素单遍去重）。
3. **第 3.4 节遗留事项列表**：上文仅列了两处产品缺陷；`docs/roadmap.md` 第 2 节「2026-12-27 整体 review 遗留」实际登记了六项（`redactMedia` 二次方耗时、Cookie 与 Set-Cookie、ext-apps 2.x 面板真机验收、折行参数化 `Authorization` 续行漏脱敏、兜底重扫吞 `</tool_call>`、README 对 `off` 模式的口径）。
4. **第 3.2 节变异 M1 的生效边界**：M1 仅在「无 `dist/` 的镜像加 `ZCODE_ADVISOR_DIST`」条件下被 `test/bridge.test.ts` 杀死；默认环境（检出目录有 `dist/`、未设变量）下全量 360 项测试仍全绿，已作为低级别测试债登记进 `docs/roadmap.md` 第 3 节（详见 [2026-12-28-phase1-acceptance.md](./2026-12-28-phase1-acceptance.md) 附录 A.2）。
