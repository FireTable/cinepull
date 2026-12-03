# Cinepull Architecture

Cinepull is a single-repository, single-image **Next.js 16 + TypeScript + Drizzle ORM + PostgreSQL 16** application combining a Silk Editorial web workspace, a hardened media extraction engine, and a Streamable HTTP MCP server.

## High-Level Components

1. **Web UI (`app/`, `components/`, `lib/i18n/`, `lib/seo/`)**:
   - Inline `<head>` script resolves theme (`light` / `dark` / `light dark`) and language (`en` / `zh-CN`) prior to first paint and injects non-secret `window.__CONFIG__` via `getPublicClientConfig()`.
   - `SilkCanvas` renders a 26-layer parametric silk-ribbon `<canvas>` with pointer damping, focus tension, 500ms paste/distill surge, and 3.2x download flow speed (static fallback under `prefers-reduced-motion`).
   - `CommandBar` and global `paste` listeners distill messy share texts via `lib/distill/index.ts` before calling `POST /api/probe`.
   - `ActiveStage` renders the frosted 2-column stage with mode tabs (`video`, `audio`, `text`), inline quality drawer, `oklab` gradient progress CTA, and dynamic TTL/copy/delete footer.

2. **3-Path Media Engine (`lib/engine/`)**:
   - **Probing (`probe.ts`)**: Distills URL, verifies SSRF safety (`assertSafeUrl`), and inspects direct media headers, HLS `.m3u8` playlists, or `yt-dlp --dump-single-json` (+ Deno runtime and optional `BGUTIL_POT_PROVIDER_URL`).
   - **Download Execution (`ytdlp.ts`, `ffmpeg.ts`, `aria2.ts`, `http.ts`)**:
     - Extractor platforms (`youtube`, `bilibili`, `douyin`, `xiaohongshu`, `tiktok`, `x`, `instagram`) use `yt-dlp` (+ `deno` + `ffmpeg` merge).
     - HLS playlists (`.m3u8`) use `ffmpeg` muxing into MP4/M4A/MP3.
     - Direct media URLs use `aria2c` (or Node HTTP stream fallback) + `ffmpeg` transcode/remux when needed.
   - **Transcripts (`transcript.ts`)**: Fetches WebVTT/SRT captions (via SSRF-guarded HTTP fetch or `yt-dlp --write-subs`) and converts them to clean Markdown or `.srt` at **0 credits**.

3. **Job Lifecycle & SSE (`lib/jobs/`)**:
   - `createAndRunJob()` validates URL/SSRF, checks eligibility (`M3QuotaPolicy`), checks `(url_hash, mode, quality, storage_mode)` dedup cache, atomically pre-charges credits in a PostgreSQL transaction (`SELECT ... FOR UPDATE`), and enqueues work in `PQueue` (`MAX_GLOBAL_CONCURRENCY`, `MAX_QUEUE_DEPTH`).
   - Progress and terminal state transitions emit over an in-process bus (`lib/jobs/events.ts`), consumed by both `GET /api/jobs/[id]/events` (SSE) and MCP `cinepull_download` (`waitForCompletion: true`).

4. **Storage, Dedup, `active_streams` & Eviction (`lib/storage/`)**:
   - Completed files live strictly inside `$DATA_TMP_DIR/<job_id>/artifact.<ext>` (default `/data/tmp/<job_id>/`).
   - Dedup cache hits isolate artifacts via hardlink (`link`) or file copy (`copyFile`) into a new job directory (or R2 object copy in `DELIVERY_MODE=r2`).
   - `GET /api/jobs/[id]/download` atomically increments `active_streams` before streaming and decrements it on stream end/abort/close. `DELETE /api/jobs/[id]` marks `deleted_at = NOW()` and rotates `hmac_nonce` immediately, deferring physical deletion until `active_streams === 0`.
   - `startStorageSweeper()` runs every 5 minutes (`300_000` ms) to clean expired jobs (`JOB_TTL_SECONDS`, default 6h), orphaned temp directories, and LRU-evict oldest local artifacts (`last_accessed_at ASC`) whenever total disk usage exceeds `MAX_STORAGE_BYTES` (default 5 GiB).

5. **Database Schema (`db/`, `lib/auth/schema.ts`, `lib/jobs/schema.ts`, `lib/credits/schema.ts`)**:
   - 10 PostgreSQL tables managed via Drizzle ORM and idempotent SQL migrations (`scripts/db-migrate.ts`): `role`, `user`, `session`, `account`, `verification`, `apikey`, `jobs`, `credit_ledger`, `user_missions`, `download_logs`.
