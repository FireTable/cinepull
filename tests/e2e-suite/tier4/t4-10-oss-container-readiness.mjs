import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const tests = [
  {
    id: "T4-10",
    feature: "T4",
    tags: ["F1", "F20"],
    title:
      "Containerized OSS production readiness: docs, secrets, compose, Dockerfile, health & discovery",
    async run(ctx) {
      const root = ctx.env.projectRoot;

      // 1. Required OSS files & directories
      const requiredFiles = [
        "LICENSE",
        "README.md",
        "README-CN.md",
        "CONTRIBUTING.md",
        "AGENTS.md",
        "CLAUDE.md",
        ".env.example",
        ".gitleaks.toml",
        "docs/README.md",
        "skills/cinepull/SKILL.md",
        "glama.json",
        "Dockerfile",
        "docker-compose.yml",
        "docker-compose.test.yml",
        "scripts/start.sh",
        "scripts/check-secrets.sh",
        ".github/workflows/ci.yml",
        ".github/workflows/secret-scan.yml",
        ".github/workflows/publish-ghcr.yml",
        ".github/workflows/release.yml",
      ];
      for (const rel of requiredFiles) {
        const abs = path.join(root, rel);
        assert.equal(fs.existsSync(abs), true, `Missing required file: ${rel}`);
        assert.ok(fs.readFileSync(abs, "utf8").trim().length > 0, `Empty required file: ${rel}`);
      }

      assert.ok(fs.readFileSync(path.join(root, "LICENSE"), "utf8").includes("MIT"));
      assert.match(
        fs.readFileSync(path.join(root, "CONTRIBUTING.md"), "utf8"),
        /conventional commit/i,
      );

      const glama = JSON.parse(fs.readFileSync(path.join(root, "glama.json"), "utf8"));
      assert.ok(glama && typeof glama === "object", "glama.json must parse to object");

      const skillText = fs.readFileSync(path.join(root, "skills/cinepull/SKILL.md"), "utf8");
      assert.ok(skillText.startsWith("---\n"), "SKILL.md missing YAML frontmatter");
      assert.ok(skillText.includes("/api/mcp"), "SKILL.md missing /api/mcp");
      assert.ok(skillText.includes("cp_live_"), "SKILL.md missing cp_live_ auth docs");

      const screenshotsDir = path.join(root, "screenshots");
      assert.equal(fs.existsSync(screenshotsDir), true, "Missing screenshots/ dir");
      const imgs = fs
        .readdirSync(screenshotsDir)
        .filter((f) => /\.(png|jpg|jpeg|webp|svg)$/i.test(f));
      assert.ok(imgs.length > 0, "screenshots/ must contain at least one image");

      const issueDir = path.join(root, ".github", "ISSUE_TEMPLATE");
      assert.equal(fs.existsSync(issueDir), true, "Missing .github/ISSUE_TEMPLATE/");
      const templates = fs.readdirSync(issueDir).filter((f) => /\.ya?ml$/i.test(f));
      assert.ok(templates.length > 0, ".github/ISSUE_TEMPLATE/ must contain templates");

      // 2. Secret scan checks
      await execFile("bash", ["scripts/check-secrets.sh"], { cwd: root, timeout: 30_000 });
      await execFile(
        "gitleaks",
        ["detect", "--no-git", "--source", ".", "--config", ".gitleaks.toml"],
        { cwd: root, timeout: 60_000 },
      );

      // 3. Compose schema validation & Dockerfile assertions
      await execFile("docker", ["compose", "-f", "docker-compose.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });
      await execFile("docker", ["compose", "-f", "docker-compose.test.yml", "config", "-q"], {
        cwd: root,
        timeout: 20_000,
      });

      const df = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
      assert.ok(df.includes("node:24"), "Dockerfile must use node:24");
      for (const tool of ["yt-dlp", "deno", "ffmpeg", "aria2"]) {
        assert.ok(df.includes(tool), `Dockerfile missing ${tool}`);
      }
      assert.ok(df.includes("/data/tmp"), "Dockerfile missing /data/tmp");
      assert.ok(/EXPOSE\s+3000/.test(df), "Dockerfile must EXPOSE 3000");
      assert.ok(
        df.includes("HEALTHCHECK") && df.includes("/api/health"),
        "Dockerfile must define HEALTHCHECK calling /api/health",
      );

      // 4. Live /api/health & agent discovery endpoints
      const client = ctx.http.createClient();
      const health = await client.get("/api/health");
      assert.equal(health.status, 200, `GET /api/health failed: ${health.status}`);
      assert.equal(health.data?.ok, true);
      assert.equal(health.data?.db, "ok");
      for (const binKey of ["ytDlp", "deno", "ffmpeg", "aria2c"]) {
        assert.equal(
          health.data?.binaries?.[binKey]?.available,
          true,
          `Binary ${binKey} unavailable in /api/health`,
        );
      }
      for (const secretMarker of ["BETTER_AUTH_SECRET", "DOWNLOAD_HMAC_SECRET", "test_secret_"]) {
        assert.ok(
          !health.text.includes(secretMarker),
          `Secret leaked in /api/health: ${secretMarker}`,
        );
      }

      const llms = await client.get("/llms.txt");
      assert.equal(llms.status, 200);
      assert.ok(llms.text.includes("/api/mcp"));

      const openapi = await client.get("/openapi.json");
      assert.equal(openapi.status, 200);
      assert.ok(String(openapi.data?.openapi || "").startsWith("3.1"));

      const mcpCard = await client.get("/.well-known/mcp.json");
      assert.equal(mcpCard.status, 200);
      assert.ok(mcpCard.text.includes("/api/mcp"));

      // 5. Optional Docker image binary verification
      const dockerImage = process.env.E2E_DOCKER_IMAGE?.trim();
      if (dockerImage) {
        await execFile(
          "docker",
          [
            "run",
            "--rm",
            dockerImage,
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
