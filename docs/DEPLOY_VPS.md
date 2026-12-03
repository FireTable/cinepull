# VPS & Public SaaS Deployment (`PUBLIC_MODE=true`)

Run Cinepull as a public-capable service behind a TLS reverse proxy (Caddy or Nginx) with Cloudflare R2 delivery, OAuth, Resend email verification, and Turnstile protection.

## 1. Environment Configuration (`.env`)

Configure these values in your server `.env` (never commit `.env`):

```dotenv
PUBLIC_MODE=true
DELIVERY_MODE=r2
TRUST_PROXY=true

DATABASE_URL=postgresql://postgres:<strong_password>@postgres:5432/cinepull
BETTER_AUTH_URL=https://cinepull.example.com
BETTER_AUTH_SECRET=<64-char-random-hex>
DOWNLOAD_HMAC_SECRET=<64-char-random-hex>
INITIAL_ADMIN_EMAIL=admin@example.com

GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
RESEND_API_KEY=...
RESEND_FROM_EMAIL=noreply@example.com

TURNSTILE_SITE_KEY=...
TURNSTILE_SECRET_KEY=...

R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=cinepull-media
R2_PUBLIC_BASE_URL=https://media.example.com
```

## 2. Reverse Proxy (Caddy — SSE Friendly)

Ensure buffering is disabled for SSE (`/api/jobs/*/events`) and Streamable HTTP MCP (`/api/mcp`):

```caddyfile
cinepull.example.com {
  reverse_proxy 127.0.0.1:3000 {
    flush_interval -1
  }
}
```

## 3. Running with GHCR Image

```bash
docker compose pull
docker compose up -d
docker compose logs -f cinepull
```

When `DELIVERY_MODE=r2`, completed jobs are uploaded to Cloudflare R2 and `GET /api/jobs/[id]/download` issues `302` redirects to short-lived presigned R2 URLs while keeping local temporary files clean.
