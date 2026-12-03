import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const feature = "F20";

export const tests = [
  {
    id: "T1-F20-01",
    feature,
    title: "Required OSS repository files & directories exist",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const requiredFiles = [
        "LICENSE",
        "README.md",
        "README-CN.md",
        "CONTRIBUTING.md",
        "AGENTS.md",
        "CLAUDE.md",
        ".env.example",
        "docs/README.md",
      ];
      for (const rel of requiredFiles) {
        const abs = path.join(root, rel);
        assert.equal(fs.existsSync(abs), true, `Missing required OSS file: ${rel}`);
        const content = fs.readFileSync(abs, "utf8").trim();
        assert.ok(content.length > 0, `OSS file must be non-empty: ${rel}`);
      }

      const license = fs.readFileSync(path.join(root, "LICENSE"), "utf8");
      assert.ok(license.includes("MIT"), "LICENSE must be MIT");

      const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
      assert.ok(
        readme.includes("<img") || readme.includes("!["),
        "README.md should include logo/badge imagery",
      );

      const contrib = fs.readFileSync(path.join(root, "CONTRIBUTING.md"), "utf8");
      assert.ok(
        /conventional commit/i.test(contrib),
        "CONTRIBUTING.md must document Conventional Commits",
      );

      const screenshotsDir = path.join(root, "screenshots");
      assert.equal(fs.existsSync(screenshotsDir), true, "Missing screenshots/ directory");
      const imgs = fs
        .readdirSync(screenshotsDir)
        .filter((f) => /\.(png|jpg|jpeg|webp|svg)$/i.test(f));
      assert.ok(imgs.length > 0, "screenshots/ must contain at least one image");
    },
  },
  {
    id: "T1-F20-02",
    feature,
    title: "GitHub Actions workflows & issue templates exist and are structured",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const workflows = [
        ".github/workflows/ci.yml",
        ".github/workflows/secret-scan.yml",
        ".github/workflows/publish-ghcr.yml",
        ".github/workflows/release.yml",
      ];
      for (const rel of workflows) {
        const abs = path.join(root, rel);
        assert.equal(fs.existsSync(abs), true, `Missing workflow: ${rel}`);
        const text = fs.readFileSync(abs, "utf8");
        assert.ok(
          text.includes("on:") && text.includes("jobs:"),
          `Workflow ${rel} missing on:/jobs: keys`,
        );
      }

      const issueDir = path.join(root, ".github", "ISSUE_TEMPLATE");
      assert.equal(fs.existsSync(issueDir), true, "Missing .github/ISSUE_TEMPLATE/");
      const templates = fs.readdirSync(issueDir).filter((f) => /\.ya?ml$/i.test(f));
      assert.ok(templates.length > 0, ".github/ISSUE_TEMPLATE/ must contain .yml/.yaml templates");
    },
  },
  {
    id: "T1-F20-03",
    feature,
    title: "Secret scanning (scripts/check-secrets.sh & gitleaks) passes with 0 findings",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      assert.equal(
        fs.existsSync(path.join(root, ".gitleaks.toml")),
        true,
        "Missing .gitleaks.toml",
      );
      assert.equal(
        fs.existsSync(path.join(root, "scripts", "check-secrets.sh")),
        true,
        "Missing scripts/check-secrets.sh",
      );

      const checkRes = await execFile("bash", ["scripts/check-secrets.sh"], {
        cwd: root,
        timeout: 30_000,
      });
      assert.ok(typeof checkRes.stdout === "string");

      const glRes = await execFile(
        "gitleaks",
        ["detect", "--no-git", "--source", ".", "--config", ".gitleaks.toml"],
        { cwd: root, timeout: 60_000 },
      );
      assert.ok(typeof glRes.stdout === "string");
    },
  },
  {
    id: "T1-F20-04",
    feature,
    title: "Dockerfile & scripts/start.sh enforce Node 24 + all media binaries + /api/health",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      const dockerfilePath = path.join(root, "Dockerfile");
      const startShPath = path.join(root, "scripts", "start.sh");
      assert.equal(fs.existsSync(dockerfilePath), true, "Missing Dockerfile");
      assert.equal(fs.existsSync(startShPath), true, "Missing scripts/start.sh");

      const df = fs.readFileSync(dockerfilePath, "utf8");
      assert.ok(df.includes("node:24"), "Dockerfile must use node:24 base image");
      for (const tool of ["yt-dlp", "deno", "ffmpeg", "aria2"]) {
        assert.ok(df.includes(tool), `Dockerfile must install ${tool}`);
      }
      assert.ok(df.includes("/data/tmp"), "Dockerfile must configure /data/tmp");
      assert.ok(/EXPOSE\s+3000/.test(df), "Dockerfile must EXPOSE 3000");
      assert.ok(
        df.includes("HEALTHCHECK") && df.includes("/api/health"),
        "Dockerfile must define HEALTHCHECK calling /api/health",
      );
    },
  },
  {
    id: "T1-F20-05",
    feature,
    title: "Static quality gate (pnpm lint & pnpm typecheck) passes cleanly",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      await execFile("pnpm", ["lint"], { cwd: root, timeout: 60_000 });
      await execFile("pnpm", ["typecheck"], { cwd: root, timeout: 60_000 });
    },
  },
  {
    id: "T1-F20-06",
    feature,
    title: "Compose schema & container/health binary availability verification",
    async run(ctx) {
      const root = ctx.env.projectRoot;
      assert.equal(
        fs.existsSync(path.join(root, "docker-compose.yml")),
        true,
        "Missing docker-compose.yml",
      );
      assert.equal(
        fs.existsSync(path.join(root, "docker-compose.test.yml")),
        true,
        "Missing docker-compose.test.yml",
      );

      await execFile("docker", ["compose", "-f", "docker-compose.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });
      await execFile("docker", ["compose", "-f", "docker-compose.test.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });

      const client = ctx.http.createClient();
      const health = await client.get("/api/health");
      assert.equal(health.status, 200, `Expected 200 from /api/health, got ${health.status}`);
      assert.equal(health.data?.db, "ok");
      for (const binKey of ["ytDlp", "deno", "ffmpeg", "aria2c"]) {
        assert.equal(
          health.data?.binaries?.[binKey]?.available,
          true,
          `Binary ${binKey} unavailable in /api/health`,
        );
      }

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
];
