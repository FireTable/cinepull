# Local & Docker Self-Host Deployment

This guide covers running Cinepull locally with Docker Compose or Node.js 24.

## Option A: Single-Image Docker Compose (Recommended)

1. **Create `.env` from template**:

```bash
cp .env.example .env
```

Set strong random values for `BETTER_AUTH_SECRET` and `DOWNLOAD_HMAC_SECRET` (at least 32 characters). Leave `PUBLIC_MODE=false` for zero-login self-hosted usage.

2. **Start Cinepull + PostgreSQL 16**:

```bash
docker compose up -d --build
```

3. **Verify Health & Tools**:

```bash
curl -sf http://localhost:3000/api/health
```

The container runs as non-root user `cinepull` (UID `10001`), automatically runs idempotent migrations (`node /app/scripts/db-migrate.ts`), bundles `yt-dlp`, `deno`, `ffmpeg`, `aria2c`, and `bgutil-ytdlp-pot-provider`, and persists `/data/tmp` in the `cinepull-tmp` volume.

### Optional YouTube PO-Token Sidecar & Extractor Proxy

If YouTube requires PO tokens or your host IP needs an extraction proxy:

```bash
# Optional per-platform or global proxy in .env:
# EXTRACTOR_PROXY_URL=http://127.0.0.1:7890
# EXTRACTOR_PROXY_YOUTUBE=http://127.0.0.1:7890
# BGUTIL_POT_PROVIDER_URL=http://bgutil-pot:4416

docker compose --profile pot up -d
```

## Option B: Local Node.js 24 Development

Prerequisites: Node.js `>=22` (Node 24 recommended), `pnpm@10.12.2`, Docker (for isolated PostgreSQL on `:5433`), plus `ffmpeg`, `yt-dlp`, `deno`, and `aria2`.

```bash
pnpm install
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm db:migrate
pnpm dev
```

Open `http://localhost:3000`.
