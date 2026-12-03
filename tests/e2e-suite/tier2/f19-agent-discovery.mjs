import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const feature = "F19";

export const tests = [
  {
    id: "T2-F19-01",
    feature,
    title: "Discovery routes reject POST/PUT/DELETE (405/404) while GET/HEAD succeed",
    async run(ctx) {
      const client = ctx.http.createClient();
      const routes = ["/llms.txt", "/openapi.json", "/.well-known/mcp.json"];

      for (const route of routes) {
        const getRes = await client.get(route);
        assert.equal(getRes.status, 200, `GET ${route} expected 200, got ${getRes.status}`);

        const headRes = await client.head(route);
        assert.equal(headRes.status, 200, `HEAD ${route} expected 200, got ${headRes.status}`);

        for (const method of ["POST", "PUT", "DELETE"]) {
          const res = await client.request(route, { method, body: "{}" });
          assert.ok(
            res.status === 405 || res.status === 404,
            `Expected 405 or 404 for ${method} ${route}, got ${res.status}`,
          );
          assert.notEqual(res.status, 500, `${method} ${route} must not return 500`);
        }
      }
    },
  },
  {
    id: "T2-F19-02",
    feature,
    title: "OpenAPI 3.1 deep contract coverage & no bare /mcp path mismatch",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/openapi.json");
      assert.equal(res.status, 200, `Expected 200 on /openapi.json, got ${res.status}`);

      const spec = res.data;
      assert.match(
        String(spec?.openapi || ""),
        /^3\.1\./,
        `Expected OpenAPI 3.1.x, got ${spec?.openapi}`,
      );
      assert.ok(spec?.info?.title && spec?.info?.version, "Missing info.title or info.version");

      const paths = spec?.paths || {};
      assert.equal(
        Object.hasOwn(paths, "/mcp"),
        false,
        "OpenAPI must NOT declare bare /mcp path (canonical is /api/mcp)",
      );

      const requiredPaths = [
        "/api/mcp",
        "/api/account/summary",
        "/api/keys",
        "/api/missions/github-star",
        "/api/missions/x-follow",
        "/api/admin/logs",
        "/api/admin/sweep",
        "/api/jobs/{id}/events",
      ];
      for (const p of requiredPaths) {
        assert.ok(Object.hasOwn(paths, p), `Missing required path "${p}" in /openapi.json`);
        const pathItem = paths[p];
        const ops = Object.entries(pathItem).filter(([m]) =>
          ["get", "post", "put", "patch", "delete"].includes(m.toLowerCase()),
        );
        assert.ok(ops.length > 0, `Path "${p}" has no HTTP operations`);
        for (const [m, op] of ops) {
          assert.ok(
            op?.responses && Object.keys(op.responses).length > 0,
            `Operation ${m.toUpperCase()} ${p} missing responses`,
          );
        }
      }
    },
  },
  {
    id: "T2-F19-03",
    feature,
    title: "/.well-known/mcp.json canonical /api/mcp endpoint (no /mcp drift) & /llms.txt hygiene",
    async run(ctx) {
      const client = ctx.http.createClient();
      const mcpRes = await client.get("/.well-known/mcp.json");
      assert.equal(mcpRes.status, 200);
      assert.ok(mcpRes.data && typeof mcpRes.data === "object");

      const rawMcp = mcpRes.text;
      assert.ok(rawMcp.includes("/api/mcp"), "/.well-known/mcp.json must reference /api/mcp");
      assert.ok(
        !/https?:\/\/[^/\s\x22\x27]+\/mcp(?=[\x22\x27\s,}]|$)/i.test(rawMcp),
        `/.well-known/mcp.json must not contain bare .../mcp endpoint drift: ${rawMcp}`,
      );
      for (const tool of [
        "cinepull_probe",
        "cinepull_download",
        "cinepull_transcript",
        "cinepull_job_status",
      ]) {
        assert.ok(rawMcp.includes(tool), `Missing tool ${tool} in /.well-known/mcp.json`);
      }

      const llmsRes = await client.get("/llms.txt");
      assert.equal(llmsRes.status, 200);
      assert.ok(llmsRes.text.includes("/api/mcp"), "/llms.txt must reference /api/mcp");
      assert.ok(
        !/https?:\/\/[^/\s\x22\x27]+\/mcp(?=[\x22\x27\s]|$)/i.test(llmsRes.text),
        "/llms.txt must not contain bare https://.../mcp URL drift",
      );
      assert.ok(
        !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|re_[a-zA-Z0-9]{20,}/.test(llmsRes.text),
        "/llms.txt must not leak secrets",
      );
    },
  },
  {
    id: "T2-F19-04",
    feature,
    title: "glama.json strict schema & non-secret compliance",
    async run(ctx) {
      const glamaPath = path.join(ctx.env.projectRoot, "glama.json");
      assert.equal(fs.existsSync(glamaPath), true, `Missing ${glamaPath}`);
      const parsed = JSON.parse(fs.readFileSync(glamaPath, "utf8"));
      assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));

      if (parsed.$schema !== undefined) {
        assert.match(String(parsed.$schema), /^https?:\/\//, "glama.json $schema must be URL");
      }
      if (parsed.maintainers !== undefined) {
        assert.ok(
          Array.isArray(parsed.maintainers) && parsed.maintainers.length > 0,
          "glama.json maintainers array must be non-empty",
        );
      }

      const forbiddenKeys = new Set(["key", "secret", "token", "password", "apikey", "api_key"]);
      const checkKeys = (obj) => {
        for (const [k, v] of Object.entries(obj)) {
          assert.equal(
            forbiddenKeys.has(k.toLowerCase()),
            false,
            `glama.json must not contain secret field "${k}"`,
          );
          if (v && typeof v === "object" && !Array.isArray(v)) {
            checkKeys(v);
          }
        }
      };
      checkKeys(parsed);
    },
  },
  {
    id: "T2-F19-05",
    feature,
    title: "skills/cinepull/SKILL.md frontmatter, canonical /api/mcp docs & zero secrets/TODOs",
    async run(ctx) {
      const skillPath = path.join(ctx.env.projectRoot, "skills", "cinepull", "SKILL.md");
      assert.equal(fs.existsSync(skillPath), true, `Missing ${skillPath}`);
      const content = fs.readFileSync(skillPath, "utf8");

      assert.ok(content.startsWith("---\n"), "SKILL.md must start with --- YAML frontmatter");
      const endFence = content.indexOf("\n---", 4);
      assert.ok(endFence > 4, "SKILL.md frontmatter must close with ---");
      const fm = content.slice(4, endFence);

      const nameMatch = /^name:\s*(.+)$/m.exec(fm);
      assert.ok(nameMatch, "Missing name in SKILL.md frontmatter");
      const nameVal = nameMatch[1].trim().replace(/^[\x22\x27]|[\x22\x27]$/g, "");
      assert.match(nameVal, /^[a-z0-9-]+$/, `Invalid SKILL.md name: "${nameVal}"`);

      const descMatch = /^description:\s*(.+)$/m.exec(fm);
      assert.ok(descMatch, "Missing description in SKILL.md frontmatter");
      assert.ok(descMatch[1].trim().length >= 20, "SKILL.md description too short (< 20 chars)");

      for (const expected of [
        "/api/mcp",
        "cp_live_",
        "cinepull_probe",
        "cinepull_download",
        "cinepull_transcript",
        "cinepull_job_status",
      ]) {
        assert.ok(content.includes(expected), `SKILL.md missing "${expected}"`);
      }

      assert.ok(
        !/cinepull\.firetable\.tech\/mcp\b/.test(content),
        "SKILL.md must not reference bare cinepull.firetable.tech/mcp",
      );
      assert.ok(!/\b(TODO|FIXME)\b/.test(content), "SKILL.md must not contain TODO or FIXME");
      assert.ok(
        !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|re_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|BEGIN PRIVATE KEY/.test(
          content,
        ),
        "SKILL.md must not contain real secrets",
      );
    },
  },
];
