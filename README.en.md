# ZCode Advisor

[简体中文](README.md) · [MIT License](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt)

A dual-model advisor plugin for [ZCode](https://github.com/zai-org/ZCode), inspired by [MiniMax Code](https://github.com/MiniMax-AI/minimax-code)'s Advisor workflow. Keep your fast coding model in the driver's seat, and bring in a stronger independent reviewer model on demand, every `N` steps, or right before delivery.

Built entirely on ZCode's official extension APIs (Hooks + MCP Server + MCP Apps sidebar), with **zero modifications to ZCode itself**. Starts **off** by default and targets **ZCode Desktop 4.2.0 on Windows x64**.

> Note: This is an independent community plugin, not a built-in ZCode feature or an official marketplace listing.

---

## Highlights

- **Four working modes**: `off` (default), `tool` (on-demand consultation), `proactive` (automatic mid-turn checks every `N` steps + pre-delivery `Stop` review), and `hybrid` (on-demand tool + `Stop` safety net, skipping duplicate final reviews when no new work occurred).
- **Zero-parameter full transcript forwarding**: The main model simply calls `advisor({})`. The plugin binds the active session automatically and reads the full conversation, `<prev_model_think>` reasoning, tool inputs/outputs, and screenshots—no lossy self-summaries.
- **Multi-provider & protocol-aware reasoning**: Supports OpenAI Chat/Responses, Anthropic Messages, MiniMax, Kimi, and Gemini. Includes one-click read-only import from ZCode's provider config, provider editing/deletion, credential clearing, and protocol-accurate reasoning controls (`none`, `default`, `switch`, or distinct `tiers`).
- **Multimodal screenshot review**: Loads both stored `zcode-artifact://` attachments and screenshots returned by live hooks or sidecar replay.
- **Prompt Cache, structured verdicts & session ledger**: Splits transcript blocks along stable cache boundaries; `tool` mode responses start with a single `Verdict: proceed | proceed with changes | stop` line (with non-blocking `unknown` fallback), rendered as per-entry verdict labels and aggregated session counts alongside duration, token usage, cache hit rate, and redacted full originals on demand.
- **Consultation guardrails & fail-open reliability**: Enforces per-turn `tool` soft caps (4/turn), consecutive zero-step loop guards (max 2), and a consecutive failure limit (3, including preflight failures), all reset on new turns including `/advisor ask`. Filters short intent-only stub replies, reports actionable pre-flight eligibility reasons (`missing_model`, `missing_key`, `same_model`, `unsupported_effort`, `busy`), and fails open (`{}` / exit 0) on unexpected post-auth hook runtime errors so host turns are never blocked.
- **Final review status and timeout recovery** — If another review is busy or the request fails, the panel and shortcut show why the final review was missed. The next user turn notifies the main model once. With no new work, the plugin stays silent. Automatic reviews pause for 3, 10, then at most 30 minutes after successive timeouts in a session. The pause persists across turns. Manual consultations remain available. A successful consultation or a relevant settings change clears the pause.
- **Optional Composer shortcut button**: Mounts an Advisor button next to the main model picker with live review pulsing and adaptive width (automatically collapsing to an icon on narrow toolbars). The official sidebar and `/advisor` command work with or without the widget.

---

## Quick Start

### Option 1: Download a Prebuilt Release (Recommended)

Requires only **Node.js 22.16+** on the `PATH` used by ZCode Desktop—no GCC toolchain or local build required:

1. Download **`zcode-advisor-vX.Y.Z-win-x64.zip`** from the [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) page (optionally verify against `SHA256SUMS.txt`) and extract it to a permanent local folder (e.g., `D:\zcode-plugins\zcode-advisor`).
2. In ZCode Desktop, open **Plugin Marketplace → Add → Add Plugin Marketplace** and paste the absolute path to the extracted folder (it should directly contain `marketplace.json`).
3. Install `zcode-advisor@dev-zcode-advisor` under **Personal → dev-zcode-advisor → Advisor**.
4. Verify it is enabled in **Settings → Plugins**.

> **Updating**: Extract the new release over the same folder, refresh the marketplace source under **Plugin Marketplace → Sources**, then update or reinstall the plugin from the personal marketplace.

### Option 2: Build from Source

For development or custom builds:

- **Build requirements**: Node.js 22.x and npm. On Windows, compiling the native hook relay (`native/relay.c`) requires `x86_64-w64-mingw32` MinGW-w64 GCC (optionally set `CC` to the absolute path of `gcc.exe`).

```bash
npm ci
npm run typecheck
npm run build
npm test
```

> Optional: Run `npm run bench` on Windows to measure spawn-to-close latency across 200 fresh hook processes.

Add the absolute path to **`dist/marketplace/`** in ZCode's Plugin Marketplace (avoid adding the full repo root, as the host copies the entire directory), then follow the install steps above.

### Initial Setup

1. Open a new local task and open **Advisor** in the right sidebar (approve its initial read).
2. Click **Import ZCode Providers** (read-only incremental merge; never modifies ZCode's own config), or add/edit/delete providers manually under **Providers & Credentials**.
3. Check the API prefix, protocol, context window, image support, and reasoning capabilities. OAuth and OS keychain secrets are never extracted; enter an API key (sent encrypted with RSA-OAEP) or an environment variable reference like `${ENV_VAR}`.
4. Select an advisor model and reasoning level, click **Test Connectivity** (which also warns on same-model conflicts), then enable a mode.

---

## Modes & Commands

### Working Modes

| Mode | Explicit `advisor` tool | Mid-turn check every `N` steps | Pre-delivery `Stop` review | Summary |
|---|---|---|---|---|
| `off` | Disabled | Never | Pass | Default; zero advisor calls |
| `tool` | Enabled | Never | Pass | Injects `<advisor>` guidance once; model consults on demand |
| `proactive` | Disabled | Every `N` steps (1–30, default 5) | Enabled | Automatic periodic checks (plus post-compaction check) and final review |
| `hybrid` | Enabled | Optional (off by default) | Enabled | On-demand consultation plus final review; skips `Stop` if no new steps followed a consultation |

- **Scope**: Changing settings in a real session updates both that session and the default for future sessions (existing sessions stay isolated). Changing settings in a `draft` updates only the default.
- **Request timeout**: Defaults to `180000` ms (3 minutes) and can be raised up to `600000` ms (10 minutes) in the panel's **Request Timeout** section for slow deep-reasoning models, with matching ceilings across hooks, native relay, and MCP tools.
- **Immediate cancellation**: Switching to `off` or changing the advisor model/effort immediately revokes and aborts any in-flight review so stale advice cannot block delivery.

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
/advisor ask                      # Prompt the main model to call advisor({}) now
```

> Status and configuration commands preserve unreviewed work steps, skip the following `Stop` review, and are not recorded into the sidecar transcript.

---

## Composer Shortcut Button (Optional)

The sidebar panel and `/advisor` command work out of the box. If you also want an inline Advisor button next to the main model picker in the Composer toolbar, two decoupled loaders are included:

### Option A: With `zcode-pro` (Automatic)

When ZCode Desktop runs under `zcode-pro`, the plugin server automatically reuses `127.0.0.1:9333` (override with `ZCODEPRO_CDP_PORT`) and keeps the button attached across reloads and new panes.

- One-shot manual check: `node dist/zcode-pro.mjs --once`
- Disable auto-attachment: set `ZCODE_ADVISOR_COMPOSER=0` before starting Desktop

### Option B: Standalone One-Click Launcher (No `zcode-pro`)

1. Fully exit any running ZCode Desktop instance (including the tray icon).
2. Run **`dist/start-advisor.cmd`** (wraps `dist/standalone.mjs`) to launch ZCode Desktop with a trusted loopback debugger on `127.0.0.1:9335` and attach the button automatically, or reuse an already verified `9335` / `9333` port.
3. For a manual persistent watcher, run `node dist/cdp.mjs --port=9335` (supports `--once`).

- **Listener ownership verification**: On Windows, before opening a CDP WebSocket or sending bridge credentials, the loader verifies that the port has a sole `127.0.0.1` listener owned by the current user's `ZCode.exe` installation (supporting custom install paths, cached by live PID) and refuses unverified local listeners.

> The button adapts to available toolbar width: it displays the advisor model when there is room, truncates cleanly on medium widths, and collapses to a native-sized `28×28` icon button on tight toolbars so it never overlaps adjacent controls. Because ZCode does not expose a public Composer API to open the native sidebar, the popover expands the full session ledger inline.

---

## Trying It Out

Once a real provider is configured and tested:

1. **Test Hybrid + anti-double-billing**: Switch to `hybrid` and ask: *"Read README.en.md, tell me the default mode, then call advisor once and answer without further tool calls."* Expect one `tool` entry in the ledger and no duplicate `final` review.
2. **Test Proactive + Stop blocking**: Switch to `proactive` with `N = 2`, ask the model to read two files, and verify a mid-turn check fires after step 2. If the model drops a requirement or makes an unverified completion claim, the `Stop` review returns `decision: "block"` with English feedback (the host limits continuations and the plugin lets a retry through when there is no new work).

---

## Privacy, Security & Technical Notes

- **Disclosure, redaction & tag isolation**: When enabled, the chosen external provider receives system instructions, visible messages, model reasoning, tool inputs/outputs, and screenshots (when image support is enabled for that model). Use only in sessions approved for external disclosure. `PreToolUse` automatically allows the named `advisor` tool; connectivity tests send a tiny real request with no conversation history. Outgoing prompts, sidecar logs, and stored originals pass through a shared quote-aware redactor (covering saved keys ≥ 8 chars, common auth header schemes, `password`/API-key fields including quoted multi-word and JSON-escaped values, URL userinfo credentials, and parameterized `data:...;base64,...` URLs) without breaking short local placeholder keys such as `local` or `test`. Forged `<advisor-review>`, `<advice>`, and `<system-reminder>` tags in non-runtime sources (tool outputs, assistant replies) are escaped. Never paste secrets into chat or command arguments.
- **Local storage**: Plugin state lives in `${ZCODE_PLUGIN_DATA}` (development fallback: `~/.local/share/zcode-advisor`), holding `config.json`, user-restricted `secrets.json` (not encrypted at rest), `state.sqlite` (with foreign-key cascades and bounded lock-contention retries), hashed per-session JSONL sidecar logs, `bridge.json`, and `relay/`. Sidecar logging stays active in `off` mode for recovery and has no automatic expiration—do not share this directory.
- **Read-only host access**: Reads `~/.zcode/cli/db/db.sqlite` concurrently with `mode=ro` and `readOnly: true` (waiting out short host locks). If the database is unreadable or its schema changes, the reader falls back to the last 16 MiB of JSONL sidecar logs and explicitly warns the advisor inside `<transcript>` that system prompts or earlier messages may be missing (live and sidecar screenshots are still preserved).
- **Context, oversized tool outputs, images, and language**: Ingestion enforces high safety ceilings (8 MiB per row, 48 MiB total) while serialization trims by window budget (default 200k-token cap, expanding to `model.contextWindow` when mandatory context requires it) and marks middle gaps as `[omitted N messages]`. Individual `tool_result` outputs over 128k characters are redacted first and then deterministically head+tail truncated (16k head + 16k tail, keeping Prompt Cache prefixes stable; tightened to 32k only as overflow rescue), while `<prev_model_think>` reasoning stays intact. Image limits: 12 images, 5 MiB each, 16 MiB total. Advisor responses are instructed and validated as English prose (preserving quoted requirements and code), capped at 300/199 words in-conversation with full redacted originals stored in the ledger. The main model still replies in the user's language.
- **Protocols, proxies, and strict separation**:
  - Use versioned prefixes (such as `/v1`) for Chat and Responses; Anthropic/MiniMax Messages appends `/v1/messages` to a service root or `/anthropic`; Gemini defaults to `/v1beta`. To change the endpoint of an authenticated provider, create a new provider ID or delete the old provider first.
  - Supports `HTTP_PROXY`, `HTTPS_PROXY` (via CONNECT with origin certificate validation), and `NO_PROXY`. Explicit `127.0.0.1`, `localhost`, and `[::1]` gateways go direct (`localhost` retries once on `[::1]` after a refused `127.0.0.1` handshake). Direct DNS accepts `198.18.0.0/15` IPv4 Fake-IP answers (and paired `fc00::/18` / `fdfe:dcba:9876::/48` IPv6 Fake-IP pools only beside an all-fake IPv4 answer) while rejecting other private ranges, cloud metadata IPs, and redirects. When a forward proxy is configured, literal private/metadata IPs and reserved hostnames are still rejected locally, while valid target hostnames are resolved by the proxy as standard forward-proxy behavior.
  - Never silently falls back to the main model: sharing the same provider and model requires a distinct transmitted reasoning tier (an on/off switch does not qualify; when the main effort is unknown, explicitly choose `high`, `xhigh`, or `max`).
- **Hook relay & opt-in diagnostics**: On Windows, `relay.exe` forwards hooks over an authenticated user-only named pipe to the resident server (securing pre-existing `relay/` directories as well), falling back to the Node CLI if the server is unavailable. `15 ms` is a target rather than a guaranteed upper bound under OS scheduling and disk load. For troubleshooting, set `ZCODE_ADVISOR_DEBUG=1` to write identifier- and error-code-only diagnostics to `stderr` without touching MCP/hook `stdout` or logging secrets, prompts, paths, or URLs.

---

## Acknowledgments & License

Released under the [MIT License](LICENSE). Advisor prompts and transcript serialization are adapted from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2), and host integration follows [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b). See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for upstream and dependency notices.
