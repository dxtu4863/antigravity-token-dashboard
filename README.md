<div align="center">
  <img src="assets/icon.png" width="84" alt="Antigravity Token Dashboard Icon" />
  <h1>Antigravity Token Dashboard</h1>
  <p><strong>A local-first desktop monitor, floating widget, and quota-aware auto-resume manager for Antigravity.</strong></p>
  <p>Track token burn, real API cost across pricing sources, 5h/weekly quota curves, transcript diagnostics, and automatically resume interrupted tasks the moment your quota resets.</p>

  <p>
    <a href="https://github.com/dxtu4863/antigravity-token-dashboard/stargazers"><img src="https://img.shields.io/github/stars/dxtu4863/antigravity-token-dashboard?style=flat-square" alt="GitHub Stars" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A518-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/electron-desktop-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron" />
    <img src="https://img.shields.io/badge/privacy-100%25%20local-success?style=flat-square" alt="100% Local" />
    <img src="https://img.shields.io/badge/UI-EN%20%7C%20%E4%B8%AD%E6%96%87-informational?style=flat-square" alt="Bilingual UI" />
  </p>

  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>
</div>

<p align="center">
  <img src="assets/screenshots/overview.png" width="49%" alt="Overview & Trends Dashboard" />
  <img src="assets/screenshots/quota-history.png" width="49%" alt="Quota Burn Rate & History" />
</p>
<p align="center">
  <sub><em>Left: Overview &amp; Trends (token usage, cache savings, 7-day MA cost trend) · Right: Live 5h/weekly quota burn rate, ETA warning &amp; history curve</em></sub>
</p>

---

## Why I Built This

If you code with **Antigravity** daily, three things get frustrating fast:

1. **You fly blind on quota** — You only realize your 5-hour or weekly bucket is dry mid-task, or worse, watch 60% of it expire unused right before reset.
2. **You don't know your real cost** — Raw token counts don't tell you whether your subscription is actually paying off, or how a workflow would price out on OpenRouter / LiteLLM / direct APIs.
3. **Waiting for resets breaks flow** — When a long task pauses on quota exhaustion, you have to babysit the clock and manually remind the agent to continue.

**Antigravity Token Dashboard** solves all three in one lightweight, local-only Electron app — no cloud account, no telemetry, no external backend.

## Key Features

| Feature | What It Does |
| :--- | :--- |
| **Live Floating Widget & Tray** | Always-on-top mini widget with adjustable opacity (35%–100%), live quota readout, system tray controls, and global toggle hotkey **`Ctrl+Shift+A`** (`Cmd+Shift+A` on macOS). |
| **Quota Burn Rate & 14-Day History** | Records up to 2,000 quota snapshots over 14 days, plots remaining 5h / weekly curves, estimates burn rate & implied capacity, and fires a desktop alert when **≤ 30 min left with ≥ 40% unused quota**. |
| **Multi-Source Pricing & ROI** | Fetches live pricing from **OpenRouter** and **LiteLLM** (6-hour local cache with alias/suffix fallback matching), supports custom overrides, **USD / CNY** conversion, and monthly subscription ROI multiplier. |
| **6-View Analytics Dashboard** | **Overview & Trends**, **Time & Duration Analysis**, **Models & Breakdown** (daily / weekly / monthly / recent / Top 10 sessions), **AI Report & Reflection**, **Insights & Search**, and **Auto-Resume**. |
| **Transcript Insights & Handoff** | Indexes local `~/.gemini/antigravity/brain` transcripts for full-text search (prompts, filenames, errors, tags), session diagnostics, and one-click continuation prompt generation. |
| **Quota-Aware Auto-Resume Queue** | Schedules interrupted tasks to resume via local `agy` CLI after a **90s reset buffer** and **≥ 15% remaining quota** check, with live step logs and desktop notifications. |
| **Optional Windows Watcher** | Background PowerShell watcher (`watch-antigravity.ps1`) that automatically launches the monitor when the Antigravity process starts. |
| **Bilingual Interface** | Instant Chinese / English switching across the dashboard and floating widget. |

## How It Works

```mermaid
flowchart LR
    A["Local Antigravity<br/>(~/.gemini/antigravity/brain)"] --> B["Transcript Insights<br/>& Search Service"]
    C["ccusage CLI<br/>(telemetry disabled)"] --> D["Stats Service"]
    E["agy CLI<br/>(local quota & resume)"] --> F["Quota History<br/>& Auto-Resume Queue"]
    G["OpenRouter & LiteLLM<br/>(6h local price cache)"] --> H["Multi-Source<br/>Pricing Service"]
    B & D & F & H --> I["Local HTTP Server<br/>(127.0.0.1:3456 only)"]
    I --> J["Electron Dashboard<br/>(6 Views + System Tray)"]
    I --> K["Floating Widget<br/>(Ctrl/Cmd+Shift+A)"]
```

## Quick Start

### Prerequisites

- **Node.js** `18+` (ESM support)
- **Antigravity** desktop app and/or **`agy` CLI** installed locally
- **Windows** recommended for the optional auto-start watcher scripts (core Electron & Web dashboard run with Node.js / Electron)

### Install & Run

```bash
git clone https://github.com/dxtu4863/antigravity-token-dashboard.git
cd antigravity-token-dashboard
npm install
```

**Desktop mode (Electron + Tray + Floating Widget):**

```bash
npm start
```

**Web-only mode (no Electron window):**

```bash
npm run web
```

Opens locally at `http://127.0.0.1:3456` (override with the `PORT` environment variable).

### Shortcuts & Settings

- **`Ctrl+Shift+A`** (`Cmd+Shift+A` on macOS) — Toggle the floating widget
- **Proxy (optional)** — Direct by default; automatically honors existing `HTTP_PROXY` / `HTTPS_PROXY` env vars. You can also set a custom proxy URL (or `direct` to bypass env proxies) inside **Settings**.
- **Budgets & Alerts** — Configure daily USD budget, daily token limit, monthly subscription price (for ROI), currency/exchange rate, widget opacity, and leftover-quota reset alerts in **Settings**.

### Optional: Windows Auto-Start Watcher

Automatically launch the monitor whenever Antigravity starts:

```powershell
# Install Startup shortcut
.\install-watcher-autostart.ps1

# Remove Startup shortcut
.\uninstall-watcher-autostart.ps1
```

You can also launch hidden once via `.\start.ps1`.

## Local API Endpoints

All routes are served strictly on `127.0.0.1` and reject cross-origin requests:

- `GET /api/health` · `/api/stats` · `/api/quota-analytics` · `/api/reflections`
- `POST /api/refresh-pricing` · `/api/ai-report` · `/api/reflection`
- `GET /api/insights/overview` · `/api/insights/search` · `/api/insights/session-diagnostics` · `/api/insights/handoff`
- `POST /api/insights/session-meta` · `/api/insights/pricing-sim`
- `/api/auto-resume` · `/api/auto-resume/tasks` · `/api/auto-resume/tasks/cancel` · `/api/auto-resume/tasks/run` · `/api/auto-resume/check` · `/api/auto-resume/logs`

## Privacy & Security

- **Localhost only** — HTTP server binds exclusively to `127.0.0.1`, validates the `Host` header, and blocks cross-site API requests.
- **Zero telemetry** — Sets `CCUSAGE_TELEMETRY_DISABLED=1` when calling `ccusage`; no analytics or tracking are included.
- **No data in Git** — All runtime files under `data/` (`pricing-cache.json`, `quota-history.json`, `reflections.json`, `auto-resume-queue.json`, and `logs/`) are excluded via `.gitignore`.
- **Clean outbound traffic** — The only optional external HTTP calls fetch public model price tables from OpenRouter and LiteLLM (cached locally for 6 hours).

## Roadmap

- [ ] Built-in demo/mock mode (`npm run demo`) for trying the UI with sample data
- [ ] Pre-built Windows / macOS release installers
- [ ] CSV / Markdown export for weekly and monthly usage reports
- [ ] Configurable alert thresholds and custom webhook notifications (opt-in)

Have an idea or ran into an edge case? [Open an issue](https://github.com/dxtu4863/antigravity-token-dashboard/issues) or PR — contributions are very welcome!

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feat/your-feature`)
3. Commit your changes and open a Pull Request

## License

[MIT](./LICENSE) © [dxtu4863](https://github.com/dxtu4863)

---

<p align="center">
  If this saved you from hitting a surprise quota wall or wasting unused capacity, consider giving it a <strong>Star</strong>!
</p>
