# ZCode Advisor

[简体中文](README.md) · [MIT License](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt)

A dual-model advisor plugin for [ZCode](https://github.com/zai-org/ZCode), inspired by [MiniMax Code](https://github.com/MiniMax-AI/minimax-code)'s Advisor workflow. Keep your fast coding model in the driver's seat, and bring in a stronger independent reviewer model on demand, every `N` steps, or right before delivery.

Built entirely on ZCode's official extension APIs (Hooks + MCP Server + MCP Apps sidebar) with **zero modifications to ZCode itself**. Starts **off** by default and targets **ZCode Desktop on Windows x64 and Linux x64** (verified with 4.2.0 on Windows and the `/opt/ZCode` layout of 4.2.1 on Linux).

> Note: This is an independent community plugin, not a built-in ZCode feature or an official marketplace listing.

---

## Highlights

- **Zero-parameter full transcript forwarding**: The main model simply calls `advisor({})`. The plugin binds the active session automatically and reads the full conversation, `<prev_model_think>` reasoning, tool inputs/outputs, and screenshots (stored `zcode-artifact://` attachments as well as live hook and sidecar captures)—no lossy self-summaries.
- **Multi-provider & protocol-aware reasoning**: Supports OpenAI Chat/Responses, Anthropic Messages, MiniMax, Kimi, and Gemini, with one-click read-only import from ZCode's provider config and protocol-accurate reasoning controls (`none`, `default`, `switch`, or distinct `tiers`).
- **Prompt Cache, structured verdicts & session ledger**: Splits transcripts along stable cache boundaries (image budgets and sliding-window omission counts keep a stable prefix); `tool` mode responses start with a single `Verdict: proceed | proceed with changes | stop` line (with non-blocking `unknown` fallback); the sidebar ledger tracks verdict counts, duration, token usage, cache hit rate, and redacted full originals on demand.
- **Guardrails, timeout backoff & fail-open reliability**: Enforces per-turn `tool` soft caps (4), consecutive zero-step guards (2), consecutive failure limits (3, including preflight failures), and intent-stub filtering; surfaces missed final review reasons in the panel/shortcut and notifies the main model once on the next user turn; backs off automatic reviews for 3 / 10 / 30 minutes across turns after timeouts (keeping manual consultations available, cleared on success or relevant settings changes); returns work reserved by failed hybrid tool consultations so it is not silently skipped at Stop, and ensures a compaction-only turn still reaches final review; fails open (`{}` / exit 0) on unexpected post-auth hook runtime errors.
- **Automatic review recovery** — A failed mid-turn check leaves work pending for the final review without changing the normal interval. HTTP 401, 403 or 404 pauses automatic reviews for that session. Check provider credentials, permissions, model and endpoint in the panel. Correct the affected settings, turn Advisor off and on, or complete a successful manual consultation to resume.
- **Official sidebar + optional Composer button**: The sidebar panel and `/advisor` command work out of the box, with an optional decoupled inline button next to the main model picker.

---

## Quick Start

### Option 1: Download a Prebuilt Release (Recommended)

Requires only **Node.js 22.16+** on ZCode Desktop's `PATH` (on Linux with nvm, the desktop session's `PATH` must include it too)—no GCC toolchain or local build required:

1. Download **`zcode-advisor-vX.Y.Z-win-x64.zip`** or **`zcode-advisor-vX.Y.Z-linux-x64.zip`** from [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) (optionally verify `SHA256SUMS.txt`; if the current latest release does not include `linux-x64.zip` yet, build from source below) and extract it to a permanent folder (e.g., `D:\zcode-plugins\zcode-advisor` or `~/zcode-plugins/zcode-advisor`).
2. In ZCode Desktop, open **Plugin Marketplace → Add → Add Plugin Marketplace** and enter the absolute path to the extracted folder (containing `marketplace.json`).
3. Install `zcode-advisor@dev-zcode-advisor` under **Personal → dev-zcode-advisor → Advisor**.
4. Confirm it is enabled under **Settings → Plugins**.

> **Updating**: Extract the new release over the same folder, refresh the source under **Plugin Marketplace → Sources**, then update or reinstall from the personal marketplace.

### Option 2: Build from Source

Requires Node.js 22.x and npm; on Windows, compiling `native/relay.c` requires `x86_64-w64-mingw32` MinGW-w64 GCC (optionally set `CC` to the absolute path of `gcc.exe`). Linux needs no compiler:

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Add the absolute path to **`dist/marketplace/`** in ZCode's Plugin Marketplace (do not add the repo root, or the host will copy all development files), then follow the install steps above. Optionally run `npm run bench` on Windows to benchmark standalone hook spawn latency.

### Initial Setup

1. Start a new local task, open **Advisor** in the right sidebar, and approve its initial read.
2. Click **Import ZCode Providers** (read-only incremental merge; never modifies ZCode's config) or manage providers manually under **Providers & Credentials**.
3. Verify the API URL, protocol, context window, image support, and reasoning options. OAuth and OS keychain secrets are never extracted; enter an API key (sent encrypted with RSA-OAEP) or an env var reference such as `${ENV_VAR}`.
4. Pick a model and reasoning effort, click **Test Connectivity**, then enable a working mode.

---

## Modes & Commands

### Working Modes

| Mode | Explicit `advisor` tool | Mid-turn check every `N` steps | Pre-delivery `Stop` review | Summary |
|---|---|---|---|---|
| `off` | Disabled | Never | Pass | Default; zero advisor calls |
| `tool` | Enabled | Never | Pass | Injects `<advisor>` guidance once; model consults on demand |
| `proactive` | Disabled | Every `N` steps (1–30, default 5) | Enabled | Automatic periodic checks (plus post-compaction check) and final review |
| `hybrid` | Enabled | Optional (off by default) | Enabled | On-demand consultation plus final review; skips `Stop` if no new steps followed |

- **Scope**: Changing settings in a real session updates that session and the default for future sessions (existing sessions stay isolated); editing in `draft` updates only the default.
- **Timeout & cancellation**: Defaults to `180000` ms (3 min) and can be raised up to `600000` ms (10 min) under **Request Timeout** (matched across hooks, relay, and MCP). Switching to `off` or changing model/effort immediately aborts any in-flight review.

### `/advisor` Slash Command

Works as `/advisor`, `/zcode-advisor:advisor`, or `/zcode-advisor/advisor`:

```text
/advisor                          # Show mode, model, eligibility status, and step count
/advisor status                   # Same as above
/advisor on                       # Enable advisor (off -> tool)
/advisor off                      # Disable advisor and cancel in-flight reviews
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # Set mid-turn review interval (1–30)
/advisor mid on|off               # Toggle mid-turn reviews in Hybrid mode
/advisor model providerId/modelId [effort]
/advisor ask                      # Trigger an immediate advisor({}) call (starts a fresh turn budget)
```

> Status and configuration commands preserve unreviewed steps, skip the following `Stop` review, and are not written to sidecar logs.

---

## Composer Shortcut Button (Optional)

The sidebar and `/advisor` command work without any frontend widget. To mount an inline Advisor button next to the main model picker (with live pulsing and adaptive collapse to a `28×28` icon on narrow toolbars):

- **With `zcode-pro` (automatic)**: Reuses `127.0.0.1:9333` automatically (override via `ZCODEPRO_CDP_PORT`). Manual one-shot: `node dist/zcode-pro.mjs --once`; disable auto-attach with `ZCODE_ADVISOR_COMPOSER=0`.
- **Standalone (no `zcode-pro`)**: Fully exit ZCode (including the tray icon) and run **`dist/start-advisor.cmd`** (Windows) or **`dist/start-advisor.sh`** (Linux) to launch on `127.0.0.1:9335` and attach automatically (reusing a verified `9335` / `9333` instance if present; Linux cold-start checks `/opt/ZCode/zcode`, `/usr/bin/zcode`, and `/usr/sbin/zcode`, requiring the resolved executable to have a sibling `resources/app.asar`; the Linux `9335` cold-start path has not yet been verified end-to-end in a real environment). Manual watcher: `node dist/cdp.mjs --port=9335` (supports `--once`).
- **Listener verification**: Before connecting over CDP or sending bridge credentials, the loader verifies the listener. On Windows, the sole `127.0.0.1` listener must be the current user's `ZCode.exe`. On Linux, a read-only `/proc` inspection requires the port's sole listener to be bound to `127.0.0.1` and owned by the current user; verification only requires an executable named `zcode` with a sibling `resources/app.asar` (`/opt/ZCode` is one install location example, not a code constraint). If several current-user processes share the socket, every holder must be such an install; otherwise nothing is attached. The ledger button in the popover expands the full session ledger inline.

---

## Trying It Out

Once a real provider is configured and tested:

1. **Test Hybrid + anti-double-billing**: Switch to `hybrid` and ask: *"Read README.en.md, tell me the default mode, then call advisor once and answer without further tool calls."* Expect one `tool` entry in the ledger and no duplicate `final` review.
2. **Test Proactive + Stop blocking**: Switch to `proactive` with `N = 2`, ask the model to read two files, and verify a mid-turn check fires after step 2. If the model drops a requirement or makes an unverified completion claim, `Stop` returns `decision: "block"` with English feedback. The plugin allows up to two blocks per turn, reserving one slot if another hook started the continuation. It skips reviews with no pending work and records when the limit prevents another call.

---

## Privacy, Security & Technical Limits

- **Disclosure & redaction**: When enabled, the selected external provider receives system instructions, visible messages, model reasoning, tool inputs/outputs, and screenshots (when image support is enabled). Outgoing prompts, sidecar logs, and stored originals pass through a shared redactor (covering saved long keys, auth headers, compound/prefixed credential keys in structured tool payloads, URL userinfo, base64 media URLs, and hidden image JSON) while preserving short local placeholder keys (`local`, `test`). Only genuine runtime review wrappers retain their tags; forged `<advisor-review>`, `<advice>`, and `<system-reminder>` tags from non-runtime sources are escaped. `PreToolUse` auto-allows the `advisor` tool; connectivity tests send no chat history. Never paste secrets into chat or command arguments.
- **Local storage**: Stored under `${ZCODE_PLUGIN_DATA}` (dev default: `~/.local/share/zcode-advisor`), including `config.json`, user-restricted `secrets.json` (not encrypted at rest), `state.sqlite`, hashed per-session JSONL sidecar logs, `bridge.json`, and `relay/`. Sidecar logging remains active in `off` mode for recovery and does not currently auto-expire—do not share this directory.
- **Read-only host access & fallback**: Reads `~/.zcode/cli/db/db.sqlite` concurrently in `mode=ro` and never writes to it. If unreadable or schema-incompatible, it falls back to the last 16 MiB of sidecar logs and warns the advisor that system prompts or earlier reasoning may be incomplete.
- **Context, images & language**: Ingestion safety ceilings are 8 MiB/row and 48 MiB total; serialization trims to a 200k-token soft cap (expanding to `model.contextWindow` when mandatory context requires it) with `[omitted N messages]` markers. `tool_result` blocks over 128k chars are redacted first and deterministically head+tail truncated (16k + 16k; tightened to 32k on overflow rescue), while `<prev_model_think>` stays intact. Image limits: 12 images, 5 MiB each, 16 MiB total; image budgets keep existing prefix slots stable and sliding-window omission counts use hysteresis to reduce Prompt Cache prefix churn. Advisor output is validated as English prose (preserving quotes/code), capped at 300/199 words in-conversation while the main model replies in the user's language.
- **Protocols, proxies & strict separation**:
  - Endpoint conventions: `/v1` for Chat/Responses; service root or `/anthropic` for Anthropic/MiniMax Messages (appends `/v1/messages`); `/v1beta` for Gemini. Changing the endpoint of an authenticated provider requires a new ID or deleting the old provider first.
  - Supports `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`; explicit `127.0.0.1` / `localhost` / `[::1]` gateways go direct; blocks disallowed private ranges, cloud metadata IPs, and redirects.
  - Never silently falls back to the main model: sharing the same provider and model requires a distinct transmitted reasoning tier (a boolean switch does not qualify; when main effort is unknown, choose `high`, `xhigh`, or `max`).
- **Hook relay & diagnostics**: On Windows, `relay.exe` forwards hooks over a user-only named pipe with automatic fallback to the Node CLI. Linux ships no native relay: every hook runs through the Node CLI (about 80 ms per event as measured; SessionStart, UserPromptSubmit and PreToolUse time out at 5000 ms, while PostToolUse, PostToolUseFailure and Stop use 600000 ms). Set `ZCODE_ADVISOR_DEBUG=1` for opt-in identifier- and error-code-only diagnostics on `stderr` (no secrets, prompts, or paths).

---

## Audit & Fix Records

The 2026-12-17 read-only audit and the two cross-model repair runs are recorded in [2026-12-17-full-audit.md](docs/2026-12-17-full-audit.md) and [2026-12-17-fix-review-record.md](docs/2026-12-17-fix-review-record.md).

---

## Acknowledgments & License

Released under the [MIT License](LICENSE). Advisor prompts and transcript serialization are adapted from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2), and host integration follows [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b). See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for upstream and dependency notices.
