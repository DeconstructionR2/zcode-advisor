# ZCode Advisor

[简体中文](README.md) · [MIT](LICENSE) · [Notices](THIRD_PARTY_NOTICES.txt)

An independent local plugin using the official ZCode plugin interfaces, targeting ZCode Desktop 4.2.0 on Windows x64. It is not a built-in service or a published official marketplace listing. The default is **off**. The MCP Apps panel and slash command do not depend on the Composer widget.

**Disclosure and billing:** When enabled, the selected external provider can receive system instructions, visible messages, reasoning, tool inputs and results, code and screenshots. Use only in sessions approved for disclosure. PreToolUse allows the named Advisor tool as specified, so do not expect a separate approval before every transmission. Automatic reviews also contact the provider directly. Testing connectivity sends a small real request without conversation history. Never put credentials in chat or command arguments. Redaction cannot identify every confidential value.

## Build and install

Use Node 22.23.4 or compatible, npm and Windows x64 MinGW-w64 GCC (`CC` may specify the absolute path to `gcc.exe`). GCC is build-only. Make Node 22.16+ available on the Desktop process PATH for stdio and standalone hook fallback. An older global CLI is not the Desktop runtime.

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run bench
```

The installer copies entire source trees. Use the staged **`dist/marketplace`** folder, not the full checkout. It bundles dependencies and notices, excluding development files. A non-Windows build stages ordinary Node process hooks instead of the Windows relay. Tests use isolated fixtures, real WAL/stdio/HTTP and a local CONNECT proxy, not paid calls. For the temporary TLS certificate use Node 22.23.4 or compatible and OpenSSL on PATH (bundled with Git Bash). The Windows benchmark times 200 fresh processes after warmup and verifies step counts and zero consultations. Inspect the distribution rather than treating exit status as a latency guarantee.

1. Desktop **Plugin Marketplace → Add → Add Plugin Marketplace**: paste the absolute staged folder. Install `zcode-advisor@dev-zcode-advisor` from **Personal → dev-zcode-advisor → Advisor**. Check **Settings → Plugins**. Updates require a rebuild, marketplace source refresh, and installed plugin update/reinstall.
2. Start a new local task and open **Advisor** in the side panel. Approve its initial read. Import ZCode providers or add one manually. Check the API prefix, protocol, exact model ID, window, vision and effort settings. OAuth and keychain secrets are not extracted. Use `${ENV_VAR}` visible to the plugin processes, or a password input when WebCrypto is available. The latter sends RSA-OAEP ciphertext through the host; use an environment reference for long credentials. Use a new provider ID to change an authenticated endpoint.
3. Select an advisor and effort, test connectivity, then enable a mode. The effort control adapts to protocol and model capabilities (`none`, `default`, `switch`, or distinct `tiers`) and guides manual setup for unrecognized models; connectivity tests also flag same-model conflicts. A session change also updates the new-session default; a draft changes only the default. SessionStart freezes this choice once, while resumed compacted sessions detect new compaction markers and trigger a forced check on the next step. Turning Advisor off or changing model/effort revokes and cancels any in-flight review so stale advice cannot block delivery. Enabling tool/hybrid during a session injects guidance once on the next prompt, rearming after compaction or disabling it. `/zcode-advisor:advisor` and `/zcode-advisor/advisor` work too. Status and settings commands preserve unreviewed work, skip the following Stop review, and stay out of the sidecar.

| Mode | Explicit tool | Mid-turn review | Stop |
|---|---|---|---|
| off | No request | Never | Pass |
| tool | Enabled | Never | Pass |
| proactive | Disabled | Every N steps or after compaction | Review outstanding work |
| hybrid | Enabled | Optional, off by default | Review only outstanding work |

`/advisor status`, `/advisor model providerId/modelId high`, `/advisor on`, `/advisor off`, `/advisor mode hybrid`, `/advisor steps 3`, `/advisor mid on`, `/advisor mid off`, `/advisor ask`. Settings are applied from the host's expanded command at UserPromptSubmit. N defaults to 5 and accepts integers from 1 to 30. A new prompt, explicit consultation or review resets the counter. Non-advisor tool failures count; duplicate IDs do not.

**Acceptance trial:** In Hybrid, ask: “Read README.md, identify the default mode, then call advisor once and answer without further tool calls.” Expect one tool audit record and no duplicate final charge. In a new turn perform one tool step without consulting: expect a final review. In Proactive with N=2 read two files. Expect one check after step two. `NO_CONCERNS` is silent. Unsupported completion claims can cause `decision: block`; a repeated Stop without new work passes. Check the ledger for duration, session-wide input/output, cache hit rate, unreported usage indicators, valid latest advice summary, and expandable sanitized full originals (not a monetary estimate). Non-English prose is recorded as `non_english` without injecting stale or foreign reviews. Automatic failures are recorded and do not block the main turn.

## Composer Advisor button

When Desktop runs under **zcode-pro**, the plugin service automatically reuses `127.0.0.1:9333` (override with `ZCODEPRO_CDP_PORT`). Click **顾问** immediately left of the main model picker. The button remains visible when off and shows the advisor model when enabled. New and reloaded windows reconnect automatically. No extra debugger or launcher is started. Without an existing debugger, use the official panel or `/advisor`. To disable automatic attachment, set `ZCODE_ADVISOR_COMPOSER=0` before restarting Desktop.

Only use a trusted loopback debugger. Never expose it to other machines. The loader verifies the main window and ZCode preload API before sending the token. Manual loaders use explicit `ZCODE_PLUGIN_DATA` below your home directory or find the single live PID among `~/.zcode/cli/plugins/data/zcode-advisor@*/bridge.json`. Multiple live descriptors require an explicit path. Do not copy or display `bridge.json`.

- **Manual check:** `node dist/zcode-pro.mjs --once` attaches to current windows.
- **Standalone one-click launcher (without zcode-pro):** fully exit existing ZCode instances and run `dist/start-advisor.cmd` (which runs `dist/standalone.mjs`) to start ZCode Desktop on `127.0.0.1:9335` and attach the Composer button automatically, or reuse an already verified loopback debugger (`9335` / `9333` / `ZCODEPRO_CDP_PORT`). For a manual persistent watcher, run `node dist/cdp.mjs --port=9335` (supports `--once`). If debugging is disabled use the panel. Stop both automatic and manual loading and reload to remove the widget.
- Verify the button immediately left of the model trigger in split panes, draft inheritance, theme changes and session-specific pulsing. Open the full ledger in the popover. There is no stable public Composer API for opening the native sidebar. The widget uses only authenticated loopback HTTP/SSE. The official panel uses app-only tools and a short-lived read resource.

## Boundaries

- State lives in `${ZCODE_PLUGIN_DATA}` (development fallback `~/.local/share/zcode-advisor`): `config.json`, user-only `secrets.json` (plaintext or environment references; not disk encryption), `state.sqlite` for pending calls, counters, leases, history and cache cuts, hashed per-session JSONL, `bridge.json` and `relay/`. Local sidecar recording continues in Off mode for recovery. Data may be sensitive and has no automatic retention expiry.
- The host database uses `mode=ro` plus `readOnly:true`. The resident compaction probe retains no transaction; complete snapshots close before attachments or network work. Only provider-visible messages are forwarded; synthetic user records use `<runtime_context>`. JSONL fallback replays at most the last 16 MiB and both live hook merges and sidecar replay preserve tool screenshots and `zcode-artifact://` images, though sidecar cannot recreate full reasoning or system instructions. Image caps: 12 files, 5 MiB each and 16 MiB total. Ingestion keeps only high safety ceilings (8 MiB per row, 48 MiB total history) so long-context models trim primarily by window budget rather than premature per-field truncation. Window estimates use UTF-8 bytes; mandatory context that cannot fit yields overflow. The requested `[omitted N messages]` replaces the longer upstream wording. Messages uses at most four explicit cache cuts. English output is instructed and validated on prose (preserving quoted requirements and code), with advice capped at 300/199 words and full sanitized originals stored separately in the ledger.
- Use versioned prefixes such as `/v1` for Chat and Responses. Messages appends `/v1/messages` to a service root or `/anthropic`. Gemini uses `generateContent` (default `/v1beta`). `api.minimaxi.com/anthropic` uses MiniMax Messages. Legacy `kind: openai` defaults to Responses only on `api.openai.com`, otherwise Chat (including DeepSeek). Explicit Responses remains unchanged. Reimport preserves previously saved protocols; correct old misclassifications in the provider editor without replacing credentials.
- Prefer HTTPS. `HTTP_PROXY` and `HTTPS_PROXY` select HTTP forwarding or HTTPS CONNECT with origin certificate checks. Lowercase variants and `NO_PROXY` hosts, suffixes, ports and `*` are supported. Use only trusted proxies: they resolve destination names. No direct retry on failure. Explicit `127.0.0.1`, `localhost` and `[::1]` gateways always go direct. Direct DNS answers are pinned and support Clash/mihomo `198.18.0.0/15` Fake-IP for hostnames only. Other private destinations, metadata addresses, reserved literals and redirects are rejected.
- Custom option expressions are not executed. Google Interactions is not treated as Gemini. MiniMax Chat uses `reasoning_effort`, Messages uses `output_config.effort`. Kimi can use `thinking` or explicit effort. A shared main model requires distinct transmitted tiers, not an on/off switch. If the main effort is unknown, explicitly select `high`, `xhigh` or `max`. No substitution on missing credentials, unsupported selection, timeout, cancellation or a provider model mismatch.
- ZCode has no external `beforeLlmCall`; mid-turn checks use PostToolUse attachments. Tool inventory is server-wide: only `advisor` is model-facing, gated by mode at execution. PreToolUse injects the host identity and creates a single-use binding, never a global last-session guess. The default 180-second timeout reserves three seconds for hook cleanup.
- Windows uses an authenticated user-only pipe and an isolated Node fallback before submission. No automatic replay after a lost reply. **15 ms is a target, not a guaranteed process-start bound.** The unit test measures dispatcher latency; `npm run bench` measures spawn to close, including OS scheduling and disk overhead.

Upstream: [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b) and [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2).
