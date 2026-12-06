# FireTable ID (Logto) Sign-In

Cinepull can use a self-hosted [Logto](https://logto.io) tenant as a central OIDC identity provider ("FireTable ID"). Better Auth stays the app's local session layer: Logto only authenticates the user, then Better Auth creates its normal 7-day session cookie, so roles, credits, API keys, and missions keep working unchanged.

The integration is **feature-flagged**. When the three `LOGTO_*` variables are not all set, Cinepull behaves exactly as before (direct GitHub/Google OAuth and email/password).

## How It Works

```mermaid
sequenceDiagram
    participant U as Browser (opener)
    participant P as Popup (same origin)
    participant C as Cinepull
    participant L as Logto
    U->>P: window.open(/api/sso/logto?method=email&display=popup&returnTo=/)
    P->>C: GET /api/sso/logto
    C-->>P: 302 to Logto /oidc/auth (state cookie, PKCE)
    P->>L: Sign in (Google / GitHub / Email / Passkey)
    L-->>P: 302 /api/auth/callback/logto?code=...
    P->>C: Better Auth exchanges code, verifies id_token, links account, sets session
    C-->>P: 302 /login/complete?display=popup&returnTo=/
    P->>U: BroadcastChannel("firetable-auth") { ok: true }, window.close()
    U->>C: GET /api/account/summary (refresh without reload)
```

- **Provider**: Better Auth `genericOAuth` plugin, provider id `logto`, OIDC discovery at `${LOGTO_ENDPOINT}/oidc/.well-known/openid-configuration`, PKCE, scopes `openid profile email identities offline_access`. ID tokens are verified against the discovery JWKS with a nonce.
- **Callback URL**: `${BETTER_AUTH_URL}/api/auth/callback/logto`. Better Auth 1.7 routes generic OAuth providers through the core `/callback/:id` endpoint (older Better Auth versions used `/api/auth/oauth2/callback/:id`).
- **Unified Entry Point**: When Logto is enabled, clicking **"Sign in"** (`#authNavBtn`) or the guest stage upsell while signed out—or navigating to `/login` without `?error=`—saves any active Studio URL draft to `sessionStorage` and triggers a direct full-page redirect to Logto's sign-in page (`method=email`, which offers Google, GitHub, Email, and Passkey together). Signed-in users clicking `#authNavBtn` still open `#accountDialog` (missions, API keys, logs), and `/login?error=...` or `#agentNavBtn` while signed out exposes the single `"Continue with FireTable"` retry button (`#firetableIdSignBtn` / `#loginFiretableIdBtn`). When Logto is disabled, the standard direct GitHub/Google buttons (`#githubSignBtn`, `#googleSignBtn`, `#loginGithubBtn`, `#loginGoogleBtn`) and local email/password form (`#emailAuthForm`) remain active for self-hosters. (`/api/sso/logto` also supports `method=github|google` with `direct_sign_in=social:*` if invoked directly.)
- **Redirect vs popup**: All UI entry points default to full-page redirect (`display=redirect`) so they avoid popup blockers, COOP `window.opener` severing, and Safari ITP issues; `/login/complete` returns to `returnTo` and the Studio restores any saved URL draft. `/api/sso/logto?display=popup` and `BroadcastChannel` completion remain supported if explicitly requested.
- **`returnTo` safety**: only same-origin relative paths are accepted (`lib/auth/logto.ts#sanitizeReturnTo`). Absolute URLs, `//host`, backslashes, control characters, `/api/*`, and `/login/complete` fall back to `/`.
- **Account linking**: `account.accountLinking.trustedProviders = ["logto"]`. A Logto sign-in whose email matches an existing **verified** local user is linked to that user. The Logto subject (`sub`) is stored as `account.account_id` with `provider_id = 'logto'`, so a later migration can map users one-to-one.

## Configuration

| Variable           | Example                       | Notes                                                                                  |
| :----------------- | :---------------------------- | :------------------------------------------------------------------------------------- |
| `LOGTO_ENDPOINT`   | `https://auth.firetable.tech` | Tenant origin. A trailing `/` or `/oidc` is stripped. `http:` only for loopback hosts. |
| `LOGTO_APP_ID`     | —                             | App ID of a Logto **Traditional Web** application.                                     |
| `LOGTO_APP_SECRET` | —                             | App secret. Server-only. It never reaches `window.__CONFIG__`.                         |

When enabled, `window.__CONFIG__.providers.logto` is `true`. When disabled, the key is absent and `providers` stays `{ github, google }`.

### Logto application setup

1. In the Logto Console create a **Traditional Web** application (e.g. "Cinepull").
2. Redirect URIs: `https://<your-domain>/api/auth/callback/logto` (plus `http://localhost:3000/api/auth/callback/logto` for local development).
3. Post sign-out redirect URIs: `https://<your-domain>` (and `http://localhost:3000`).
4. Copy the App ID and App secret into `LOGTO_APP_ID` / `LOGTO_APP_SECRET`, and set `LOGTO_ENDPOINT`.
5. Set `customClientMetadata: { "alwaysIssueRefreshToken": true }` on the Cinepull Traditional Web application (`PATCH /api/applications/{id}`) so Logto always issues a `refresh_token` alongside the 1h `access_token` on code exchange without requiring `prompt=consent`.
6. Enable the GitHub/Google social connectors in Logto (with token storage enabled on GitHub so Logto Secret Vault persists the social access token). Optionally set `LOGTO_GITHUB_CONNECTOR_ID` as a fallback if `.well-known/sign-in-exp` connector discovery is unavailable.

### Notes and limitations

- **GitHub Star mission & Account Center linking**: reads the user's own GitHub access token first from a locally linked `github` account (self-hoster mode), or otherwise ephemerally from Logto's Account API (`GET /api/my-account/identities/github/access-token`) using the user's `identities`-scoped OIDC access token (decrypted on Logto from its AES-256-GCM Secret Vault and never persisted in Cinepull's database).
  - **`GITHUB_NOT_LINKED` (400 / 404 from Logto)**: users who signed in with Google or Email without a linked GitHub identity receive an inline `Connect GitHub →` prompt that navigates to `GET /api/sso/logto/github-link?returnTo=%2F%3Fopen%3Dmissions`. That route requires an authenticated Cinepull session, discovers the `github` connector ID from `${LOGTO_ENDPOINT}/api/.well-known/sign-in-exp` (5-minute cache, fallback `LOGTO_GITHUB_CONNECTOR_ID`), and `302`s to Logto Account Center's single-task social bind endpoint (`${LOGTO_ENDPOINT}/account/social/<connectorId>?redirect=<origin>/?open=missions`). Account Center attaches GitHub directly to the active Logto user (avoiding split accounts or OIDC session bypass) and returns to `/?open=missions`, where Cinepull cleans the query param and reopens the Missions tab.
  - **`LOGTO_REAUTH_REQUIRED` (401/403)**: legacy sessions created before `alwaysIssueRefreshToken` (or whose refresh token expired/revoked) receive a FireTable ID re-auth prompt calling `startLogtoSignIn("email", "/?open=missions", "redirect")` to issue a fresh access token and refresh token.
- **Sign-out**: Configured with `postLogoutRedirectURI: "/"` on the Better Auth `genericOAuth` provider and `callbackURL: window.location.origin` in the client `authClient.signOut(...)` call. Signing out destroys the local Better Auth session, redirects to Logto `/oidc/session/end` to clear the SSO session, and returns cleanly to the app origin. (Register pure origin URLs in Logto's `postLogoutRedirectUris`, without business sub-paths.)
- **Discovery** runs when the auth instance starts. If Logto is unreachable at that moment, Better Auth tries discovery again on the next `logto` sign-in request.

## Local Testing

```bash
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test pnpm db:migrate
PUBLIC_MODE=true BETTER_AUTH_URL=http://localhost:3000 \
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test \
LOGTO_ENDPOINT=https://auth.example.com LOGTO_APP_ID=... LOGTO_APP_SECRET=... \
pnpm dev
```

Open `http://localhost:3000`, click **"Sign in"** to complete the full-page redirect flow at Logto, and confirm the browser returns to `http://localhost:3000/` with the updated signed-in account summary (the optional `?display=popup` mode updates the opener via `BroadcastChannel` instead).
