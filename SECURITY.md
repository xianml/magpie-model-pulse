# Security & Privacy Policy

**ModelPulse (`magpie-model-pulse`)** is a local-only Magpie page plugin. Because third-party GitHub plugins show Magpie's standard unreviewed notice ("may access your credentials or handle your requests"), this document states our exact security boundaries so you can verify them directly in the open source code.

## Security & Privacy Guarantees

1. **Zero Request Interception**
   - ModelPulse declares only `magpie.page` (no `magpie.middleware`, no `magpie.hooks`, no `magpie.agent`).
   - It **never** intercepts, logs, modifies, or proxies your regular chats, coding sessions, or agent traffic.

2. **Zero Provider Credential Access**
   - ModelPulse does **not** read provider OAuth tokens, browser cookies, or vendor session files.
   - All benchmark and anti-spoofing calls go solely through your local Magpie gateway (`http://127.0.0.1:<port>/v1/models` and `/v1/chat/completions`), using Magpie's standard local caller key (`~/.config/magpie/caller-keys.json`, or a specific key name you set in plugin options).

3. **Loopback-Only Local Service & Hardened IPC**
   - The embedded Bun HTTP server binds strictly to `127.0.0.1` (default port `3498`), never `0.0.0.0`.
   - Every `/api/*` request requires a per-boot cryptographic `X-Pulse-Token` injected only into the local HTML page, plus strict `Host` and `Origin` allowlist checks (tested in `tests/server.test.ts`).
   - Serves a desktop WKWebView-safe `Content-Security-Policy` with `frame-ancestors` restricted to Magpie's Wails origin and loopback.
   - Generated Pelican SVG/HTML previews render inside sandboxed `<iframe sandbox="allow-scripts">` elements with no access to parent DOM or API tokens.

4. **100% Local Data & Zero Telemetry**
   - All monitored models, score trajectories, and gzip-compressed artworks are stored locally in `~/.config/magpie/plugin-data/model-pulse/data.db` (SQLite).
   - Zero analytics, zero crash reporting, and zero third-party cloud uploads.
   - Outbound network requests occur **only** to user-configured alert webhook URLs (Feishu, DingTalk, WeCom, Telegram, ntfy, Bark, Gotify, ServerChan, or custom webhooks) when you explicitly configure or enable `gateway-notify` reuse.

5. **Zero External Runtime Dependencies & Open CI**
   - `package.json` has **zero** runtime `dependencies` (only Bun / Node built-ins are used at runtime).
   - Every push to `main` is verified by GitHub Actions (`.github/workflows/ci.yml`) running TypeScript type-checking, the full unit test suite, Vite/Bun build, and Magpie manifest validation.

## Reporting a Vulnerability

If you discover a security issue, please open a private security advisory on GitHub or report it via [GitHub Issues](https://github.com/xianml/magpie-model-pulse/issues).
