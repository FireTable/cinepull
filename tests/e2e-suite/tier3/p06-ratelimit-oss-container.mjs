import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { cooldownProbeIpBucketIfLimited, getErrorCode } from "./_helpers.mjs";

const execFile = promisify(execFileCb);

export const tests = [
  {
    id: "T3-26",
    feature: "F10+F12",
    title:
      "4D rate-limit burst (X-RateLimit-* -> 429 RATE_LIMITED + Retry-After) & multi-key isolation",
    tags: ["pairwise", "apikey", "ratelimit"],
    async run(ctx) {
      const userA = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const keyA = await ctx.helpers.provisionApiKey({
        client: userA.client,
        name: "t3-26-key-a",
      });
      const userB = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const keyB = await ctx.helpers.provisionApiKey({
        client: userB.client,
        name: "t3-26-key-b",
      });

      const clientA = ctx.http.createClient({ bearerToken: keyA.key });
      const clientB = ctx.http.createClient({ bearerToken: keyB.key });
      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;

      const first = await clientA.post("/api/probe", { url: targetUrl }, { omitCookies: true });
      assert.equal(first.status, 200, `Expected 200 on initial probe, got ${first.status}`);

      if (ctx.publicMode) {
        for (const h of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
          assert.ok(first.headers[h] !== undefined, `Missing ${h} header`);
          assert.ok(
            Number.isFinite(Number(first.headers[h])),
            `Non-numeric ${h}: ${first.headers[h]}`,
          );
        }
        const limit = Number(first.headers["x-ratelimit-limit"]);
        assert.ok(limit > 0, `Expected X-RateLimit-Limit > 0, got ${limit}`);

        let hit429 = null;
        try {
          const maxAttempts = Math.min(Math.max(limit + 8, 20), 120);
          for (let i = 0; i < maxAttempts; i++) {
            const res = await clientA.post("/api/probe", { url: targetUrl }, { omitCookies: true });
            if (res.status === 429) {
              hit429 = res;
              break;
            }
          }
          assert.ok(
            hit429,
            `Expected 429 RATE_LIMITED when bursting past ${limit} requests in PUBLIC_MODE=true`,
          );
          assert.equal(getErrorCode(hit429), "RATE_LIMITED");
          assert.ok(
            hit429.headers["retry-after"] !== undefined,
            "Expected Retry-After header on 429 response",
          );
        } finally {
          await cooldownProbeIpBucketIfLimited(ctx, hit429);
        }
      } else {
        for (let i = 0; i < 3; i++) {
          const seq = await clientA.post("/api/probe", { url: targetUrl }, { omitCookies: true });
          assert.equal(
            seq.status,
            200,
            `Self-host sequential probe #${i + 1} expected 200, got ${seq.status}`,
          );
        }
      }

      const keyBSummary = await clientB.get("/api/account/summary", { omitCookies: true });
      assert.equal(
        keyBSummary.status,
        200,
        `Key B account summary must remain accessible after Key A burst, got ${keyBSummary.status}`,
      );
    },
  },
  {
    id: "T3-27",
    feature: "F1+F20",
    title:
      "/api/health runtime parity with Dockerfile, scripts/start.sh, docker-compose*.yml, and .env.example",
    tags: ["pairwise", "health", "docker", "config"],
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const client = ctx.http.createClient();

      const health = await client.get("/api/health");
      assert.equal(health.status, 200, `Expected 200 from /api/health, got ${health.status}`);
      assert.equal(health.data?.db, "ok", `Expected db="ok", got ${health.data?.db}`);
      for (const binKey of ["ytDlp", "deno", "ffmpeg", "aria2c"]) {
        assert.equal(
          health.data?.binaries?.[binKey]?.available,
          true,
          `Expected binary ${binKey} available in /api/health`,
        );
      }

      const dockerfilePath = path.join(root, "Dockerfile");
      const startShPath = path.join(root, "scripts", "start.sh");
      const envExamplePath = path.join(root, ".env.example");
      assert.equal(fs.existsSync(dockerfilePath), true, "Missing Dockerfile");
      assert.equal(fs.existsSync(startShPath), true, "Missing scripts/start.sh");
      assert.equal(fs.existsSync(envExamplePath), true, "Missing .env.example");

      const df = fs.readFileSync(dockerfilePath, "utf8");
      assert.ok(df.includes("node:24"), "Dockerfile must use node:24");
      for (const tool of ["yt-dlp", "deno", "ffmpeg", "aria2"]) {
        assert.ok(df.includes(tool), `Dockerfile must install ${tool}`);
      }
      assert.ok(df.includes("/data/tmp"), "Dockerfile must configure /data/tmp");
      assert.ok(/EXPOSE\s+3000/.test(df), "Dockerfile must EXPOSE 3000");
      assert.ok(
        df.includes("HEALTHCHECK") && df.includes("/api/health"),
        "Dockerfile must define HEALTHCHECK calling /api/health",
      );

      const startSh = fs.readFileSync(startShPath, "utf8").trim();
      assert.ok(startSh.length > 0, "scripts/start.sh must be non-empty");

      const envExample = fs.readFileSync(envExamplePath, "utf8");
      for (const envVar of [
        "PUBLIC_MODE",
        "DELIVERY_MODE",
        "DATA_TMP_DIR",
        "JOB_TTL_SECONDS",
        "MAX_STORAGE_BYTES",
        "GITHUB_STAR_REPO",
      ]) {
        assert.ok(envExample.includes(envVar), `.env.example missing ${envVar}`);
      }
      assert.ok(
        !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|re_[a-zA-Z0-9]{20,}/.test(envExample),
        ".env.example must not contain real secrets",
      );

      await execFile("docker", ["compose", "-f", "docker-compose.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });
      await execFile("docker", ["compose", "-f", "docker-compose.test.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });

      const image = process.env.E2E_DOCKER_IMAGE?.trim();
      if (image) {
        await execFile(
          "docker",
          [
            "run",
            "--rm",
            image,
            "sh",
            "-lc",
            "yt-dlp --version && deno --version && ffmpeg -version && aria2c --version",
          ],
          { cwd: root, timeout: 30_000 },
        );
      }
    },
  },
  {
    id: "T3-28",
    feature: "F19+F20",
    title:
      "Agent Discovery (SKILL.md, glama.json, /llms.txt, /openapi.json, /.well-known/mcp.json) vs OSS docs & secret scanners",
    tags: ["pairwise", "discovery", "oss", "secrets"],
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const client = ctx.http.createClient();

      const requiredFiles = [
        "glama.json",
        "skills/cinepull/SKILL.md",
        "README.md",
        "README-CN.md",
        "CONTRIBUTING.md",
        "docs/README.md",
      ];
      for (const rel of requiredFiles) {
        const abs = path.join(root, rel);
        assert.equal(fs.existsSync(abs), true, `Missing required file: ${rel}`);
      }

      const glama = JSON.parse(fs.readFileSync(path.join(root, "glama.json"), "utf8"));
      assert.ok(glama && typeof glama === "object", "glama.json must be valid JSON");

      const skillMd = fs.readFileSync(path.join(root, "skills", "cinepull", "SKILL.md"), "utf8");
      const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
      const readmeCn = fs.readFileSync(path.join(root, "README-CN.md"), "utf8");
      const docsIndex = fs.readFileSync(path.join(root, "docs", "README.md"), "utf8");

      const llmsRes = await client.get("/llms.txt");
      const openapiRes = await client.get("/openapi.json");
      const mcpCardRes = await client.get("/.well-known/mcp.json");
      assert.equal(llmsRes.status, 200);
      assert.equal(openapiRes.status, 200);
      assert.equal(mcpCardRes.status, 200);

      assert.ok(skillMd.includes("/api/mcp"), "SKILL.md must document /api/mcp");
      assert.ok(skillMd.includes("cp_live_"), "SKILL.md must document cp_live_ Bearer auth");
      assert.ok(llmsRes.text.includes("/api/mcp"), "/llms.txt must document /api/mcp");
      assert.ok(
        mcpCardRes.text.includes("/api/mcp"),
        "/.well-known/mcp.json must reference /api/mcp",
      );
      assert.ok(
        readme.includes("/api/mcp") || readme.includes("MCP"),
        "README.md must mention MCP integration",
      );
      assert.ok(
        readmeCn.includes("/api/mcp") || readmeCn.includes("MCP"),
        "README-CN.md must mention MCP integration",
      );
      assert.ok(docsIndex.trim().length > 0, "docs/README.md must be non-empty");

      for (const toolName of [
        "cinepull_probe",
        "cinepull_download",
        "cinepull_transcript",
        "cinepull_job_status",
      ]) {
        assert.ok(skillMd.includes(toolName), `SKILL.md missing ${toolName}`);
        assert.ok(mcpCardRes.text.includes(toolName), `/.well-known/mcp.json missing ${toolName}`);
      }

      await execFile("bash", ["scripts/check-secrets.sh"], { cwd: root, timeout: 30_000 });
      await execFile(
        "gitleaks",
        ["detect", "--no-git", "--source", ".", "--config", ".gitleaks.toml"],
        { cwd: root, timeout: 60_000 },
      );
    },
  },
];
