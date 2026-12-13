# ZCode Advisor

[English](README.en.md) · [MIT](LICENSE) · [上游许可](THIRD_PARTY_NOTICES.txt)

使用 ZCode 官方插件接口的独立本地插件，不是 ZCode 内置服务或官方市场已发布条目。目标为 Windows x64 的 ZCode Desktop 4.2.0。默认 `off`，不绑定或借用主模型的凭据。侧栏、命令和评审无需前端挂件。

**使用前先确认数据边界。** 启用后，所选供应商会收到会话系统提示、可见历史、模型思考、工具输入及结果，可能包括代码和截图。仅在允许对该供应商披露这些数据的会话中开启。工具咨询按设计由 PreToolUse 对指定的 advisor 工具返回 `allow`，可能不再逐次弹出授权；自动巡检和终审直接请求顾问。测试连通性是独立的真实请求，可能计费，但不带会话。不要把密钥粘贴进聊天、命令或测试任务。凭据脱敏不能识别业务数据中的全部机密。

## 构建和安装

开发使用 Node.js 22.23.4、npm、Windows x64 MinGW-w64 GCC（仅编译 `native/relay.c` 时需要；可用 `CC` 指定 `gcc.exe` 绝对路径）。运行时建议确保启动 Desktop 的 PATH 上有 Node.js 22.16+，特别是 MCP 未就绪时的 Hook 回退；不要用旧的独立 PATH `zcode` 版本判断 Desktop 能力。

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run bench
```

`dist/marketplace/` 是可安装目录，按白名单打包，含完整依赖和许可，不带 `node_modules`、工作区数据或 `.git`。源码根清单也有效，但宿主会复制整个源目录，建议只添加精简目录。非 Windows 构建的市场使用 Node 进程 Hook；未对其他平台作时延承诺。`npm test` 使用本次构建产物和隔离临时数据，不调用收费服务。代理测试用本地 HTTP 服务和临时 TLS 证书，测试环境需 Node 22.23.4 或兼容版本及 PATH 中的 OpenSSL（Git Bash 自带）。`npm run bench` 在 Windows 启动真实 stdio 服务及 200 个计时子进程，检查步数和请求数；打印耗时分布，不以退出码表示速度达标。

1. Desktop **插件市场 → 添加 → 添加插件市场**，粘贴 `dist/marketplace` 的绝对路径。进入 **个人 → dev-zcode-advisor → 顾问 · Advisor** 安装 `zcode-advisor@dev-zcode-advisor`。在 **设置 → 插件** 查看是否启用。不要编辑安装缓存。
2. 新建本地会话，打开右侧插件面板 **Advisor**，允许首次读取。选择 **导入 ZCode 供应商** 或在 **供应商与凭据** 中新增。核对目标地址、协议、模型、上下文、图片能力和推理档位。OAuth / 系统密钥链不会被解密；缺失凭据时填写 `${ENV_VAR}` 或通过支持 WebCrypto 的密码框录入密钥。变量须对实际运行插件的进程可见。密钥用 RSA-OAEP 加密穿过 App 工具链，超过单次加密长度时请用环境变量。已保存凭据的供应商如需换地址，请用新 ID。
3. 先选模型、推理强度并测试连接，再开启模式。推理强度控件会按协议与模型声明区分「不传推理参数」「协议默认」「仅开关」「独立档位」，对未声明能力的模型提供配置提示；测试连接同时校验当前顾问与主模型是否满足独立档位要求。真实会话修改同时更新该会话和新会话默认值；`draft` 只改默认值。SessionStart 冻结默认值，不重新覆盖恢复的会话；恢复已压缩会话时会识别新压缩标记并在下一步触发强制巡检。切换关闭模式或更换顾问模型/档位会立即中止并作废在途评审。会话中途切到 `tool` 或 `hybrid` 后，下一条提示会补发一次 `<advisor>`，无须重开会话。压缩或关闭再启用后会重新注入。兼容 `/zcode-advisor:advisor` 和 `/zcode-advisor/advisor`；状态与配置命令不清空未审步骤、不触发紧随其后的 Stop 终审，也不写入侧写轨迹。
4. 更新时重建，**插件市场 → 市场源 → 刷新该市场**，再在个人市场更新或重新安装。刷新源不等于更新已安装副本。

## 模式、命令和验收

| 模式 | 主动工具 | 中途巡检 | Stop 终审 |
|---|---|---|---|
| `off` | 不请求 | 无 | 无 |
| `tool` | 有；首轮注入英文 `<advisor>` | 无 | 无 |
| `proactive` | 禁用 | 每 N 步，压缩后优先 | 有未审工作才调用 |
| `hybrid` | 有 | 默认关闭，可开启 | 有未审工作才调用 |

- `/advisor` 或 `/advisor status` 查看选择。`/advisor model providerId/modelId high` 绑定已有目录项；`/advisor on` 开启工具模式，`/advisor off` 关闭，`/advisor mode hybrid` 切换。`/advisor steps 3` 设置间隔（默认 5，整数 1–30）；`/advisor mid on` 或 `mid off` 切换混合模式中途巡检。`/advisor ask` 在 tool / hybrid 下让主模型调用无参工具。设置通过 UserPromptSubmit 解析官方展开后的命令，不执行聊天中的 shell 代码。
- 试用：在 Hybrid 下发送“请用 Read 查看 README.md，核对第一段说的默认模式，最后调用一次 advisor，不再使用其他工具，然后用中文回答。”应在账本看到一次工具咨询、无重复终审。下一轮让主模型读文件但不咨询，应有一次 `final`。若返回 `NO_CONCERNS` 不注入；有实质问题时 Stop 返回 `block` 和英文原因，无新步骤再次 Stop 直接放行。ZCode 最多连续打回三次。
- 设 Proactive、N=2，让主模型依次读取两个不同文件。第二个非顾问工具步骤后检查账本，确认计数归零。再让它做一个工具步骤并故意声称做过未做的验证，检查是否出现终审和纠正。模型是否识别某项错误具有随机性；自动测试另用确定性响应验证阻断。新用户输入、工具咨询、自动评审均重新计数。失败步骤也侧写并按调用 ID 去重。
- 如测试限流、超时、无效凭据或主模型冲突，确认主轮未中断，历史有对应状态。无效凭据不要用真实密钥试错。顾问输出强制英文提示并进行英文正文校验（保留引号与代码块原语），非英文回复会记入 `non_english` 且不注入主轮；工具/自动建议本地分别限制为 300/199 词，脱敏后的完整原文独立保存在账本中按需展开，主模型仍按用户语言交付。账本直接统计完整会话的输入、输出、缓存命中与命中率及耗时，未报告用量明确标为未知，最近建议摘要仅展示最近有效顾问建议，不估算不同供应商的货币价格。

## 对话栏顾问入口

使用 **zcode-pro** 启动 Desktop 后，插件服务会自动复用 `127.0.0.1:9333`（可用 `ZCODEPRO_CDP_PORT` 指定其他端口），在主模型选择器左侧显示「顾问」。点击即可查看和切换本会话设置。关闭时也保留入口；开启后显示顾问模型。新窗口和重载页面会自动恢复，不必再单独启动脚本。没有现成的调试端口时，插件不会自行开启端口或重启宿主，官方侧栏和 `/advisor` 仍可用。要停用自动加载，请在启动 Desktop 前设置 `ZCODE_ADVISOR_COMPOSER=0` 并重启。

仅使用可信的本机调试端口，不要暴露到局域网。传递令牌前会核对主窗口及 ZCode 预加载接口。手动加载器优先使用 `ZCODE_PLUGIN_DATA`，否则在 `~/.zcode/cli/plugins/data/zcode-advisor@*/bridge.json` 中选择唯一存活的描述文件。多实例时指定主目录下的绝对目录。不要复制、打印或手工传递令牌。

- **手动验证**：运行 `node dist/zcode-pro.mjs --once`，只挂载当前窗口。
- **独立一键启动（不依赖 zcode-pro）**：退出已有 ZCode 实例后，直接双击或运行 `dist/start-advisor.cmd`（调用 `dist/standalone.mjs`），以 `127.0.0.1:9335` 可信本机调试端口启动 ZCode Desktop 并自动挂载对话栏入口；如已在受信任端口（`9335` / `9333` / `ZCODEPRO_CDP_PORT`）运行则直接复用。如需手动常驻监听，也可使用 `node dist/cdp.mjs --port=9335`（支持 `--once`）。如果宿主禁用远程调试，使用官方侧栏。若要移除挂件，请同时停用自动加载和手动加载器，再刷新工作区窗口。
- 只接受生产 `file:` 工作区页，拒绝预览及更新窗。核对模型选择器左侧的信号图标，分屏切换、草稿继承、主题、评审脉冲及摘要。挂件内可以展开完整账本；宿主未提供从 Composer 直接打开官方侧栏的稳定 API。面板使用 App-only 工具和短期会话只读资源，挂件仅走带 Bearer 的 127.0.0.1 HTTP/SSE，不使用外网脚本。

## 存储与边界

- `${ZCODE_PLUGIN_DATA}`（独立开发缺省 `~/.local/share/zcode-advisor`）：`config.json`、`secrets.json`（明文或变量引用，并非磁盘加密）、`state.sqlite`（短事务维护一次性 pending 绑定、步数、租约、账本、缓存边界）、按会话哈希命名的 JSONL、`bridge.json` 和 `relay/`。密钥和令牌文件在写入前限制当前用户访问。侧写日志即使关闭顾问也会本地记录 Hook，便于之后恢复历史；包含敏感内容，未自动过期。不要发布数据目录。
- 宿主 `~/.zcode/cli/db/db.sqlite` 用 URI `mode=ro` 和 `readOnly:true`，不更改日志模式。常驻探针只执行短 SELECT，不持有事务；完整快照在图片读取及网络前关闭。仅转发 `providerVisibility === "visible"`，非真实用户来源单独标为 `<runtime_context>`。数据库不可读或结构漂移时显示侧写提示；JSONL 最多回放末尾 16 MiB，实时 Hook 补录与侧写回放均支持还原工具返回的图片与 `zcode-artifact://` 截图，但侧写不能重建原始系统提示或全部思考。
- 每次最多 12 张图、每张 5 MiB、合计 16 MiB。同会话附件限制路径与文件类型。单条数据与历史总读取仅保留保护性安全上限（单行 8 MiB、总读取 48 MiB），正常长文本优先由顾问上下文窗口预算决定裁剪，预算用 UTF-8 字节估算而非精确分词。放不下固定头、任务和尾部时报告超窗。尾注不缓存，Messages 最多标记四个断点。按用户约定使用 `[omitted N messages]`，与上游较长的标记措辞不同。
- Chat（含 MiniMax、Kimi）和 Responses 地址通常包含 `/v1`；Messages 填服务根或 `/anthropic`，自动补 `/v1/messages`；Gemini 使用 `generateContent`，默认 `/v1beta`。`api.minimaxi.com/anthropic` 使用 MiniMax Messages；旧版 `kind: openai` 仅 `api.openai.com` 默认 Responses，DeepSeek 等第三方默认 Chat。显式 Responses 不变。重导不会覆盖已有协议，若旧记录有误，请在面板手动改协议并保留密钥。
- 优先 HTTPS。按协议读取 `HTTP_PROXY` / `HTTPS_PROXY`，支持小写和 `NO_PROXY`（主机、域名后缀、端口、`*`）。HTTP 明文转发，HTTPS 使用 CONNECT 并验证顾问服务器证书。代理负责解析目标域名，只使用可信代理；代理失败不会改为直连。明确配置的 `127.0.0.1`、`localhost`、`[::1]` 网关始终直连。直连固定校验过的 DNS 地址，接受域名解析得到的 Clash/mihomo `198.18.0.0/15` Fake-IP，但不接受该网段的裸 IP、其他私网、云元数据地址或重定向。
- 不执行宿主动态参数表达式，Google Interactions 不冒充 Gemini。MiniMax Chat 映射 `reasoning_effort`，Messages 映射 `output_config.effort`；Kimi 可配置 `thinking` 或 effort。同供应商同模型要求能实际发送不同档位；主模型档位未知时，仅允许显式 `high`、`xhigh` 或 `max`，仅开关思考不算档位。无目录匹配、无凭据或不同响应模型均不改投主模型。
- ZCode 不提供 `beforeLlmCall`，使用 PostToolUse；`additionalContext` 是工具附件。MCP 工具目录按服务器而非会话共享，只有 `advisor` 对模型可见，off/proactive 在执行时拒绝。PreToolUse 和一次性 pending 记录绑定会话，不凭最近会话猜测。超时默认 180 秒，Hook 请求预留 3 秒收尾。自动评审失败只记账、放行，不生成假建议。
- Windows 原生中继用当前用户私有命名管道和双向认证转交常驻分发器，MCP 不可用时回退独立 CLI，提交后丢回复不重试。**15 ms 仅是目标，非每次启动保证**；系统创建进程、调度、磁盘、冷启动及长历史都会影响。`npm test` 测进程内，`npm run bench` 测 spawn 至 close。

参考 [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b) 与 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2)。
