# CI, Testing & Verification

Cinepull uses a layered verification strategy across unit tests, real PostgreSQL integration tests, Playwright system-Chrome E2E tests, linting/formatting, secret scanning, and container checks.

## Local Test Commands

### 1. Lint, Format & Typecheck

```bash
pnpm lint          # oxlint --type-aware --type-check && oxfmt --check
pnpm format:fix    # auto-format with oxfmt
pnpm typecheck     # tsc --noEmit
```

### 2. Unit Tests (Vitest)

```bash
pnpm test:unit
```

Covers share-text distillation, SSRF DNS/redirect guards, `execFile` argv validation, HMAC signing/verification, credit ledger concurrency/refunds, storage LRU/TTL logic, health reporting, and transcript conversion.

### 3. Integration Tests (Real PG `:5433` + Local HTTP/HLS/VTT Server)

```bash
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm db:migrate
pnpm test:integration
```

Covers `tests/integration/media-engine.test.ts`, `tests/integration/auth-credits.test.ts`, and `tests/integration/mcp.test.ts`.

### 4. Browser E2E & Live Smoke

```bash
pnpm test:e2e      # Playwright using system Chrome (/Applications/Google Chrome.app/Contents/MacOS/Google Chrome)
pnpm test:live     # Manual live smoke against real platforms (requires network)
```

`pnpm test:live` (`tests/live/smoke.ts`) runs in self-host local mode against PostgreSQL `:5433` (`DATABASE_URL_TEST`) and an isolated `.data-tmp/live-smoke-*` workspace, testing YouTube, Bilibili, and Douyin (`LIVE_YOUTUBE_URL`, `LIVE_BILIBILI_URL`, `LIVE_DOUYIN_SHARE` overrides; `LIVE_REQUIRE_ANY=false` / `LIVE_REQUIRE_ALL=true` exit policy) and cleaning up test files and DB rows afterward.

### 5. Secret Scan & Production Build

```bash
bash -n scripts/check-secrets.sh && bash scripts/check-secrets.sh
gitleaks detect --no-git --source . --config .gitleaks.toml
env -u DATABASE_URL -u BETTER_AUTH_SECRET -u DOWNLOAD_HMAC_SECRET pnpm build
```

## GitHub Actions Workflows (`.github/workflows/`)

- `ci.yml`: Runs `oxfmt`, `oxlint`, `typecheck`, `test:unit`, `check-secrets.sh`, `build`, and PG 16 `test:integration`.
- `secret-scan.yml`: Runs `scripts/check-secrets.sh` and `gitleaks/gitleaks-action@v2` using `.gitleaks.toml`.
- `publish-ghcr.yml`: Builds and pushes multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io` on `v*` tags or `workflow_dispatch`.
- `release.yml`: Publishes GitHub Releases with generated notes on `v*` tags or `workflow_dispatch`.
