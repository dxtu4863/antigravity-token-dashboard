# Antigravity Token Dashboard

A local Electron desktop monitor, system tray companion, and floating widget for tracking [Antigravity](https://antigravity.google) token usage, estimated API cost, quota burn rate, conversation insights, and auto-resume tasks.

**English** | [中文说明](#中文说明)

## Features

- **Token & Cost Dashboard** — Tracks token usage and estimated USD/CNY cost via `ccusage`, enriched with multi-source pricing (OpenRouter & LiteLLM model price caches, with provider cost simulation).
- **Floating Desktop Widget & System Tray** — Lightweight always-on-top widget with configurable opacity, live quota readout, and quick toggle from the tray.
- **Quota Burn Rate & History Curve** — Samples 5-hour and weekly quota snapshots locally, plots remaining-quota curves, and supports optional leftover-quota alerts before reset.
- **Transcript Insights & Search** — Local indexing and search over Antigravity conversation transcripts (`~/.gemini/antigravity/brain`), session diagnostics, tags, and handoff prompt generation.
- **AI Report & Reflection** — Optional AI-generated usage summaries and session reflection records stored locally in `data/reflections.json`.
- **Auto-Resume Queue** — Schedules follow-up tasks to resume after quota resets via the local `agy` CLI.
- **Windows Auto-Start Watcher** — Optional PowerShell watcher (`watch-antigravity.ps1`) that launches the monitor automatically when Antigravity starts.
- **Bilingual UI** — Built-in Chinese / English interface switching.

## Requirements

- **Node.js** 18+ (ESM support)
- **Antigravity** desktop app and/or `agy` CLI installed locally
- **Windows** recommended for system tray watcher scripts; core web/desktop dashboard runs via Node.js / Electron

## Quick Start

```bash
git clone https://github.com/dxtu4863/antigravity-token-dashboard.git
cd antigravity-token-dashboard
npm install
```

Start as an Electron desktop app:

```bash
npm start
```

Or run the local web dashboard only (binds to `127.0.0.1:3456` by default, configurable via `PORT`):

```bash
npm run web
```

### Proxy Configuration

By default, the app connects directly or honors existing `HTTP_PROXY` / `HTTPS_PROXY` environment variables. You can also configure a proxy URL (or set `direct` to bypass environment proxies) inside the in-app **Settings** modal.

### Optional Windows Watcher Auto-Start

- `start.ps1` — Launches the Electron monitor hidden (respects existing proxy env vars).
- `install-watcher-autostart.ps1` — Adds a Startup shortcut that watches for the `Antigravity` process and opens the monitor automatically.
- `uninstall-watcher-autostart.ps1` — Removes the Startup shortcut.

## Privacy & Local Storage

- The HTTP server binds strictly to `127.0.0.1` (`localhost`) and blocks cross-origin API requests.
- All runtime files (`data/pricing-cache.json`, `data/quota-history.json`, `data/reflections.json`, `data/auto-resume-queue.json`, and logs) are stored locally and excluded via `.gitignore`.
- No personal telemetry is sent by this app (`CCUSAGE_TELEMETRY_DISABLED=1` is set when invoking `ccusage`).

## License

[MIT](./LICENSE)

---

## 中文说明

本地运行的 **Antigravity** Token 监控桌面端看板（Electron + 本地 HTTP 服务 + 系统托盘 + 悬浮窗），支持实时用量与费用估算、配额曲线、会话诊断与检索、Reflection 复盘以及配额重置后的自动续跑队列。

### 主要功能

- **Token 与费用看板**：基于 `ccusage` 汇总本地用量，结合 OpenRouter / LiteLLM 模型价格缓存估算 USD / CNY 费用，支持多供应商成本模拟对比。
- **桌面悬浮窗与系统托盘**：可调节透明度的置顶悬浮小窗与托盘快捷操作。
- **配额消耗速率与历史曲线**：本地定期采样 5h / 本周剩余配额并绘制曲线，支持重置前余量提醒。
- **会话洞察与检索**：读取本地 `~/.gemini/antigravity/brain` 转录记录，支持全文搜索、会话诊断、标签管理与续接提示词生成。
- **AI 报告与 Reflection**：可选生成使用报告与复盘记录（全部保存在本地 `data/` 目录）。
- **自动续跑队列**：配额重置后调用本地 `agy` CLI 继续未完成任务。
- **Windows 自启动守护**：可选通过 PowerShell 脚本监听 Antigravity 进程并自动拉起看板。

### 快速开始

```bash
git clone https://github.com/dxtu4863/antigravity-token-dashboard.git
cd antigravity-token-dashboard
npm install
npm start       # 启动 Electron 桌面端
# 或 npm run web  仅启动本地 Web 服务（默认 http://127.0.0.1:3456）
```

### 代理与隐私说明

- 默认直连，若环境中已设置 `HTTP_PROXY` / `HTTPS_PROXY` 会自动沿用；也可在应用内 **设置** 中手动填入代理地址，或填 `direct` 强制直连。
- 服务仅监听 `127.0.0.1`，并拒绝跨站 API 请求。
- 所有本地运行数据（`data/` 目录下的配额历史、反思记录、任务队列、价格缓存等）均已加入 `.gitignore`，不会上传到仓库。

### 开源协议

[MIT](./LICENSE)
