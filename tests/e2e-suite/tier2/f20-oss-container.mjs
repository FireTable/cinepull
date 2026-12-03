import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const feature = "F20";

export const tests = [
  {
    id: "T2-F20-01",
    feature,
    title: ".env gitignored & untracked + .env.example contains zero real secret values",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const lsFiles = await execFile("git", ["ls-files"], { cwd: root, timeout: 15_000 });
      const tracked = new Set(lsFiles.stdout.split(/\r?\n/).filter(Boolean));

      for (const secretFile of [".env", ".env.local", ".env.production"]) {
        assert.equal(tracked.has(secretFile), false, `${secretFile} must NEVER be tracked in git`);
      }

      await execFile("git", ["check-ignore", ".env"], { cwd: root, timeout: 10_000 });

      const envExamplePath = path.join(root, ".env.example");
      assert.equal(fs.existsSync(envExamplePath), true, "Missing .env.example");
      const lines = fs.readFileSync(envExamplePath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed
          .slice(eqIdx + 1)
          .trim()
          .replace(/^[\x22\x27]|[\x22\x27]$/g, "");

        if (/(?:_SECRET|_KEY|_TOKEN)$/.test(key) && val.length > 0) {
          assert.ok(
            !/^(sk-|ghp_|gho_|re_|AKIA|whsec_|xoxb-)/.test(val),
            `.env.example key ${key} contains real-looking token prefix`,
          );
          assert.ok(
            /^(your[_-]|change[_-]?me|example|placeholder|test|dummy|<.*>)/i.test(val) ||
              val.length < 16,
            `.env.example secret ${key} should be empty or obvious placeholder, got "${val}"`,
          );
        }
      }
    },
  },
  {
    id: "T2-F20-02",
    feature,
    title:
      "Secret scanner (scripts/check-secrets.sh bash 3.2 syntax + .gitleaks.toml + zero findings)",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const gitleaksPath = path.join(root, ".gitleaks.toml");
      const checkSecretsPath = path.join(root, "scripts", "check-secrets.sh");
      assert.equal(fs.existsSync(gitleaksPath), true, "Missing .gitleaks.toml");
      assert.equal(fs.existsSync(checkSecretsPath), true, "Missing scripts/check-secrets.sh");

      const glConfig = fs.readFileSync(gitleaksPath, "utf8").trim();
      assert.ok(glConfig.length > 0, ".gitleaks.toml must be non-empty");
      assert.ok(
        glConfig.includes("[allowlist]") ||
          glConfig.includes("[[rules]]") ||
          glConfig.includes("extend"),
        ".gitleaks.toml must define rules/allowlist/extend",
      );

      await execFile("bash", ["-n", "scripts/check-secrets.sh"], { cwd: root, timeout: 10_000 });
      await execFile("bash", ["scripts/check-secrets.sh"], { cwd: root, timeout: 30_000 });
      await execFile(
        "gitleaks",
        ["detect", "--no-git", "--source", ".", "--config", ".gitleaks.toml"],
        { cwd: root, timeout: 60_000 },
      );
    },
  },
  {
    id: "T2-F20-03",
    feature,
    title: "Dockerfile non-root USER, HEALTHCHECK, binary pinning, & scripts/start.sh hardening",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const dockerfilePath = path.join(root, "Dockerfile");
      const startShPath = path.join(root, "scripts", "start.sh");
      assert.equal(fs.existsSync(dockerfilePath), true, "Missing Dockerfile");
      assert.equal(fs.existsSync(startShPath), true, "Missing scripts/start.sh");

      const df = fs.readFileSync(dockerfilePath, "utf8");
      assert.ok(!/COPY\s+\.env\b/i.test(df), "Dockerfile must NOT COPY .env");
      assert.ok(
        !/^\s*(?:ARG|ENV)\s+[A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY)\s*=\s*\S+/m.test(df),
        "Dockerfile must not embed hardcoded secret ARG/ENV values",
      );

      const userIdx = df.search(/^\s*USER\s+(?!root\b)\S+/m);
      const cmdIdx = df.search(/^\s*(?:CMD|ENTRYPOINT)\b/m);
      assert.ok(userIdx >= 0, "Dockerfile must switch to a non-root USER");
      assert.ok(
        cmdIdx === -1 || userIdx < cmdIdx,
        "Dockerfile non-root USER must appear before CMD/ENTRYPOINT",
      );

      assert.ok(df.includes("HEALTHCHECK") && df.includes("/api/health"));
      for (const tool of ["yt-dlp", "deno", "ffmpeg", "aria2"]) {
        assert.ok(df.includes(tool), `Dockerfile missing ${tool}`);
      }

      const startSh = fs.readFileSync(startShPath, "utf8");
      await execFile("sh", ["-n", "scripts/start.sh"], { cwd: root, timeout: 10_000 });
      assert.match(startSh, /set\s+-[a-z]*e/, "scripts/start.sh must enable set -e / set -eu");
      assert.ok(
        /migrat/i.test(startSh),
        "scripts/start.sh should run DB migrations before starting server",
      );
    },
  },
  {
    id: "T2-F20-04",
    feature,
    title: ".dockerignore secret/artifact exclusion & docker-compose.yml hygiene",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const dockerignorePath = path.join(root, ".dockerignore");
      const composePath = path.join(root, "docker-compose.yml");
      assert.equal(fs.existsSync(dockerignorePath), true, "Missing .dockerignore");
      assert.equal(fs.existsSync(composePath), true, "Missing docker-compose.yml");

      const di = fs.readFileSync(dockerignorePath, "utf8");
      for (const pattern of [".env", "node_modules", ".git", ".next", "data", ".data-tmp"]) {
        assert.ok(di.includes(pattern), `.dockerignore missing "${pattern}"`);
      }

      await execFile("docker", ["compose", "-f", "docker-compose.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });

      const compose = fs.readFileSync(composePath, "utf8");
      assert.ok(compose.includes("/data/tmp"), "docker-compose.yml must mount /data/tmp");
      assert.ok(compose.includes("healthcheck"), "docker-compose.yml must define healthcheck");
      assert.ok(
        !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|re_[a-zA-Z0-9]{20,}/.test(compose),
        "docker-compose.yml must not contain hardcoded secret tokens",
      );
    },
  },
  {
    id: "T2-F20-05",
    feature,
    title: "oxlint & oxfmt --check pass cleanly across repository",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      await execFile("pnpm", ["oxlint"], { cwd: root, timeout: 60_000 });
      await execFile("pnpm", ["oxfmt", "--check"], { cwd: root, timeout: 60_000 });
    },
  },
  {
    id: "T2-F20-06",
    feature,
    title:
      "docs/README.md index links & README.md / README-CN.md / AGENTS.md / CLAUDE.md consistency",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const docsIndex = path.join(root, "docs", "README.md");
      assert.equal(fs.existsSync(docsIndex), true, "Missing docs/README.md");
      const docsContent = fs.readFileSync(docsIndex, "utf8");

      const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
      for (const m of docsContent.matchAll(linkRe)) {
        const target = m[1].trim();
        if (/^(https?:|mailto:)/i.test(target)) continue;
        const resolved = path.resolve(path.dirname(docsIndex), target);
        assert.equal(
          fs.existsSync(resolved),
          true,
          `Broken link in docs/README.md: "${target}" -> ${resolved}`,
        );
      }

      for (const name of ["README.md", "README-CN.md"]) {
        const text = fs.readFileSync(path.join(root, name), "utf8");
        assert.ok(text.includes("LICENSE"), `${name} must reference LICENSE`);
        assert.ok(text.includes("CONTRIBUTING.md"), `${name} must reference CONTRIBUTING.md`);
        assert.ok(text.includes("/api/mcp"), `${name} must reference /api/mcp`);
        assert.ok(
          !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|re_[a-zA-Z0-9]{20,}/.test(text),
          `${name} must not leak secret tokens`,
        );
      }

      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        const text = fs.readFileSync(path.join(root, name), "utf8");
        assert.ok(text.trim().length > 0, `${name} must be non-empty`);
        assert.ok(
          /secret|\.env/i.test(text),
          `${name} must document zero-secrets / .env conventions`,
        );
        assert.ok(
          /test|vitest|playwright|oxlint/i.test(text),
          `${name} must document testing/linting conventions`,
        );
      }
    },
  },
];
