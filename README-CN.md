<p align="center">
  <img src="assets/logo/cinepull-logo-512.png" width="96" height="96" alt="Cinepull logo" />
</p>

<h1 align="center">Cinepull</h1>

<p align="center">
  <strong>自由拉取任何视频。可自托管、可公开运营的 Web 视频下载器、零积分字幕稿提取器与 Streamable HTTP MCP 服务。</strong>
</p>

<p align="center">
  <a href="README.md">English</a> • <a href="README-CN.md">简体中文</a> • <a href="docs/README.md">文档索引</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-3b52d9.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Next.js-16-111114.svg" alt="Next.js 16" />
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-3b52d9.svg" alt="MCP Streamable HTTP" />
  <img src="https://img.shields.io/badge/Docker-Single%20Image-c26d48.svg" alt="Docker Single Image" />
  <a href="glama.json"><img src="https://img.shields.io/badge/Glama-MCP%20Ready-111114.svg" alt="Glama MCP" /></a>
</p>

---

## 界面预览

|              桌面端（浅色 Porcelain）               |               桌面端（深色 Velvet）                |
| :-------------------------------------------------: | :------------------------------------------------: |
| ![Cinepull 桌面浅色](screenshots/desktop-light.png) | ![Cinepull 桌面深色](screenshots/desktop-dark.png) |

|             活动舞台（解析与画质抽屉）             |           移动端（`390×844` 单屏适配）           |
| :------------------------------------------------: | :----------------------------------------------: |
| ![Cinepull 活动舞台](screenshots/active-stage.png) | ![Cinepull 移动端](screenshots/mobile-light.png) |

---

## 核心特性

| 模块                        | 能力说明                                                                                                                                                                                                                                                                           |
| :-------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **v3d Silk Editorial 界面** | 26 层参数化丝绸飘带 `<canvas>`（支持 `prefers-reduced-motion` 静态降级）、无闪烁 `light-dark()` + `color-scheme`、`en` / `zh-CN` 双语切换、全局粘贴洗链以及 `oklab` 渐变进度按钮。                                                                                                 |
| **口令与分享文本洗链**      | 在页面任意位置粘贴抖音、Bilibili、小红书、TikTok、YouTube、X、Instagram 或 `.m3u8` 杂乱分享文案，本地即时提纯为规范 URL。                                                                                                                                                          |
| **三路径媒体引擎**          | 服务端严格通过 `execFile`（`shell: false` 与 `--` 参数隔离）调度 `yt-dlp`（集成 Deno 与可选 `bgutil-ytdlp-pot-provider`）、`ffmpeg`（HLS/DASH 混流）与 `aria2c`/HTTP Range，支持按平台配置 `EXTRACTOR_PROXY_URL`。                                                                 |
| **零积分字幕稿提取**        | 通过 `/api/transcript` 或 MCP `cinepull_transcript` 在数秒内将 WebVTT/SRT 字幕转换为整洁 Markdown 或 `.srt`，**消耗 0 积分**。                                                                                                                                                     |
| **隔离存储与生命周期**      | `/data/tmp/<job_id>/` 任务目录隔离、同视频同画质去重缓存、HMAC 签名下载链接（最多 3 次下载，支持 HTTP Range）、`active_streams > 0` 删除锁、5 分钟 TTL 清理（默认 30 分钟）、5 GiB LRU 淘汰与可选 R2 直链（`DELIVERY_MODE=r2`）。                                                  |
| **双模式与积分体系**        | 默认 `PUBLIC_MODE=false`（零配置自托管、无登录限制）；开启 `PUBLIC_MODE=true` 后启用 Better Auth（GitHub/Google OAuth + 邮箱验证，或接入 Logto FireTable ID）、Turnstile、`credit_ledger` 原子预扣/失败退款、3 仓库 GitHub Star 与 4K 解锁任务、`cp_live_...` API Key 及四维限流。 |
| **AI Agent 与 MCP 服务**    | 原生提供 Streamable HTTP MCP 端点 `/api/mcp`（`cinepull_probe`、`cinepull_download`、`cinepull_transcript`、`cinepull_job_status`），以及 `/llms.txt`、`/openapi.json`、`/.well-known/mcp.json`、`glama.json` 与 `skills/cinepull/SKILL.md`。                                      |

---

## 快速开始

### 1. Docker Compose 一键自托管（推荐）

```bash
cp .env.example .env
# 编辑 .env，填入随机高强度 BETTER_AUTH_SECRET 与 DOWNLOAD_HMAC_SECRET
docker compose up -d --build
```

默认以 `PUBLIC_MODE=false` 启动在 `http://localhost:3000`，无需登录即可使用。检查健康状态：

```bash
curl -sf http://localhost:3000/api/health
```

若需要启用 YouTube PO-Token 辅助服务：

```bash
BGUTIL_POT_PROVIDER_URL=http://bgutil-pot:4416 docker compose --profile pot up -d
```

详细配置见 [本地部署指南](docs/DEPLOY_LOCAL.md) 与 [VPS / Cloudflare R2 部署指南](docs/DEPLOY_VPS.md)。

### 2. 本地开发

```bash
pnpm install
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm db:migrate
pnpm dev
```

---

## AI Agent 与 MCP 接入

Cinepull 在 **`/api/mcp`** 提供无状态 Streamable HTTP MCP 服务，并附带完整发现清单：

- **MCP 端点**：`POST` / `GET` / `DELETE /api/mcp`（需携带 `Accept: application/json, text/event-stream`）
- **发现端点**：`/llms.txt`、`/openapi.json`、`/.well-known/mcp.json`、`glama.json`
- **Agent Skill**：[`skills/cinepull/SKILL.md`](skills/cinepull/SKILL.md)

```json
{
  "mcpServers": {
    "cinepull": {
      "type": "http",
      "url": "http://localhost:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer cp_live_your_key_here"
      }
    }
  }
}
```

在 `PUBLIC_MODE=false` 下无需密钥即可调用；在 `PUBLIC_MODE=true` 下请前往界面账号弹窗创建 `cp_live_...` API Key。更多说明请查阅 [MCP 接入文档](docs/MCP.md)。

---

## 文档与规范

- **[文档索引](docs/README.md)** — 架构、REST API、认证与积分、MCP、安全设计、部署与 CI/测试
- **[贡献指南](CONTRIBUTING.md)** — Conventional Commits 规范、零密钥守则与提交前检查
- **[MIT 开源协议](LICENSE)** — Copyright (c) 2026 FireTable
- **[行为准则](CODE_OF_CONDUCT.md)** — Contributor Covenant 2.1
- **[安全策略](SECURITY.md)** — 漏洞请私下报告，不要提交公开 Issue
- **官方托管实例** — [dl.firetable.tech](https://dl.firetable.tech)（[服务条款](https://www.firetable.tech/terms) · [隐私政策](https://www.firetable.tech/privacy)）。自托管实例由各自管理员运营，不适用上述政策。
