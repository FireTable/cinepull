# Security Model

Cinepull treats every user-supplied URL, share text, and media stream as untrusted input.

## 1. Multi-Hop DNS SSRF Guard (`lib/security/ssrf.ts`)

`assertSafeUrl(rawUrl)` runs before any probe, transcript fetch, or job execution:

- Accepts only `http:` and `https:` schemes (rejects `file:`, `ftp:`, `data:`, embedded credentials).
- Resolves hostnames via `node:dns` (`lookup(..., { all: true })`) and inspects **every** returned IPv4/IPv6 address, blocking:
  - Loopback (`127.0.0.0/8`, `::1`)
  - RFC 1918 private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`)
  - Link-local & cloud metadata (`169.254.0.0/16` including `169.254.169.254`, `fe80::/10`)
  - Tailscale / CGNAT (`100.64.0.0/10`)
  - IPv6 ULA (`fc00::/7`), unspecified (`0.0.0.0/8`, `::`), and IPv4-mapped IPv6 (`::ffff:*`)
- Follows up to 5 HTTP `3xx` redirects manually (`redirect: "manual"`), re-validating every redirect `Location` URL and resolved IP on each hop (`403 SSRF_BLOCKED`).
- `SSRF_TEST_ALLOW_ORIGINS` is strictly disabled whenever `NODE_ENV === "production"`.

## 2. Subprocess & Command Injection Safety (`lib/security/exec.ts`)

- All external binaries (`yt-dlp`, `ffmpeg`, `ffprobe`, `aria2c`, `deno`) are executed exclusively via `child_process.execFile` with `shell: false` and explicit argument arrays.
- Every network/file operand is preceded by `--` so URLs or filenames starting with `-` can never be parsed as flags.
- `jobId` (`/^cpj_[A-Za-z0-9_-]{8,64}$/`), `formatId`, and artifact extensions (`ALLOWED_ARTIFACT_EXTENSIONS`) are strictly validated against allowlists.
- `resolveJobFilePath()` checks `lstat()` and `realpath()` against symlink escapes outside `$DATA_TMP_DIR/<job_id>/`.

## 3. Signed Download Links, Ownership & `active_streams`

- `lib/security/hmac.ts`: Download URLs are signed with `HMAC-SHA256` (`v1:<jobId>:<expMs>:<nonce>`) and verified using `crypto.timingSafeEqual`.
- `max_downloads = 3`: Each completed job allows at most 3 full downloads (`410 MAX_DOWNLOADS_REACHED` afterward), while continuation `Range` requests with valid `If-Range` / `cp_dl_<jobId>` cookie do not double-count.
- `DELETE /api/jobs/[id]` rotates `hmac_nonce` immediately so existing download links become invalid (`410 JOB_DELETED`) and preserves physical files while `active_streams > 0`.
- Job metadata/SSE/delete routes enforce `userId` ownership for authenticated/API-key jobs and `cp_guest` cookie or signed `jobToken` for guest jobs.

## 4. Secrets & Repository Scanning

- Server secrets (`BETTER_AUTH_SECRET`, `DOWNLOAD_HMAC_SECRET`, OAuth/Resend/Turnstile/R2 keys) are never passed into `window.__CONFIG__` or `NEXT_PUBLIC_*`.
- Secret hygiene is enforced locally and in CI via `scripts/check-secrets.sh` and `.gitleaks.toml`.
