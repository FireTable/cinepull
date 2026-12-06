# Authentication, Credits, Quotas & Missions

Cinepull operates in two runtime modes controlled by `PUBLIC_MODE`.

## Operating Modes

- **`PUBLIC_MODE=false` (Default — Self-Host)**:
  - Zero-config local usage; login is not required.
  - Guests have unlimited downloads, `4K` quality unlocked, and `creditCost = 0`.
  - `/api/mcp` accepts unauthenticated requests.
- **`PUBLIC_MODE=true` (Public SaaS)**:
  - Enables Better Auth, Cloudflare Turnstile for unauthenticated web guests, immutable `credit_ledger` accounting, quality caps, missions, and 4-dimension rate limiting.
  - `/api/mcp` requires `Authorization: Bearer cp_live_...` (returns `401` if missing/invalid, `403 USER_BANNED` if banned).

## Authentication & API Keys (`lib/auth/`)

- **Better Auth (`lib/auth/config.ts`)**: Supports email + password (with Resend email verification redirecting to `/login/verified`), GitHub OAuth, and Google OAuth.
- **FireTable ID / Logto (optional)**: With `LOGTO_ENDPOINT`, `LOGTO_APP_ID`, and `LOGTO_APP_SECRET` set, signed-out users sign in via a full-page redirect (`display=redirect`) to Logto (OIDC, PKCE, with `/login?error=...` and `#agentNavBtn` exposing the single `"Continue with FireTable"` button), while Better Auth still issues the local session. Sign-out uses RP-initiated logout (`postLogoutRedirectURI: "/"` plus client `callbackURL: window.location.origin`) to end both sessions and return cleanly to the app origin. See [FireTable ID (Logto)](LOGTO.md).
- **Admin Bootstrap (`INITIAL_ADMIN_EMAIL`)**: Any user signing up/signing in with `INITIAL_ADMIN_EMAIL` is promoted to `roleId = "admin"` with unlimited credits and access to `/api/admin/*`.
- **API Keys (`@better-auth/api-key`)**: Signed-in users can mint up to 5 `cp_live_...` keys via `POST /api/keys` (plaintext shown once at creation; verified via `verifyApiKeyAndUser`).

## Tiers, Credits & Missions (`lib/credits/`)

| Tier                                                                                                                | Daily Limit | Bonus Credits               | Max Video Quality | Concurrency |
| :------------------------------------------------------------------------------------------------------------------ | :---------- | :-------------------------- | :---------------- | :---------- |
| **Guest** (per IP hash)                                                                                             | 1 / UTC day | 0                           | `720p_mp4`        | 1           |
| **Signed-in User**                                                                                                  | 2 / UTC day | 0                           | `1080p_mp4`       | 1           |
| **GitHub Star Missions** (3 repos: `FireTable/cinepull`, `FireTable/comfy-colab-kit`, `FireTable/project-xiaochun`) | —           | **+1** each (**+3** total)  | —                 | —           |
| **4K Upgrade Milestone** (`hd_upgrade`, after all 3 Stars)                                                          | 6 / UTC day | **+1** extra (**+4** total) | `4k_mp4`          | 2           |
| **Admin**                                                                                                           | Unlimited   | —                           | `4k_mp4`          | 2           |

### Credit Costs

- Transcripts (`markdown`, `srt`): **0 credits**
- Audio (`m4a`, `mp3_320k`): **1 credit** (`+1` if `> 100 MiB`)
- Video `720p_mp4`: **1 credit** base
- Video `1080p_mp4`: **2 credits** base
- Video `4k_mp4`: **4 credits** base
- Video size surcharge (when estimated size is known): `<= 100 MiB` (`+0`), `100–500 MiB` (`+1`), `500 MiB–1.5 GiB` (`+2`), `> 1.5 GiB` (`+4`)

### Ledger & Refund Safety (`lib/credits/ledger.ts`)

1. Pre-charges run inside a PostgreSQL transaction using `acquireActorLock` (`pg_advisory_xact_lock` + `SELECT ... FOR UPDATE` on `user` rows) and unique `idempotency_key` constraints so concurrent bursts never produce a negative balance.
2. Daily free allowance is consumed before `bonus_credits`.
3. If a job fails before completion, `refundCredits(jobId)` idempotently refunds the exact pre-charged split back to daily allowance and `bonus_credits`.

## 4-Dimension Rate Limiter (`lib/security/rate-limit.ts`)

In `PUBLIC_MODE=true`, requests are bounded across:

1. **IP** (`RATE_LIMIT_IP_MAX`, isolated from API-key callers)
2. **Account** (`RATE_LIMIT_USER_MAX`)
3. **API Key** (`RATE_LIMIT_API_KEY_MAX`)
4. **Global Queue Depth** (`MAX_QUEUE_DEPTH`)
