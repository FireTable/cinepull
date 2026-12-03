import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const feature = "F19";

export const tests = [
  {
    id: "T1-F19-01",
    feature,
    title: "GET /llms.txt serves valid AI-readable endpoint index",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/llms.txt");
      assert.equal(res.status, 200, `Expected 200 on /llms.txt, got ${res.status}`);
      const ct = String(res.headers["content-type"] || "").toLowerCase();
      assert.ok(
        ct.includes("text/plain") || ct.includes("text/markdown"),
        `Expected text/plain or text/markdown for /llms.txt, got ${ct}`,
      );
      for (const expected of [
        "Cinepull",
        "cinepull_probe",
        "cinepull_transcript",
        "cinepull_download",
        "/api/mcp",
        "/openapi.json",
        "/.well-known/mcp.json",
        "SKILL.md",
      ]) {
        assert.ok(res.text.includes(expected), `Expected /llms.txt to mention "${expected}"`);
      }
    },
  },
  {
    id: "T1-F19-02",
    feature,
    title: "GET /openapi.json serves valid OpenAPI 3.1 schema",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/openapi.json");
      assert.equal(res.status, 200, `Expected 200 on /openapi.json, got ${res.status}`);
      assert.ok(String(res.headers["content-type"] || "").includes("application/json"));
      assert.ok(
        String(res.data?.openapi || "").startsWith("3.1"),
        `Expected OpenAPI 3.1.x, got ${res.data?.openapi}`,
      );
      const paths = res.data?.paths || {};
      for (const p of [
        "/api/health",
        "/api/probe",
        "/api/transcript",
        "/api/jobs",
        "/api/jobs/{id}",
        "/api/jobs/{id}/download",
      ]) {
        assert.ok(Object.hasOwn(paths, p), `Missing path "${p}" in /openapi.json`);
      }
    },
  },
  {
    id: "T1-F19-03",
    feature,
    title: "GET /.well-known/mcp.json serves valid MCP discovery card pointing to /api/mcp",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/.well-known/mcp.json");
      assert.equal(res.status, 200, `Expected 200 on /.well-known/mcp.json, got ${res.status}`);
      assert.ok(res.data && typeof res.data === "object", "Expected valid JSON object");
      assert.ok(
        res.text.includes("/api/mcp"),
        "Discovery card must reference canonical /api/mcp endpoint",
      );
      assert.ok(
        res.text.toLowerCase().includes("streamable-http") ||
          res.text.toLowerCase().includes("streamablehttp"),
        "Discovery card must declare streamable-http transport",
      );
      for (const toolName of [
        "cinepull_probe",
        "cinepull_download",
        "cinepull_transcript",
        "cinepull_job_status",
      ]) {
        assert.ok(res.text.includes(toolName), `Discovery card missing tool "${toolName}"`);
      }
    },
  },
  {
    id: "T1-F19-04",
    feature,
    title: "glama.json in repo root is valid JSON matching OSS/MCP schema",
    async run(ctx) {
      const glamaPath = path.join(ctx.env.projectRoot, "glama.json");
      assert.equal(fs.existsSync(glamaPath), true, `Missing ${glamaPath}`);
      const parsed = JSON.parse(fs.readFileSync(glamaPath, "utf8"));
      assert.ok(parsed && typeof parsed === "object", "glama.json must parse to an object");
      const raw = JSON.stringify(parsed);
      assert.ok(
        parsed.license === "MIT" ||
          raw.includes("Cinepull") ||
          raw.includes("/api/mcp") ||
          Array.isArray(parsed.maintainers),
        `glama.json missing expected Cinepull/MIT/MCP metadata: ${raw}`,
      );
    },
  },
  {
    id: "T1-F19-05",
    feature,
    title: "skills/cinepull/SKILL.md exists with valid frontmatter & zero secrets",
    async run(ctx) {
      const skillPath = path.join(ctx.env.projectRoot, "skills", "cinepull", "SKILL.md");
      assert.equal(fs.existsSync(skillPath), true, `Missing ${skillPath}`);
      const content = fs.readFileSync(skillPath, "utf8");
      assert.ok(content.startsWith("---\n"), "SKILL.md must start with YAML frontmatter");
      const secondFence = content.indexOf("\n---", 4);
      assert.ok(secondFence > 4, "SKILL.md frontmatter must be closed with ---");
      const fm = content.slice(4, secondFence);
      assert.match(fm, /^name:\s*.+/m, "SKILL.md frontmatter missing name:");
      assert.match(fm, /^description:\s*.+/m, "SKILL.md frontmatter missing description:");
      assert.ok(content.includes("/api/mcp"), "SKILL.md must document /api/mcp");
      assert.ok(content.includes("cp_live_"), "SKILL.md must document cp_live_ API key auth");
      assert.ok(
        !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}/.test(content),
        "SKILL.md must not contain real secret tokens",
      );
    },
  },
];
