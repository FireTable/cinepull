# AGENTS.md — Cinepull Engineering Guide

Operational instructions for AI coding agents working in `/Users/FireTable/OpenClaw/Code/cinepull`.

## Architecture & Module Map

- `app/`: Next.js 16 App Router pages (`page.tsx`, `layout.tsx`, `login/`, SEO pages `/youtube-downloader`, `/douyin-downloader`, `/bilibili-downloader`, `/agent-skill`) and route handlers:
  - `app/api/health/route.ts` — PostgreSQL + `yt-dlp`/`deno`/`ffmpeg`/`aria2c` healthcheck
  - `app/api/probe/route.ts` — share-text distillation + format probe
  - `app/api/transcript/route.ts` — 0-credit Markdown/SRT subtitle extraction
  - `app/api/jobs/**` — job creation, status/delete, SSE events (`/events`), Range+HMAC stream (`/download`)
  - `app/api/auth/[...all]/route.ts`, `app/api/account/summary`, `app/api/keys/**`, `app/api/missions/**`, `app/api/admin/**`
  - `app/api/mcp/route.ts` — Streamable HTTP MCP server (`POST`/`GET`/`DELETE`)
  - `app/llms.txt/route.ts`, `app/openapi.json/route.ts`, `app/.well-known/mcp.json/route.ts`
- `components/`: v3d Silk Editorial UI (`silk-canvas.tsx`, `cinepull-studio.tsx`, `command-bar.tsx`, `active-stage.tsx`, `account-dialog.tsx`, etc.)
- `db/`: Drizzle client (`db/client.ts` lazy Proxy), schema barrel (`db/schema.ts`), SQL migrations (`db/migrations/`)
- `lib/`:
  - `lib/env.ts` — lazy server config + non-secret `getPublicClientConfig()` (`window.__CONFIG__`)
  - `lib/distill/` — share-text URL distillation & platform detection
  - `lib/security/` — multi-hop DNS SSRF guard (`ssrf.ts`), safe `execFile` wrapper (`exec.ts`), HMAC download links (`hmac.ts`), Turnstile (`turnstile.ts`), 4D rate limiter (`rate-limit.ts`)
  - `lib/engine/` — `probe.ts`, `ytdlp.ts`, `ffmpeg.ts`, `aria2.ts`, `http.ts`, `transcript.ts`
  - `lib/storage/` — `/data/tmp/<job_id>/` isolation, dedup, `active_streams` lock, 5-min sweeper, 5 GiB LRU, Cloudflare R2 adapter (`r2.ts`)
  - `lib/jobs/` — job schema, `PQueue` runner, SSE event bus, guest/user ownership
  - `lib/auth/` & `lib/credits/` — Better Auth + `@better-auth/api-key` (`cp_live_...`), `credit_ledger` (`SELECT ... FOR UPDATE`), quotas, missions, `download_logs`
  - `lib/mcp/` — origin resolution (`origin.ts`) and 4-tool Streamable HTTP MCP server (`server.ts`)
- `skills/cinepull/SKILL.md`: Bundled Agent Skill.
- `scripts/`: `db-migrate.ts`, `start.sh` (POSIX `sh`), `check-secrets.sh` (macOS bash 3.2 safe).

## Non-Negotiable Invariants

1. **Zero Secrets in Repo or Client**: Keep real credentials in `~/.agents/.env` only. Never print, log, or commit secrets, and never expose server secrets via `NEXT_PUBLIC_*`; pass only public flags via `window.__CONFIG__`.
2. **SSRF & Command Injection Safety**: Every outbound URL must pass `assertSafeUrl()` (manual DNS per redirect hop). Every subprocess (`yt-dlp`, `ffmpeg`, `ffprobe`, `aria2c`, `deno`) must run via `runSafeBinary()` (`execFile`, `shell: false`, array args + `--`).
3. **Database & Port Isolation**: Test PostgreSQL runs on `127.0.0.1:5433` (`docker-compose.test.yml`). Never touch port `5432` during tests.
4. **Secretless Build**: `pnpm build` (`next build`) must succeed without `DATABASE_URL`, `BETTER_AUTH_SECRET`, or `DOWNLOAD_HMAC_SECRET`.
5. **macOS Bash 3.2 Compatibility**: Shell scripts in `scripts/` must avoid bash 4+ features (`mapfile`, associative arrays, `${var,,}`) and guard empty arrays (`${ARR[@]+"${ARR[@]}"}`).
6. **Opaque-Box E2E Boundary**: Do **not** modify `tests/e2e-suite/` when implementing application features or fixes.

## Standard Verification Commands

```bash
bash -n scripts/check-secrets.sh && bash scripts/check-secrets.sh
gitleaks detect --no-git --source . --config .gitleaks.toml
sh -n scripts/start.sh
pnpm lint
pnpm typecheck
pnpm test:unit
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm db:migrate
pnpm test:integration
pnpm test:e2e
env -u DATABASE_URL -u BETTER_AUTH_SECRET -u DOWNLOAD_HMAC_SECRET pnpm build
```
