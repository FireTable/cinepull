# CLAUDE.md — Cinepull Project Instructions

See [`AGENTS.md`](./AGENTS.md) for the complete architecture map, security invariants, and verification commands.

## Quick Rules

- **Secrets**: Never read, print, log, or commit `~/.agents/.env` values or `.env` files. Pass only non-secret runtime flags into `window.__CONFIG__` (`lib/env.ts`).
- **Security**: All external URLs pass `lib/security/ssrf.ts`; all media subprocesses use `lib/security/exec.ts` (`execFile`, `shell: false`, `--`).
- **Database Isolation**: Integration and E2E tests use PostgreSQL 16 on `127.0.0.1:5433` via `docker-compose.test.yml` (`DATABASE_URL_TEST`).
- **Shell Compatibility**: Keep `scripts/check-secrets.sh` compatible with macOS bash 3.2 (`set -euo pipefail`, no `mapfile`) and `scripts/start.sh` strictly POSIX `sh`.
- **Protected Test Suite**: Do not edit files under `tests/e2e-suite/`.
- **Required Checks Before Finishing**:
  - `pnpm lint` (`oxlint --type-aware --type-check && oxfmt --check`)
  - `pnpm typecheck`
  - `pnpm test:unit` & `pnpm test:integration`
  - `bash scripts/check-secrets.sh` & `gitleaks detect --no-git --source . --config .gitleaks.toml`
  - `env -u DATABASE_URL -u BETTER_AUTH_SECRET -u DOWNLOAD_HMAC_SECRET pnpm build`
