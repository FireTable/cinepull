# Cinepull Documentation

Welcome to the Cinepull technical documentation. Choose a guide based on your role or task.

## Documentation Map

| Document                                      | Audience                     | Summary                                                                                                                                                                                                                                      |
| :-------------------------------------------- | :--------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Architecture](ARCHITECTURE.md)               | Contributors, Operators      | End-to-end request lifecycle, 3-path media engine (`yt-dlp`, `ffmpeg`, `aria2c`), storage isolation, dedup, TTL sweeper, 5 GiB LRU, and Cloudflare R2 delivery.                                                                              |
| [REST API Reference](API.md)                  | Integrators, Frontend        | Complete HTTP/SSE contract for `/api/health`, `/api/probe`, `/api/transcript`, `/api/jobs*`, `/api/account/summary`, `/api/keys*`, `/api/missions/*`, `/api/admin/*`, and discovery routes.                                                  |
| [Auth, Credits & Quotas](AUTH.md)             | Operators, Contributors      | `PUBLIC_MODE=false\|true`, Better Auth (OAuth & Resend), `INITIAL_ADMIN_EMAIL`, `cp_live_...` API keys, `credit_ledger` pre-charge/refund, tiers, missions, Turnstile, and 4D rate limits.                                                   |
| [FireTable ID (Logto)](LOGTO.md)              | Operators, Contributors      | Optional central OIDC sign-in via Logto: `LOGTO_*` env, callback URL, popup + BroadcastChannel flow, `direct_sign_in`, account linking by verified email, and `returnTo` sanitizing.                                                         |
| [MCP & Agent Skill](MCP.md)                   | AI Agent Builders            | Streamable HTTP MCP at `/api/mcp`, tool schemas (`cinepull_probe`, `cinepull_download`, `cinepull_transcript`, `cinepull_job_status`), client config, `/llms.txt`, `/openapi.json`, `/.well-known/mcp.json`, and `skills/cinepull/SKILL.md`. |
| [Security Model](SECURITY.md)                 | Security Auditors, Operators | Multi-hop DNS SSRF guard, `execFile` + `--` command injection prevention, HMAC-SHA256 download links, `active_streams` protection, and secret scanning (`gitleaks`, `check-secrets.sh`).                                                     |
| [Local Deployment](DEPLOY_LOCAL.md)           | Self-Hosters, Developers     | Docker Compose quick start (`PUBLIC_MODE=false`), local Node 24 + PostgreSQL `:5433` dev setup, optional `bgutil-pot` PO-token sidecar, and `EXTRACTOR_PROXY_URL`.                                                                           |
| [VPS & Public SaaS Deployment](DEPLOY_VPS.md) | Public Operators             | Running `PUBLIC_MODE=true` behind Caddy/Nginx (SSE `flush_interval -1`), `DELIVERY_MODE=r2`, OAuth/Resend/Turnstile configuration, and GHCR container updates.                                                                               |
| [CI & Testing](CI.md)                         | Contributors, Maintainers    | Vitest unit & PG `:5433` integration tests, Playwright system Chrome E2E, `oxlint`/`oxfmt`, secret scanning, and `.github/workflows/*`.                                                                                                      |

## Quick Links

- [Project README](../README.md) ([简体中文](../README-CN.md))
- [Contributing Guide](../CONTRIBUTING.md)
- [MIT License](../LICENSE)
- [Bundled Agent Skill](../skills/cinepull/SKILL.md)
