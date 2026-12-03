# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.12.2 --activate
COPY package.json pnpm-lock.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

FROM deps AS builder
WORKDIR /app
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build \
    && cp -RL /app/node_modules/postgres /tmp/postgres-pkg

FROM node:24-bookworm-slim AS runner
ARG TARGETARCH
WORKDIR /app

# Install runtime media & system packages: tini, ffmpeg, aria2, python3 + venv, curl, unzip
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      unzip \
      tini \
      ffmpeg \
      aria2 \
      python3 \
      python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Install yt-dlp[default] and bgutil-ytdlp-pot-provider plugin in isolated venv
RUN python3 -m venv /opt/ytdlp \
    && /opt/ytdlp/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/ytdlp/bin/pip install --no-cache-dir "yt-dlp[default]" bgutil-ytdlp-pot-provider \
    && ln -sf /opt/ytdlp/bin/yt-dlp /usr/local/bin/yt-dlp

# Install official Deno binary for amd64 / arm64
RUN ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "${ARCH}" in \
         amd64) DENO_ARCH="x86_64-unknown-linux-gnu" ;; \
         arm64) DENO_ARCH="aarch64-unknown-linux-gnu" ;; \
         *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/denoland/deno/releases/latest/download/deno-${DENO_ARCH}.zip" -o /tmp/deno.zip \
    && unzip -q /tmp/deno.zip -d /usr/local/bin \
    && chmod 0755 /usr/local/bin/deno \
    && rm -f /tmp/deno.zip

# Create non-root user uid 10001 and /data/tmp workspace
RUN groupadd -g 10001 -r cinepull \
    && useradd -u 10001 -g cinepull -m -d /home/cinepull -s /bin/sh cinepull \
    && mkdir -p /data/tmp /app \
    && chown -R 10001:10001 /data /app /home/cinepull

# Copy standalone Next.js output + static assets + migration runner + zero-dep postgres
COPY --from=builder --chown=10001:10001 /app/.next/standalone ./
COPY --from=builder --chown=10001:10001 /app/.next/static ./.next/static
COPY --from=builder --chown=10001:10001 /app/db/migrations ./db/migrations
COPY --from=builder --chown=10001:10001 /app/scripts/db-migrate.ts ./scripts/db-migrate.ts
COPY --from=builder --chown=10001:10001 /tmp/postgres-pkg ./node_modules/postgres
COPY --chown=10001:10001 scripts/start.sh /usr/local/bin/start.sh
RUN chmod 0755 /usr/local/bin/start.sh

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_TMP_DIR=/data/tmp \
    HOME=/home/cinepull \
    XDG_CACHE_HOME=/data/tmp/.cache

VOLUME ["/data"]

USER cinepull

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/start.sh"]
