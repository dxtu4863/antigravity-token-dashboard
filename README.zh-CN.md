<div align="center">
  <img src="assets/icon.png" width="84" alt="Antigravity Token Dashboard 图标" />
  <h1>Antigravity Token Dashboard</h1>
  <p><strong>专为 Antigravity 打造的本地桌面端 Token 监控、悬浮窗与配额感知自动续跑管理器。</strong></p>
  <p>实时掌握 Token 消耗、多源 API 成本、5h / 本周配额曲线与会话诊断，并在配额重置后自动续跑中断任务。</p>

  <p>
    <a href="https://github.com/dxtu4863/antigravity-token-dashboard/stargazers"><img src="https://img.shields.io/github/stars/dxtu4863/antigravity-token-dashboard?style=flat-square" alt="GitHub Stars" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A518-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/electron-desktop-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron" />
    <img src="https://img.shields.io/badge/privacy-100%25%20local-success?style=flat-square" alt="100% Local" />
    <img src="https://img.shields.io/badge/UI-EN%20%7C%20%E4%B8%AD%E6%96%87-informational?style=flat-square" alt="双语界面" />
  </p>

  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
</div>

<p align="center">
  <img src="assets/screenshots/overview.png" width="49%" alt="概览与趋势看板" />
  <img src="assets/screenshots/quota-history.png" width="49%" alt="配额消耗速率与历史曲线" />
</p>
<p align="center">
  <sub><em>左：概览与趋势（Token 用量、缓存节省、7 日均线成本趋势）· 右：5h / 本周实时配额消耗速率、耗尽 ETA 预警与历史曲线</em></sub>
</p>

---

## 为什么做这个工具？

每天用 **Antigravity** 写代码，很快会遇到三个痛点：

1. **配额像黑盒** — 往往写到一半才突然撞上 5 小时 / 周额度上限，或者重置前还剩 60% 额度白白过期。
2. **算不清真实账单** — 单看 Token 总量很难判断订阅是否回本，也不知道换到 OpenRouter / LiteLLM / 官方 API 按量计费要花多少钱。
3. **等重置太打断心流** — 长任务中途被限额打断，还得盯着时间手动发消息让它继续。

**Antigravity Token Dashboard** 用一个轻量、纯本地的 Electron 应用把这三个问题一次解决：**无云端账号、无遥测、不上传任何对话数据**。

## 核心功能

| 模块 | 功能亮点 |
| :--- | :--- |
| **桌面悬浮窗与系统托盘** | 置顶迷你悬浮窗（35%–100% 透明度可调），实时显示剩余配额与用量；全局快捷键 **`Ctrl+Shift+A`**（macOS 为 `Cmd+Shift+A`）一键显隐。 |
| **配额消耗速率与历史曲线** | 本地保留最长 14 天 / 最多 2000 个采样点，绘制 5h 与本周剩余曲线，估算消耗速率与隐含容量；**重置前 ≤ 30 分钟且剩余 ≥ 40%** 自动弹窗提醒，避免额度浪费。 |
| **多源定价与订阅回本倍率** | 拉取 **OpenRouter** 与 **LiteLLM** 公共价格表（6 小时本地缓存 + 模型别名/后缀回退匹配），支持自定义单价、**USD / CNY** 换算与月费 ROI 计算。 |
| **六大视图分析看板** | **概览与趋势**、**时间与时长分析**、**模型与明细**（按天 / 按周 / 按月 / 最近会话 / 高耗 Top 10）、**AI 报告与复盘**、**洞察与搜索**、**自动续跑**。 |
| **会话洞察与全文检索** | 索引本地 `~/.gemini/antigravity/brain` 转录记录，支持按提问、文件名、报错与标签搜索，提供会话诊断与一键生成续接 Prompt。 |
| **配额感知自动续跑队列** | 任务挂入队列后，等待重置时间过后再缓冲 **90 秒**，且确认剩余配额 **≥ 15%** 才调用本地 `agy` CLI 续跑，附带实时步骤日志与桌面通知。 |
| **Windows 自启动守护（可选）** | 提供 PowerShell 守护脚本（`watch-antigravity.ps1`），检测到 Antigravity 启动时自动拉起看板。 |
| **中英双语界面** | 看板与悬浮窗支持中英文一键切换。 |

## 架构概览

```mermaid
flowchart LR
    A["本地 Antigravity<br/>(~/.gemini/antigravity/brain)"] --> B["会话洞察与检索服务"]
    C["ccusage CLI<br/>(已禁用遥测)"] --> D["统计汇总服务"]
    E["agy CLI<br/>(配额查询与续跑)"] --> F["配额历史与自动续跑队列"]
    G["OpenRouter & LiteLLM<br/>(6h 本地价格缓存)"] --> H["多源定价服务"]
    B & D & F & H --> I["本地 HTTP 服务<br/>(仅监听 127.0.0.1:3456)"]
    I --> J["Electron 桌面看板<br/>(六大视图 + 系统托盘)"]
    I --> K["置顶悬浮窗<br/>(Ctrl/Cmd+Shift+A)"]
```

## 快速开始

### 环境要求

- **Node.js** `18+`（支持 ESM）
- 本地已安装 **Antigravity** 桌面端和/或 **`agy` CLI**
- 桌面守护脚本面向 **Windows**；核心看板与 Web 模式基于 Node.js / Electron

### 安装与运行

```bash
git clone https://github.com/dxtu4863/antigravity-token-dashboard.git
cd antigravity-token-dashboard
npm install
```

**桌面端模式（Electron + 系统托盘 + 悬浮窗）：**

```bash
npm start
```

**纯 Web 模式（仅启动本地 HTTP 服务）：**

```bash
npm run web
```

默认监听 `http://127.0.0.1:3456`（可通过 `PORT` 环境变量修改）。

### 快捷键与配置

- **`Ctrl+Shift+A`**（macOS：`Cmd+Shift+A`）— 切换桌面悬浮窗显隐
- **代理设置（可选）** — 默认直连，若环境变量已配置 `HTTP_PROXY` / `HTTPS_PROXY` 会自动沿用；也可在应用内 **设置** 填写代理地址，或填 `direct` 强制直连。
- **预算与提醒** — 支持自定义每日 USD 预算、每日 Token 上限、订阅月费（ROI）、币种汇率、悬浮窗透明度与重置前余量提醒。

### 可选：Windows 开机守护

检测到 Antigravity 启动后自动拉起看板：

```powershell
# 添加开机启动快捷方式
.\install-watcher-autostart.ps1

# 移除开机启动快捷方式
.\uninstall-watcher-autostart.ps1
```

也可直接运行 `.\start.ps1` 无窗口启动一次。

## 隐私与安全

- **仅限本地访问** — HTTP 服务仅绑定 `127.0.0.1`，校验 `Host` 头并拦截跨站 API 请求。
- **零遥测** — 调用 `ccusage` 时强制设置 `CCUSAGE_TELEMETRY_DISABLED=1`，不包含任何埋点统计。
- **运行数据不入库** — `data/` 下的价格缓存、配额历史、复盘记录、续跑队列与日志均已写入 `.gitignore`。
- **透明外网请求** — 仅在刷新价格时请求 OpenRouter 与 LiteLLM 的公开模型价格 JSON，并在本地缓存 6 小时。

## Roadmap

- [ ] 内置演示数据模式（`npm run demo`），方便一键预览界面
- [ ] 提供开箱即用的 Windows / macOS 打包安装包
- [ ] 支持按周 / 按月导出 CSV / Markdown 用量报表
- [ ] 可选的自定义告警阈值与 Webhook 通知

欢迎提 [Issue](https://github.com/dxtu4863/antigravity-token-dashboard/issues) 或 PR 一起完善！

## 开源协议

[MIT](./LICENSE) © [dxtu4863](https://github.com/dxtu4863)

---

<p align="center">
  如果这个小工具帮你省下了额度、少踩了限流坑，欢迎点一个 <strong>Star</strong> 支持！
</p>
