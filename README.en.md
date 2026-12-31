# ZCode Advisor

[简体中文](README.md) · [MIT License](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt)

A dual-model advisor plugin for [ZCode](https://github.com/zai-org/ZCode), inspired by [MiniMax Code](https://github.com/MiniMax-AI/minimax-code).

Let a fast model handle day-to-day coding, and call in a stronger independent model with the full session context whenever you hit a tough design call, get stuck, or are about to wrap up.

Built purely on ZCode's official extension APIs (Hooks + MCP + sidebar panel)—**no patches to ZCode itself**. Starts **off** by default and supports **ZCode Desktop on Windows x64 and Linux x64** (verified on Windows 4.2.0 and Linux 4.2.1 `/opt/ZCode`), with **experimental core support on macOS** (Hooks + MCP + sidebar panel reuse the `linux-x64` package; composer shortcut button is not supported yet, and macOS CI / real-Mac end-to-end verification is still pending; neither Apple Silicon nor Intel uses native binaries—feedback from macOS users is welcome).

> Independent community open-source plugin, not a built-in ZCode feature or official marketplace listing.

---

## Why Use It

- **Full context, no lossy summaries**: The main model simply calls `advisor({})`. The plugin forwards the conversation, reasoning blocks, tool outputs, and screenshots automatically so nothing important gets summarized away.
- **Bring your own providers**: Supports OpenAI (Chat / Responses), Anthropic, MiniMax (Chat / Anthropic), Kimi, and Gemini. Import existing ZCode providers in one click (read-only) with protocol-accurate reasoning tiers and thinking switches.
- **Cache-friendly & transparent**: Reuses Prompt Cache across stable boundaries; manual consultations lead with a clear `Verdict: proceed | proceed with changes | stop`; the sidebar ledger shows counts, latency, tokens, cache hit rate, and redacted originals.
- **Guardrails that stay out of your way**: Built-in call caps, timeout cooldowns, and auto-pause on auth errors. Unexpected plugin runtime failures fail open so your coding session keeps moving.
- **Ready out of the box**: Use the right-side **Advisor** panel and `/advisor` commands right away, plus an optional quick-status button next to the composer model picker.

---

## Quick Start

### Option 1: Prebuilt Release (Recommended)

You only need **Node.js 22.16+** on ZCode Desktop's `PATH` (on Linux with nvm, make sure the desktop session's `PATH` includes it; on macOS, install Node.js 22.16+ on your login shell or Homebrew `PATH`—ZCode's bundled Node fallback covers MCP only, not Hooks)—no compiler needed:

1. Download **`zcode-advisor-vX.Y.Z-win-x64.zip`** or **`zcode-advisor-vX.Y.Z-linux-x64.zip`** from [Releases](https://github.com/DeconstructionR2/zcode-advisor/releases) (macOS reuses the `linux-x64` package directly, as it ships no native binaries; optionally verify `SHA256SUMS.txt`) and extract it to a permanent folder (e.g. `D:\zcode-plugins\zcode-advisor` or `~/zcode-plugins/zcode-advisor`).
2. In ZCode Desktop, open **Plugin Marketplace → Add → Add Plugin Marketplace** and enter the absolute path to that folder (it contains `marketplace.json`).
3. Install `zcode-advisor@dev-zcode-advisor` under **Personal → dev-zcode-advisor → Advisor**.
4. Confirm it is enabled under **Settings → Plugins**.

> **Updating**: Extract the new zip over the same folder, click refresh under **Plugin Marketplace → Sources**, then update or reinstall from your personal marketplace (refreshing alone does not replace an installed copy).

### Option 2: Build from Source

Requires Node.js 22.16+ (running the tests needs 22.22.2+, e.g. 22.x / 24.x / 26.x; `npm test` builds first) and npm. On Windows, compiling `native/relay.c` also needs `x86_64-w64-mingw32` MinGW-w64 GCC (override with `CC` if needed); Linux and macOS need no compiler (macOS test compatibility fixes and CI are tracked in [docs/roadmap.md](docs/roadmap.md)):

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Add the absolute path to **`dist/marketplace/`** in the Plugin Marketplace (not the repository root), then install as above. On Windows, `npm run bench` measures standalone hook latency.

### First-Time Setup

1. Start a local session, open **Advisor** in the right sidebar, and approve its first read.
2. Click **Import ZCode Providers** (read-only merge; never touches ZCode config) or add providers manually under **Providers & Credentials**.
3. Check the API URL, protocol, context window, image flag, and reasoning options. OAuth tokens and OS keychain entries are never imported—enter an API key (encrypted via RSA-OAEP) or `${ENV_VAR}`.
4. Pick a model and reasoning effort, click **Test Connectivity**, then turn on a mode.

---

## Picking a Mode & Slash Commands

For most workflows, **`hybrid`** (ask when needed + final safety check) or **`tool`** (strictly on-demand) is the best starting point:

| Mode | On-demand `advisor` tool | Mid-turn check every `N` steps | Pre-delivery `Stop` review | Best for |
|---|---|---|---|---|
| `off` | Off | Off | Off | Default; zero extra model cost |
| `tool` | On | Off | Off | Asking when stuck or weighing trade-offs |
| `proactive` | Off | On (1–30 steps, default 5) | On | Automatic periodic + pre-delivery checks |
| `hybrid` | On | Optional (off by default) | On | On-demand advice + final safety net (skips duplicate review if nothing changed) |

### `/advisor` Commands

Works as `/advisor`, `/zcode-advisor:advisor`, or `/zcode-advisor/advisor`:

```text
/advisor                          # Show mode, model, status, and step count
/advisor status                   # Same as above
/advisor on                       # Enable (off -> tool)
/advisor off                      # Disable and cancel in-flight reviews
/advisor mode tool|proactive|hybrid
/advisor steps 5                  # Set mid-turn interval (1–30)
/advisor mid on|off               # Toggle Hybrid mid-turn checks
/advisor model providerId/modelId [effort]
/advisor ask                      # Run an immediate consultation in tool / hybrid mode (fresh budget)
```

> Status and config commands keep unreviewed steps intact, skip Stop review, and stay out of sidecar logs.

### Everyday Guardrails & Automatic Recovery

- **Settings scope & timeouts**: Changes in a real session update that session and the default for future sessions (without touching other open sessions); changes in `draft` update only the default. Default request timeout is 3 minutes (adjustable up to 10 minutes in the panel). Switching to `off` or changing model/effort cancels any in-flight review immediately.
- **Loop protection & concurrency**:
  - `tool` mode allows up to 4 calls per turn (pauses after 2 back-to-back calls with no new work or 3 consecutive failures; resets on a new user turn or `/advisor ask`).
  - Final `Stop` reviews block at most twice per turn (reserving one slot if another hook already triggered continuation). Failed mid-turn checks still get a final review before delivery.
  - Across all open sessions, at most 4 advisor consultations run concurrently; extra calls fail open without billing.
- **Stuck nudges & failure diagnostics**:
  - If the same tool fails identically 2+ times in a row, `tool`/`hybrid` mode injects a brief free nudge (capped at 2 nudges, zero model calls) suggesting a different angle or an advisor check.
  - After repeated automatic review failures (3+ in a row, or ≥ 6 of the last 10 real reviews and ≥ 50%), the panel and `/advisor status` show live category-specific fixes right away, and next-turn reminders back off on a `1h / 3h / 6h / 24h` per-session throttle.
- **Transient retries, cooldowns & auth pauses**:
  - Transient HTTP 429 / 408 / 502 / 503 / 504 errors automatically retry once after a short backoff (respecting a capped `Retry-After`).
  - Repeated timeouts (3 / 10 / 30 min) and sustained rate limits (1 / 5 / 15 min) cool down automatic reviews across turns without blocking manual calls.
  - HTTP 401 / 403 / 404 pauses automatic reviews for that session. Fix the settings and pass **Test Connectivity**, click **Resume Automatic Reviews**, or run `/advisor on` (or toggle `off` → `on`) to resume; a successful manual call also resumes them in `tool`/`hybrid` mode.
- **On-demand context supplements & subagents**:
  - In `tool` mode, if important details were trimmed from a long transcript, the advisor can request one read-only host-side supplement (a short message range or allowlisted workspace source/config file slice, redacted before truncation—`.env`, keys, unsupported file types, and external paths are rejected).
  - In `tool`/`hybrid` mode, ZCode subagents can consult the advisor under tight caps (up to 2 calls per subagent, paused after 2 consecutive real failures, and 8 calls across all subagents per parent turn), logged to the parent session ledger as subagent consultations.

---

## Quick Verification

Once you have configured a real provider and passed **Test Connectivity**:

1. **Check Hybrid anti-double-billing**: Switch to `hybrid` and ask: *"Read README.en.md, tell me the default mode, then call advisor once and answer without further tool calls."* Expect 1 `tool` entry in the ledger and no duplicate `final` review.
2. **Check Proactive checks & Stop review**: Switch to `proactive` with `N = 2` and ask the model to read two files. A mid-turn check should fire after step 2; if a requirement is skipped or unverified, `Stop` blocks with English feedback.

---

## Composer Shortcut Button (Optional)

The sidebar and `/advisor` work completely without any widget. If you want a quick-status button next to the main model picker (with live status pulse, narrow-toolbar collapse, and inline ledger; currently Windows x64 and Linux x64 only—macOS is not supported yet):

- **With `zcode-pro`**: Automatically reuses `127.0.0.1:9333` (override via `ZCODEPRO_CDP_PORT`). Test once with `node dist/zcode-pro.mjs --once`, or disable auto-attach with `ZCODE_ADVISOR_COMPOSER=0`.
- **Standalone (no `zcode-pro`)**: Fully quit ZCode (including the tray), then run **`dist/start-advisor.cmd`** (Windows) or **`dist/start-advisor.sh`** (Linux) to launch on `127.0.0.1:9335` and attach (reuses a verified instance if already running; the Linux `9335` cold-start flow has not yet been verified end-to-end on a real Linux desktop). Manual watcher: `node dist/cdp.mjs --port=9335` (`--once` supported).
- **Local verification**: Before attaching or sharing bridge credentials, the loader verifies the sole `127.0.0.1` listener belongs to the current user and a genuine ZCode install (`ZCode.exe` on Windows; read-only `/proc` check for `zcode` with a sibling `resources/app.asar` on Linux).

---

## Privacy, Security & Data Cleanup

- **What gets sent & redacted**: When enabled, your chosen advisor provider receives messages, reasoning blocks, tool inputs/outputs, and screenshots (only if image support is enabled); connection tests send no chat history. Outgoing prompts, sidecar logs, and stored originals automatically scrub configured keys, well-known token prefixes/JWTs, PEM private keys, auth headers, common credential fields (including YAML lists and bare `token` keys in config files), URL userinfo, and inline base64 media, and escape forged review tags. **Note**: redaction is pattern- and key-name-based and cannot catch every custom field name—never put live production secrets in chat, commands, or plaintext workspace files.
- **Local storage & automatic pruning**: Plugin data lives in `${ZCODE_PLUGIN_DATA}` (dev default: `~/.local/share/zcode-advisor`). `secrets.json` is user-readable only but **not encrypted at rest**—do not share this folder. Background cleanup runs at most once every 24 hours: idle sessions older than **30 days** (with their audit rows and sidecars) are pruned, active sessions keep up to the latest **500** audit entries, and orphan `.tmp` files older than 24 hours are removed.
- **Read-only host access**: Reads `~/.zcode/cli/db/db.sqlite` strictly read-only (`mode=ro`) and never writes to it. If unavailable, it falls back to local sidecar logs and warns the advisor that context may be incomplete.
- **No silent downgrade & reply language**: Never silently falls back to the main model—reusing the same provider + model requires a higher reasoning tier (a boolean thinking switch does not count). Advisor replies are enforced in English (preserving original quotes), while the main model still responds in your language.

<details>
<summary>Technical limits, networking rules & diagnostics</summary>

- **Context & media caps**:
  - Transcript ingestion caps: 8 MiB per row, 48 MiB total. Serialization targets 200k tokens by default (expanding to `model.contextWindow` when needed), prioritizes pinning mid-session user requirements when trimming, and preserves stable Prompt Cache prefixes.
  - Individual tool results over 128k chars are redacted first and head+tail truncated (tightened to 32k on overflow); `<prev_model_think>` stays intact.
  - Up to 12 images per request (5 MiB each, 16 MiB total); advisor replies are capped at 300 words (`tool`) / 199 words (`proactive`/`final`).
  - Sidecars still record redacted events in `off` mode so context is ready if you enable Advisor mid-session.
- **Placeholder key guard**: Rejects obvious placeholder API keys (like `sk-REPLACE-ME`, `YOUR API KEY`, `change me`, or `api-key-here`) on import and save while keeping short local gateway keys (`local`, `test`, `none`) allowed.
- **Base URLs & proxy rules**:
  - Chat / Responses typically end in `/v1`; Anthropic / MiniMax Messages take the service root or `/anthropic` (appending `/v1/messages` automatically); Gemini defaults to `/v1beta`. Changing the URL of a provider with a saved key requires creating a new ID or deleting the old entry first.
  - Respects `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`; explicit loopback gateways (`127.0.0.1` / `localhost` / `[::1]`) go direct; disallowed private IPs, cloud metadata IPs, and HTTP redirects are blocked. The proxy itself must sit on a loopback or public address: a proxy on a LAN or intranet host is rejected outright, with no fallback to a direct connection.
- **Hook relay & debug logs**:
  - Windows uses the user-only named pipe `relay.exe` (falling back to the Node CLI if the pipe isn't ready); Linux and macOS run hooks via the Node CLI (~80 ms/event on Linux; 5 s / 10 min timeouts). `PreToolUse` auto-allows only the `advisor` tool.
  - Set `ZCODE_ADVISOR_DEBUG=1` for identifier- and error-code-only diagnostics on `stderr` (never logs secrets, message text, or local paths).

</details>

---

## Roadmap & Development Docs

- Master roadmap & decisions (implemented index, testing backlog, pre-release real-desktop checklist, host constraints, and rejected designs): [docs/roadmap.md](docs/roadmap.md)
- Architecture assessment and performance proposals: [docs/2026-12-27-architecture-and-performance-assessment.md](docs/2026-12-27-architecture-and-performance-assessment.md); acceptance checklist and registered limitations for the Phase 1 redaction fixes: [docs/2026-12-28-phase1-acceptance.md](docs/2026-12-28-phase1-acceptance.md) (both in Chinese).
- Historical work records were archived during cleanup: the `2026-12-16` to `2026-12-17` logs remain accessible via `git show da10583:docs/<filename>`; the `2026-12-22` to `2026-12-27` code review, ecosystem survey, stage records and engineering handoff remain accessible via `git show ec310d4:docs/<filename>` (lists in sections 7.4 and 7.5 of the roadmap).

---

## Acknowledgments & License

Released under the [MIT License](LICENSE). Prompts and transcript serialization are adapted from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/tree/787f87af8420e55fb7f3c51e254db696e6eb3ab2), and host integration follows [ZCode 4.2.0](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b). See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for full notices.
