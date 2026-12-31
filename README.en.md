# ZCode Advisor

[简体中文](README.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt)

A dual-model advisor plugin for [ZCode](https://github.com/zai-org/ZCode), inspired by [MiniMax Code](https://github.com/MiniMax-AI/minimax-code).

Let a fast model handle everyday coding, and call in a stronger independent model—with your **full session context**—whenever you face a tricky design choice, hit a wall, or are about to wrap up.

Built purely on ZCode's official extension APIs—**no patches to ZCode itself**—and starts **off** by default. Supports **Windows** and **Linux** Desktop, with **experimental core support on macOS** (Apple Silicon & Intel via `macos.zip`; composer shortcut button is not supported yet).

> Independent community open-source plugin, not a built-in ZCode feature or official marketplace listing.

---

## What It Does for You

- **Full context, no lossy summaries**: The main model simply calls `advisor`, and the plugin forwards your conversation, reasoning blocks, tool outputs, and screenshots automatically—so nothing important gets lost in a summary.
- **Mix and match your favorite models**: Works with OpenAI (Chat / Responses), Anthropic, MiniMax (Chat / Anthropic), Kimi, and Gemini. Import existing ZCode providers in one click and set per-model reasoning tiers.
- **Cache-friendly & transparent**: Reuses Prompt Cache across turns; manual consultations open with a clear verdict (`proceed` / `proceed with changes` / `stop`), and the sidebar ledger shows counts, latency, tokens, cache hit rate, and redacted originals.
- **Stays out of your way**: Built-in caps, automatic retries, and fail-open error handling ensure network hiccups or plugin faults never stall your coding session.

---

## Get Started in 3 Minutes

Prerequisite: **Node.js 22.16+** available on ZCode Desktop's `PATH` (on macOS, install it on your login shell or Homebrew `PATH`; on Linux with nvm, ensure your desktop session `PATH` includes it; no compiler required).

### 1. Download & Install

1. Grab the archive for your platform from [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases):
   - Windows: `zcode-advisor-vX.Y.Z-win-x64.zip`
   - Linux: `zcode-advisor-vX.Y.Z-linux-x64.zip`
   - macOS (Apple Silicon & Intel): `zcode-advisor-vX.Y.Z-macos.zip` (pure JS/HTML/JSON, same contents as the Linux package)
2. Extract it to a permanent folder (e.g. `D:\zcode-plugins\zcode-advisor` or `~/zcode-plugins/zcode-advisor`).
3. In ZCode Desktop, open **Plugin Marketplace → Add → Add Plugin Marketplace** and enter the absolute path to that folder.
4. Install `zcode-advisor@dev-zcode-advisor` under **Personal → dev-zcode-advisor → Advisor**, and confirm it is enabled under **Settings → Plugins**.

> **Updating**: Extract the new zip over the same folder, click refresh under **Plugin Marketplace → Sources**, then update or reinstall from your personal marketplace (refreshing alone does not replace an installed copy).

### 2. Pick an Advisor Model

1. Open a local session, open **Advisor** in the right sidebar, and allow its first read.
2. Click **Import ZCode Providers** (read-only; never modifies ZCode config) or add one manually under **Providers & Credentials**.
3. OAuth tokens and OS keychain entries are not imported automatically—enter an API key or `${ENV_VAR}` if needed.
4. Choose your advisor model and reasoning effort, click **Test Connectivity**, then switch on a mode.

### 3. Choose a Mode

For most workflows, start with **`hybrid`** (ask when needed + final safety check) or **`tool`** (strictly on-demand).

---

## Modes & Everyday Commands

| Mode | On-demand `advisor` tool | Mid-turn check | Pre-delivery review | Best for |
|---|---|---|---|---|
| `off` | Off | Off | Off | Default; zero extra model cost |
| `tool` | On | Off | Off | Asking when stuck or weighing trade-offs |
| `proactive` | Off | On (every 5 steps by default) | On | Automatic periodic + pre-delivery checks |
| `hybrid` | On | Optional (off by default) | On | On-demand advice + final safety net (skips duplicate review if nothing changed) |

Control Advisor right from the chat box with `/advisor` (also works as `/zcode-advisor:advisor`):

```text
/advisor                          # Show mode, model, status, and unreviewed steps
/advisor on                       # Enable (switches off -> tool)
/advisor off                      # Disable and cancel any in-flight review
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # Set mid-turn check interval (1–30)
/advisor mid on|off               # Toggle mid-turn checks in hybrid mode
/advisor model providerId/modelId [effort]
/advisor ask                      # Ask the advisor right now (tool / hybrid mode)
```

> Status and settings commands leave unreviewed steps intact, skip final review, and stay out of transcript logs.

---

## Everyday Experience & Built-In Safeguards

- **No infinite loops**: Call budgets, review block caps, and cross-session concurrency limits keep models from spinning; turning Advisor off or switching models cancels in-flight requests right away.
- **Free stuck nudges**: If the main model hits the exact same tool error repeatedly in `tool` / `hybrid` mode, the plugin injects a brief free nudge suggesting a different approach or an advisor check—zero advisor tokens spent.
- **Graceful recovery from API hiccups**: Transient rate limits and gateway blips retry automatically; repeated timeouts or sustained rate limits trigger brief cooldowns for automatic reviews without blocking manual calls. Auth or model errors pause automatic reviews and show fix tips right in the panel.
- **Handles long sessions cleanly**: When long transcripts are trimmed, mid-session user instructions are prioritized. In `tool` mode, the advisor can also request a one-round read-only supplement of folded messages or allowlisted workspace source/config files (`.env`, private keys, and external paths are blocked).
- **Subagent support**: In `tool` / `hybrid` mode, ZCode subagents can consult the advisor under strict caps, with all usage logged cleanly to the parent session ledger.
- **Optional composer shortcut button**: The sidebar and `/advisor` work completely without any widget. If you want a live status button next to the composer model picker (Windows and Linux only; macOS not supported yet):
  - If `zcode-pro` is installed, it attaches automatically;
  - Otherwise, fully quit ZCode (including the tray) and launch **`dist/start-advisor.cmd`** (Windows) or **`dist/start-advisor.sh`** (Linux) from the extracted folder.

---

## Privacy, Security & Data Cleanup

- **What gets sent**: When enabled, only your chosen advisor provider receives your conversation, reasoning blocks, tool outputs, and screenshots (only if image support is checked). Connection tests send no chat history.
- **Automatic redaction & its limits**: Outgoing prompts and local logs automatically scrub common vendor keys, tokens/JWTs, PEM private keys, auth headers, `Cookie` / `Set-Cookie`, common credential fields (including YAML lists, plus bare `token` keys when the advisor requests a config file supplement), URL userinfo, and inline base64 images. Because redaction is rule-based and cannot cover every custom field name, **never place live production secrets in chat, shell commands, or plaintext workspace files**.
- **Read-only host access & automatic cleanup**: Reads ZCode's session database strictly read-only and never writes to it. Plugin config, ledger, and sidecars stay in your local plugin data folder (`secrets.json` is user-readable only, **not encrypted at rest**—do not share this folder). Background cleanup runs at most once a day and prunes sessions idle for more than 30 days.
- **No silent downgrade & reply language**: Never silently falls back to the main model—reusing the same provider and model requires a higher reasoning tier. Advisor replies stay in English for accurate code/quote references, while your main model continues replying in your language.

---

## Advanced & Developer Guide

<details>
<summary>Build from Source, Tests & Two-Step Verification</summary>

### Build from Source

Requires **Node.js 22.16+** (running the test suite needs **22.22.2+**, e.g. 22 / 24 / 26; `npm test` builds first) and npm. On Windows, compiling the native hook relay (`native/relay.c`) also requires `x86_64-w64-mingw32` MinGW-w64 GCC (override via `CC`); Linux and macOS need no compiler:

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Add the absolute path to **`dist/marketplace/`** in the ZCode Plugin Marketplace (not the repository root), then install as usual. On Windows, `npm run bench` measures standalone hook latency.

### Two-Step Quick Verification

After configuring a real provider and passing **Test Connectivity**:

1. **Check `hybrid` anti-double-billing**: Switch to `hybrid` and ask: *"Read README.en.md, tell me the default mode, then call advisor once and answer without further tool calls."* Expect 1 `tool` entry in the ledger and no duplicate `final` review.
2. **Check `proactive` mid-turn & final review**: Switch to `proactive` with `N = 2` and ask the model to read two files. A mid-turn check should fire after step 2; if a requirement is skipped or unverified, `Stop` blocks with English feedback.

</details>

<details>
<summary>Technical Limits, Platform Notes, Networking & Diagnostics</summary>

- **Platform verification status**:
  - Windows x64 (verified on ZCode 4.2.0) and Linux x64 (verified on 4.2.1 `/opt/ZCode` layout; the Linux `9335` standalone cold-start flow has not yet been verified end-to-end on a real Linux desktop).
  - macOS: core support (Hooks + MCP + sidebar panel) passes Apple Silicon and Intel CI, while real-Mac desktop end-to-end verification is still pending; install Node.js 22.16+ on your login shell or Homebrew `PATH` (ZCode's bundled Node fallback covers MCP only, not Hooks). On Linux with nvm, ensure your desktop session `PATH` includes Node as well.
- **Settings scope & guardrail thresholds**:
  - Changes in a real session update both that session and defaults for new sessions (leaving other open sessions untouched); changes in `draft` update only defaults. Default request timeout is 3 minutes (up to 10 minutes in the panel).
  - `tool` mode caps at 4 calls per turn (pauses after 2 consecutive zero-tool calls or 3 consecutive failures; resets on new turn or `/advisor ask`); `Stop` final review blocks at most twice per turn; global concurrency cap is 4; subagent caps are 2 calls per subagent / paused after 2 consecutive real failures / 8 calls across all subagents per parent turn; stuck nudges cap at 2 per stretch.
  - Transient HTTP 429 / 408 / 502 / 503 / 504 errors retry once with backoff (respecting capped `Retry-After`); cooldowns are `3 / 10 / 30` min for timeouts and `1 / 5 / 15` min for sustained rate limits; 3+ consecutive failures (or ≥ 6 of the last 10 and ≥ 50%) trigger `1h / 3h / 6h / 24h` throttled health alerts; HTTP 401 / 403 / 404 pauses resume via **Test Connectivity**, **Resume Automatic Reviews**, `/advisor on`, or a successful manual call.
- **Context, image & storage bounds**:
  - Ingestion caps: 8 MiB per row, 48 MiB total. Serialization targets 200k tokens by default (expanding to `model.contextWindow` when needed); tool results over 128k chars are redacted first and head+tail truncated (32k on overflow); `<prev_model_think>` stays intact.
  - Up to 12 images per request (5 MiB each, 16 MiB total); replies cap at 300 words (`tool`) / 199 words (`proactive` / `final`); `off` mode still records redacted sidecar events so context is ready if enabled mid-session.
  - Data lives under `${ZCODE_PLUGIN_DATA}` (dev default `~/.local/share/zcode-advisor`); API keys submitted from the panel are RSA-OAEP sealed in transit; cleanup keeps up to 500 ledger rows per active session and prunes 30-day idle sessions and 24-hour orphan `.tmp` files.
- **Placeholder keys, Base URLs & proxies**:
  - Rejects obvious placeholder keys (`sk-REPLACE-ME`, `YOUR API KEY`, `change me`, `api-key-here`) while allowing short local gateway keys (`local`, `test`, `none`).
  - Base URLs: Chat / Responses typically end in `/v1`; Anthropic / MiniMax Messages take the service root or `/anthropic` (appending `/v1/messages` automatically); Gemini defaults to `/v1beta`. Changing the URL of a provider with a saved key requires creating a new ID or deleting the old entry first.
  - Respects `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`; explicit loopback gateways (`127.0.0.1` / `localhost` / `[::1]`) go direct; disallowed private IPs, cloud metadata IPs, and HTTP redirects are blocked. Proxies must resolve to loopback or public addresses—LAN/intranet proxies are rejected without falling back to direct connections.
- **Composer widget, hook relay & diagnostics**:
  - `zcode-pro` reuses `127.0.0.1:9333` (`ZCODEPRO_CDP_PORT` override; test once via `node dist/zcode-pro.mjs --once`, disable auto-attach via `ZCODE_ADVISOR_COMPOSER=0`); standalone mode uses `127.0.0.1:9335` (`node dist/cdp.mjs --port=9335`). Before attaching, the loader verifies the sole `127.0.0.1` listener belongs to the current user and a genuine ZCode install (`ZCode.exe` on Windows; read-only `/proc` check for `zcode` + sibling `resources/app.asar` on Linux).
  - Windows routes hooks through user-only named pipe `relay.exe` (falling back to the Node CLI); Linux and macOS run the Node CLI directly (~80 ms/event on Linux; 5 s / 10 min timeouts). `PreToolUse` auto-allows only the `advisor` tool.
  - Set `ZCODE_ADVISOR_DEBUG=1` for identifier- and error-code-only diagnostics on `stderr` (never logs secrets, message text, or local paths).
- **Roadmap & development records**:
  - Master roadmap & decisions: [docs/roadmap.md](docs/roadmap.md)
  - Architecture assessment & performance notes: [docs/2026-12-27-architecture-and-performance-assessment.md](docs/2026-12-27-architecture-and-performance-assessment.md)
  - Phase 1 redaction acceptance checklist & known limitations: [docs/2026-12-28-phase1-acceptance.md](docs/2026-12-28-phase1-acceptance.md) (Chinese)
  - Archived work logs: `2026-12-16`–`12-17` via `git show da10583:docs/<filename>`, `2026-12-22`–`12-27` via `git show ec310d4:docs/<filename>` (indexed in roadmap §§7.4–7.5).

</details>

---

## Acknowledgments & License

Released under the [MIT License](LICENSE). Prompts and transcript serialization are adapted from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2), and host integration follows [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b). See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for full notices.
