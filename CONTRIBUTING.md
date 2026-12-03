# Contributing to Cinepull

Thank you for contributing to Cinepull. Please follow these guidelines to keep the codebase clean, secure, and reproducible.

## Local Development Setup

```bash
pnpm install
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm db:migrate
cp .env.example .env
pnpm dev
```

PostgreSQL test isolation runs on `127.0.0.1:5433` (`docker-compose.test.yml`) so it never collides with host Postgres instances on `5432`.

## Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <imperative summary>
```

Common types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`.

## Zero-Secrets Policy

- **Never** commit `.env`, `.env.local`, `.env.production`, API keys (`cp_live_...`, `re_...`, `gho_...`), OAuth secrets, cookies, or private keys.
- Put local credentials in `~/.agents/.env` or an untracked `.env` file.
- Frontend code must never expose server secrets; only non-secret flags go into `window.__CONFIG__` via `getPublicClientConfig()`.
- Always run the secret scanner before committing:

```bash
bash scripts/check-secrets.sh
gitleaks detect --no-git --source . --config .gitleaks.toml
```

## Pre-PR Verification Checklist

Run the full check suite from the repository root:

```bash
pnpm lint
pnpm typecheck
pnpm test:unit
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm test:integration
pnpm test:e2e
env -u DATABASE_URL -u BETTER_AUTH_SECRET -u DOWNLOAD_HMAC_SECRET pnpm build
bash scripts/check-secrets.sh
```
