import { execFile as execFileCb } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { startFixtureServer } from "./fixtures/fixture-server.mjs";
import { ensureMediaFixtures, probeMediaFile } from "./fixtures/media-generator.mjs";
import { INVALID_SHARE_TEXT_FIXTURES, SHARE_TEXT_FIXTURES } from "./fixtures/share-texts.mjs";
import { launchBrowser, loadPlaywright, openPage } from "./helpers/browser-helper.mjs";
import { createDbHelper } from "./helpers/db-helper.mjs";
import { buildAppServerEnv, getTestEnv } from "./helpers/env.mjs";
import { createHttpClient } from "./helpers/http-client.mjs";

const execFile = promisify(execFileCb);

const E2E_ROOT = import.meta.dirname;
const TIER_DIRS = [
  { tier: "1", dir: "tier1" },
  { tier: "2", dir: "tier2" },
  { tier: "3", dir: "tier3" },
  { tier: "4", dir: "tier4" },
];

function assert(cond, message) {
  if (!cond) {
    throw new Error(message || "Assertion failed");
  }
}

function parseFixturePort(raw, sourceLabel) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return 0;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(
      `Invalid ${sourceLabel} "${str}". Expected an integer port between 0 and 65535.`,
    );
  }
  const port = Number.parseInt(str, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(
      `Invalid ${sourceLabel} "${str}". Expected an integer port between 0 and 65535.`,
    );
  }
  return port;
}

function normalizeExternalFixtureUrl(raw, sourceLabel) {
  if (!raw || typeof raw !== "string" || raw.trim() === "") {
    return undefined;
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch (err) {
    throw new Error(
      `Invalid ${sourceLabel} "${raw}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${sourceLabel} "${raw}": expected http: or https: URL.`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function requireArgValue(argv, i, flag) {
  if (i + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  const val = argv[i + 1];
  if (val === "" || val.startsWith("--") || val === "-h") {
    throw new Error(`Missing value for ${flag} (got "${val}")`);
  }
  return val;
}

function requireInlineArgValue(token, flag) {
  const val = token.slice(flag.length + 1);
  if (val.trim() === "") {
    throw new Error(`Missing value for ${flag}=`);
  }
  return val;
}

function parseCliArgs(argv) {
  const args = {
    selfTest: false,
    list: false,
    tier: "all",
    baseUrl: undefined,
    filter: undefined,
    jsonFile: undefined,
    fixturePort: parseFixturePort(process.env.E2E_FIXTURE_PORT, "E2E_FIXTURE_PORT"),
    fixturePortExplicit: false,
    externalFixtureUrl: normalizeExternalFixtureUrl(
      process.env.E2E_EXTERNAL_FIXTURE_URL,
      "E2E_EXTERNAL_FIXTURE_URL",
    ),
    externalFixtureUrlExplicit: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--self-test") {
      args.selfTest = true;
    } else if (token === "--list") {
      args.list = true;
    } else if (token === "--tier") {
      args.tier = requireArgValue(argv, i, "--tier").toLowerCase();
      i += 1;
    } else if (token.startsWith("--tier=")) {
      args.tier = requireInlineArgValue(token, "--tier").toLowerCase();
    } else if (token === "--base-url") {
      args.baseUrl = requireArgValue(argv, i, "--base-url");
      i += 1;
    } else if (token.startsWith("--base-url=")) {
      args.baseUrl = requireInlineArgValue(token, "--base-url");
    } else if (token === "--fixture-port") {
      args.fixturePort = parseFixturePort(
        requireArgValue(argv, i, "--fixture-port"),
        "--fixture-port",
      );
      args.fixturePortExplicit = true;
      i += 1;
    } else if (token.startsWith("--fixture-port=")) {
      args.fixturePort = parseFixturePort(
        requireInlineArgValue(token, "--fixture-port"),
        "--fixture-port",
      );
      args.fixturePortExplicit = true;
    } else if (token === "--external-fixture-url") {
      args.externalFixtureUrl = normalizeExternalFixtureUrl(
        requireArgValue(argv, i, "--external-fixture-url"),
        "--external-fixture-url",
      );
      args.externalFixtureUrlExplicit = true;
      i += 1;
    } else if (token.startsWith("--external-fixture-url=")) {
      args.externalFixtureUrl = normalizeExternalFixtureUrl(
        requireInlineArgValue(token, "--external-fixture-url"),
        "--external-fixture-url",
      );
      args.externalFixtureUrlExplicit = true;
    } else if (token === "--filter") {
      args.filter = requireArgValue(argv, i, "--filter");
      i += 1;
    } else if (token.startsWith("--filter=")) {
      args.filter = requireInlineArgValue(token, "--filter");
    } else if (token === "--json") {
      args.jsonFile = requireArgValue(argv, i, "--json");
      i += 1;
    } else if (token.startsWith("--json=")) {
      args.jsonFile = requireInlineArgValue(token, "--json");
    } else if (token === "--help" || token === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }

  if (!["1", "2", "3", "4", "all"].includes(args.tier)) {
    throw new Error(`Invalid --tier value "${args.tier}". Expected 1, 2, 3, 4, or all.`);
  }
  if (args.fixturePortExplicit && args.externalFixtureUrlExplicit) {
    throw new Error("Cannot combine --fixture-port with --external-fixture-url.");
  }

  return args;
}

function printUsage() {
  console.log(`Cinepull Opaque-Box E2E Suite Runner

Usage:
  node tests/e2e-suite/runner.mjs --self-test
  node tests/e2e-suite/runner.mjs --tier <1|2|3|4|all> [--base-url <url>] [--fixture-port <n>] [--external-fixture-url <url>] [--filter <str>] [--json <file>]
  node tests/e2e-suite/runner.mjs [--tier <1|2|3|4|all>] --list [--filter <str>]

Options:
  --fixture-port <n>            Bind the in-process fixture server to port <n> (env: E2E_FIXTURE_PORT, default: 0).
                                Use with --base-url so external app env (SSRF_TEST_ALLOW_ORIGINS, TURNSTILE_VERIFY_URL,
                                GITHUB_API_BASE_URL, EMAIL_TEST_SINK_URL) aligns with http://127.0.0.1:<n>.
  --external-fixture-url <url>  Attach to an already-running fixture server URL instead of starting one in-process
                                (env: E2E_EXTERNAL_FIXTURE_URL). Note: stub-mutating tests require in-process fixture.
`);
}

function collectMjsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      results.push(full);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

async function discoverTests(selectedTier = "all", filter) {
  const discovered = [];
  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const byFeature = {};

  for (const { tier, dir } of TIER_DIRS) {
    if (selectedTier !== "all" && selectedTier !== tier) continue;
    const tierPath = path.join(E2E_ROOT, dir);
    if (!fs.existsSync(tierPath)) continue;

    const files = fs
      .readdirSync(tierPath, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".mjs"))
      .map((e) => e.name)
      .sort();

    for (const fileName of files) {
      const absPath = path.join(tierPath, fileName);
      const mod = await import(pathToFileURL(absPath).href);
      const list = Array.isArray(mod.tests) ? mod.tests : [];
      for (const item of list) {
        if (!item || typeof item.id !== "string" || typeof item.run !== "function") {
          throw new Error(`Invalid test export in ${path.relative(E2E_ROOT, absPath)}`);
        }
        const feature = item.feature || "unknown";
        const entry = {
          tier,
          file: path.relative(E2E_ROOT, absPath),
          id: item.id,
          feature,
          title: item.title || item.id,
          tags: Array.isArray(item.tags) ? item.tags : [],
          run: item.run,
        };

        if (filter) {
          const needle = filter.toLowerCase();
          const haystack =
            `${entry.id} ${entry.feature} ${entry.title} ${entry.file} ${entry.tags.join(" ")}`.toLowerCase();
          if (!haystack.includes(needle)) continue;
        }

        discovered.push(entry);
        byTier[tier] = (byTier[tier] || 0) + 1;
        byFeature[feature] = (byFeature[feature] || 0) + 1;
      }
    }
  }

  return { tests: discovered, byTier, byFeature };
}

function checkImportIsolation() {
  const targetFiles = [
    ...collectMjsFiles(path.join(E2E_ROOT, "fixtures")),
    ...collectMjsFiles(path.join(E2E_ROOT, "helpers")),
    path.join(E2E_ROOT, "runner.mjs"),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier1")),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier2")),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier3")),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier4")),
  ];

  const violations = [];
  const staticImportRe = /^\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  const dynamicImportRe = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const internalRefRe = /(?:^|\/)(app|components|lib|db)(?:\/|$)|^@\//;

  for (const file of targetFiles) {
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(E2E_ROOT, file);

    for (const match of src.matchAll(staticImportRe)) {
      const spec = match[1];
      if (internalRefRe.test(spec)) {
        violations.push(`${rel}: forbidden internal import "${spec}"`);
      }
      if (!spec.startsWith(".") && !spec.startsWith("node:")) {
        violations.push(`${rel}: forbidden top-level third-party import "${spec}"`);
      }
    }

    for (const match of src.matchAll(dynamicImportRe)) {
      const spec = match[1];
      if (internalRefRe.test(spec)) {
        violations.push(`${rel}: forbidden dynamic internal import "${spec}"`);
      }
    }
  }

  return violations;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "delete",
  "void",
  "typeof",
  "await",
  "yield",
  "in",
  "instanceof",
  "of",
  "new",
  "else",
  "do",
  "export",
]);

export function stripStringsAndCommentsKeepCode(src) {
  const out = [];
  const templateBraceStack = [];
  let i = 0;
  let expectRegex = true;
  let lastWasDot = false;

  const consumeTemplateChunk = () => {
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") {
        out.push(" ");
        i += 1;
        if (i < src.length) {
          out.push(src[i] === "\n" ? "\n" : " ");
          i += 1;
        }
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        out.push("${");
        i += 2;
        templateBraceStack.push(1);
        expectRegex = true;
        lastWasDot = false;
        return;
      }
      out.push(c === "\n" ? "\n" : " ");
      i += 1;
      if (c === "`") {
        expectRegex = false;
        lastWasDot = false;
        return;
      }
    }
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      while (i < src.length && src[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out.push(src[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < src.length) {
        out.push("  ");
        i += 2;
      }
      continue;
    }

    if (ch === "/" && expectRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < src.length) {
        const c = src[j];
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[" && !inClass) {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (j < src.length && /[a-zA-Z]/.test(src[j])) {
          j += 1;
        }
        out.push(" ".repeat(j - i));
        i = j;
        expectRegex = false;
        lastWasDot = false;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(" ");
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out.push(c === "\n" ? "\n" : " ");
        if (c === "\\") {
          i += 1;
          if (i < src.length) {
            out.push(src[i] === "\n" ? "\n" : " ");
            i += 1;
          }
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      expectRegex = false;
      lastWasDot = false;
      continue;
    }

    if (ch === "`") {
      out.push(" ");
      i += 1;
      consumeTemplateChunk();
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
        out.push("{");
        i += 1;
        expectRegex = true;
        lastWasDot = false;
        continue;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          out.push("}");
          i += 1;
          consumeTemplateChunk();
          continue;
        }
        out.push("}");
        i += 1;
        expectRegex = true;
        lastWasDot = false;
        continue;
      }
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[a-zA-Z0-9_$]/.test(src[j])) {
        j += 1;
      }
      const word = src.slice(i, j);
      out.push(word);
      expectRegex = !lastWasDot && REGEX_PREFIX_KEYWORDS.has(word);
      lastWasDot = false;
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && next !== undefined && /[0-9]/.test(next))) {
      let j = i + 1;
      while (j < src.length && /[0-9a-zA-Z_.]/.test(src[j])) {
        j += 1;
      }
      out.push(src.slice(i, j));
      expectRegex = false;
      lastWasDot = false;
      i = j;
      continue;
    }

    if (ch === "?" && next === "." && !/[0-9]/.test(src[i + 2] || "")) {
      out.push("?.");
      i += 2;
      expectRegex = false;
      lastWasDot = true;
      continue;
    }

    if (ch === ".") {
      out.push(".");
      i += 1;
      expectRegex = false;
      lastWasDot = true;
      continue;
    }

    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out.push(ch + next);
      i += 2;
      expectRegex = false;
      lastWasDot = false;
      continue;
    }

    if (ch === ")" || ch === "]") {
      out.push(ch);
      i += 1;
      expectRegex = false;
      lastWasDot = false;
      continue;
    }

    out.push(ch);
    i += 1;
    expectRegex = true;
    lastWasDot = false;
  }

  return out.join("");
}

export function checkBrowserCallbacksSafety() {
  const tierFiles = [
    ...collectMjsFiles(path.join(E2E_ROOT, "tier1")),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier2")),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier3")),
    ...collectMjsFiles(path.join(E2E_ROOT, "tier4")),
  ];
  const violations = [];
  const callRe = /\.(evaluate|evaluateAll|waitForFunction)\s*\(/g;
  const forbiddenRe = /(?<![.\w$])assert\s*(?:\.|\()/;

  for (const file of tierFiles) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    const codeOnly = stripStringsAndCommentsKeepCode(raw);
    const rel = path.relative(E2E_ROOT, file);

    callRe.lastIndex = 0;
    let match;
    while ((match = callRe.exec(codeOnly)) !== null) {
      const openIdx = codeOnly.indexOf("(", match.index);
      if (openIdx < 0) continue;
      let parenDepth = 1;
      let braceDepth = 0;
      let bracketDepth = 0;
      let endIdx = codeOnly.length;

      for (let i = openIdx + 1; i < codeOnly.length; i++) {
        const ch = codeOnly[i];
        if (ch === "(") parenDepth += 1;
        else if (ch === ")") {
          parenDepth -= 1;
          if (parenDepth === 0) {
            endIdx = i;
            break;
          }
        } else if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === "[") bracketDepth += 1;
        else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === "," && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
          endIdx = i;
          break;
        }
      }

      const firstArg = codeOnly.slice(openIdx + 1, endIdx);
      if (forbiddenRe.test(firstArg)) {
        const line = raw.slice(0, match.index).split("\n").length;
        violations.push(`${rel}:${line}: Node 'assert' referenced inside ${match[1]}() callback`);
      }
    }
  }

  return violations;
}

function rawHttpPartialCheck(urlStr) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, (res) => {
      const contentLength = Number(res.headers["content-length"] || 0);
      let received = 0;
      res.on("data", (chunk) => {
        received += chunk.length;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode, contentLength, received, aborted: false });
      });
      res.on("aborted", () => {
        resolve({ status: res.statusCode, contentLength, received, aborted: true });
      });
      res.on("error", () => {
        resolve({ status: res.statusCode, contentLength, received, aborted: true });
      });
    });
    req.on("error", reject);
  });
}

async function runSelfTest() {
  const checks = [];
  const record = async (name, fn) => {
    const start = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - start;
      checks.push({ name, status: "PASS", ms, detail: detail || "" });
      console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ""} (${ms}ms)`);
    } catch (err) {
      const ms = Date.now() - start;
      const message = err instanceof Error ? err.message : String(err);
      checks.push({ name, status: "FAIL", ms, error: message });
      console.error(`[FAIL] ${name} — ${message} (${ms}ms)`);
    }
  };

  let media;
  await record("media.generate", async () => {
    media = await ensureMediaFixtures();
    assert(fs.existsSync(media.files.mp4_720p), "sample-720p.mp4 missing");
    assert(fs.existsSync(media.files.mp4_1080p), "sample-1080p.mp4 missing");
    assert(fs.existsSync(media.files.mp4_4k), "sample-4k.mp4 missing");
    assert(fs.existsSync(media.files.m4a), "audio-only.m4a missing");
    assert(fs.existsSync(media.files.thumb), "thumb.jpg missing");
    assert(media.files.hlsSegments.length >= 4, "Expected >= 4 HLS .ts segments");
    return `${media.files.hlsSegments.length} HLS .ts segments in ${media.cacheDir}`;
  });

  await record("media.ffprobe", async () => {
    const p720 = await probeMediaFile(media.files.mp4_720p);
    const v720 = p720.streams.find((s) => s.codec_type === "video");
    const a720 = p720.streams.find((s) => s.codec_type === "audio");
    assert(v720?.width === 1280 && v720?.height === 720, "720p dimensions mismatch");
    assert(a720?.codec_name === "aac", "720p audio codec must be aac");

    const p1080 = await probeMediaFile(media.files.mp4_1080p);
    const v1080 = p1080.streams.find((s) => s.codec_type === "video");
    assert(v1080?.width === 1920 && v1080?.height === 1080, "1080p dimensions mismatch");

    const p4k = await probeMediaFile(media.files.mp4_4k);
    const v4k = p4k.streams.find((s) => s.codec_type === "video");
    assert(v4k?.width === 3840 && v4k?.height === 2160, "4k dimensions mismatch");

    const pm4a = await probeMediaFile(media.files.m4a);
    assert(
      pm4a.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac"),
      "m4a missing aac stream",
    );
    assert(!pm4a.streams.some((s) => s.codec_type === "video"), "m4a should not have video stream");

    const pthumb = await probeMediaFile(media.files.thumb);
    assert(
      pthumb.streams.some((s) => s.codec_name === "mjpeg"),
      "thumb.jpg must be mjpeg",
    );

    const phls720 = await probeMediaFile(media.files.hls720p);
    assert(String(phls720.format?.format_name || "").includes("hls"), "hls720p format mismatch");
    const phls1080 = await probeMediaFile(media.files.hls1080p);
    assert(String(phls1080.format?.format_name || "").includes("hls"), "hls1080p format mismatch");
    const phlsLive = await probeMediaFile(media.files.hlsLiveLike);
    assert(
      String(phlsLive.format?.format_name || "").includes("hls"),
      "live-like.m3u8 format mismatch",
    );

    const masterTxt = fs.readFileSync(media.files.hlsMaster, "utf8");
    assert(
      masterTxt.includes("720p.m3u8") && masterTxt.includes("1080p.m3u8"),
      "master.m3u8 missing variants",
    );
    const liveTxt = fs.readFileSync(media.files.hlsLiveLike, "utf8");
    assert(!liveTxt.includes("#EXT-X-ENDLIST"), "live-like.m3u8 must omit #EXT-X-ENDLIST");

    const vttEn = fs.readFileSync(media.files.vttEn, "utf8");
    const vttZh = fs.readFileSync(media.files.vttZh, "utf8");
    const srt = fs.readFileSync(media.files.srt, "utf8");
    assert(
      vttEn.startsWith("WEBVTT") && vttZh.startsWith("WEBVTT"),
      "VTT files must start with WEBVTT",
    );
    assert(srt.includes("00:00:00,000 --> 00:00:01,000"), "SRT cues invalid");

    return "720p/1080p/4k MP4, M4A, JPEG, 720p/1080p/live HLS, VTT/SRT verified";
  });

  let fixture;
  try {
    fixture = await startFixtureServer({ media });
    const client = createHttpClient({ baseUrl: fixture.baseUrl });

    await record("fixture.media_range_ifrange_416", async () => {
      const fullRes = await client.downloadRange("/media/sample-720p.mp4");
      assert(fullRes.status === 200, `Expected 200 for full MP4, got ${fullRes.status}`);
      assert(fullRes.acceptRanges === "bytes", "Missing Accept-Ranges: bytes");
      assert(Boolean(fullRes.etag), "Missing ETag on MP4");

      const headRes = await client.head("/media/sample-720p.mp4");
      assert(headRes.status === 200, `Expected 200 on HEAD, got ${headRes.status}`);
      assert(
        Number(headRes.headers["content-length"]) === fullRes.length,
        "HEAD Content-Length mismatch",
      );

      for (const p of [
        "/media/sample-1080p.mp4",
        "/media/sample-4k.mp4",
        "/media/audio-only.m4a",
        "/media/thumb.jpg",
      ]) {
        const r = await client.head(p);
        assert(r.status === 200 && Number(r.headers["content-length"]) > 0, `HEAD failed for ${p}`);
      }

      const part1 = await client.rangeGet("/media/sample-720p.mp4", { start: 0, end: 1023 });
      assert(part1.status === 206, `Expected 206, got ${part1.status}`);
      assert(part1.length === 1024, `Expected 1024 bytes, got ${part1.length}`);
      assert(
        part1.contentRange === `bytes 0-1023/${fullRes.length}`,
        `Unexpected Content-Range: ${part1.contentRange}`,
      );

      const part2 = await client.downloadRange("/media/sample-720p.mp4", {
        start: 1024,
        end: 2047,
        ifRange: part1.etag,
      });
      assert(part2.status === 206 && part2.length === 1024, "Matching If-Range should return 206");

      const mismatch = await client.downloadRange("/media/sample-720p.mp4", {
        start: 1024,
        end: 2047,
        ifRange: '"wrong-etag"',
      });
      assert(
        mismatch.status === 200 && mismatch.length === fullRes.length,
        "Mismatched If-Range must return 200 full file",
      );

      const oob = await client.downloadRange("/media/sample-720p.mp4", { start: 999_999_999 });
      assert(oob.status === 416, `Expected 416 for OOB range, got ${oob.status}`);
      assert(
        oob.contentRange === `bytes */${fullRes.length}`,
        `Expected bytes */${fullRes.length}, got ${oob.contentRange}`,
      );

      return `full=${fullRes.length}B, 206/If-Range/416 OK`;
    });

    await record("fixture.slow_and_fail_streams", async () => {
      const slow = await client.openRawStream("/media/slow-720p.mp4?delayMs=20", {
        maxInitialBytes: 8192,
      });
      assert(slow.status === 200, `Expected 200 for slow stream, got ${slow.status}`);
      assert(slow.initialBytes.length >= 8192, "Expected at least 8192 initial bytes");
      slow.abort();

      const slowFull = await client.openRawStream("/media/slow-720p.mp4?delayMs=5", {
        maxInitialBytes: 4096,
      });
      const drained = await slowFull.drain();
      assert(
        drained.length > slowFull.initialBytes.length,
        "Expected drain() to read remainder of slow stream",
      );

      const failed = await rawHttpPartialCheck(`${fixture.baseUrl}/media/fail-mid-stream.mp4`);
      assert(
        failed.status === 200,
        `Expected 200 initial status on fail-mid-stream, got ${failed.status}`,
      );
      assert(
        failed.aborted && failed.received < failed.contentLength,
        "fail-mid-stream must truncate before Content-Length",
      );

      return `slow=${drained.length}B, truncated=${failed.received}/${failed.contentLength}B`;
    });

    await record("fixture.hls_subs_watch", async () => {
      for (const p of [
        "/hls/master.m3u8",
        "/hls/720p.m3u8",
        "/hls/1080p.m3u8",
        "/hls/live-like.m3u8",
      ]) {
        const res = await client.get(p);
        assert(res.status === 200, `HLS GET failed for ${p}`);
        assert(
          String(res.headers["content-type"] || "").includes("mpegurl"),
          `Wrong MIME for ${p}`,
        );
      }

      const firstSeg = path.basename(media.files.hlsSegments[0]);
      const segPart = await client.downloadRange(`/hls/${firstSeg}`, { start: 0, end: 511 });
      assert(segPart.status === 206 && segPart.length === 512, "HLS .ts Range request failed");

      const enVtt = await client.get("/subs/en.vtt");
      assert(
        enVtt.status === 200 && enVtt.headers["content-type"].includes("text/vtt"),
        "en.vtt MIME mismatch",
      );
      const zhVtt = await client.get("/subs/zh.vtt");
      assert(zhVtt.status === 200 && zhVtt.text.includes("欢迎使用"), "zh.vtt content mismatch");
      const srtRes = await client.get("/subs/sample.srt");
      assert(
        srtRes.status === 200 && srtRes.headers["content-type"].includes("subrip"),
        "sample.srt MIME mismatch",
      );

      const withSubs = await client.get("/watch/with-subs");
      assert(
        withSubs.status === 200 &&
          withSubs.text.includes("<track") &&
          withSubs.text.includes("en.vtt"),
        "/watch/with-subs missing tracks",
      );
      const noSubs = await client.get("/watch/no-subs");
      assert(
        noSubs.status === 200 && noSubs.text.includes("<video") && !noSubs.text.includes("<track"),
        "/watch/no-subs must have 0 tracks",
      );
      const redirSafe = await client.get("/watch/redirect-safe", { redirect: "manual" });
      assert(
        redirSafe.status === 302 &&
          redirSafe.headers.location === `${fixture.baseUrl}/watch/with-subs`,
        "/watch/redirect-safe mismatch",
      );

      return "HLS, VTT/SRT, watch pages OK";
    });

    await record("fixture.ssrf_traps", async () => {
      const rLoop = await client.get("/ssrf/redirect-loopback", { redirect: "manual" });
      assert(
        rLoop.status === 302 && rLoop.headers.location === "http://127.0.0.1:9/",
        "loopback trap mismatch",
      );

      const rMeta = await client.get("/ssrf/redirect-metadata", { redirect: "manual" });
      assert(
        rMeta.status === 302 &&
          rMeta.headers.location === "http://169.254.169.254/latest/meta-data/",
        "metadata trap mismatch",
      );

      const rTail = await client.get("/ssrf/redirect-tailscale", { redirect: "manual" });
      assert(
        rTail.status === 302 && rTail.headers.location === "http://100.64.0.1/",
        "tailscale trap mismatch",
      );

      let nextUrl = "/ssrf/redirect-chain-6";
      let hops = 0;
      let finalRes;
      while (hops < 10) {
        const res = await client.get(nextUrl, { redirect: "manual" });
        if (res.status === 302) {
          hops += 1;
          nextUrl = res.headers.location;
          continue;
        }
        finalRes = res;
        break;
      }
      assert(hops === 6, `Expected exact 6 redirect hops, got ${hops}`);
      assert(
        finalRes?.status === 200 && finalRes.text.includes("<track"),
        "6-hop chain must terminate at /watch/with-subs",
      );

      return "4 SSRF traps + 6-hop chain verified";
    });

    await record("fixture.offline_stubs", async () => {
      const tsJsonOk = await client.post("/turnstile/siteverify", {
        response: "XXXX.DUMMY.TOKEN.XXXX",
      });
      assert(
        tsJsonOk.status === 200 && tsJsonOk.data?.success === true,
        "Turnstile dummy token JSON failed",
      );

      const tsFormFail = await client.post(
        "/turnstile/siteverify",
        new URLSearchParams({ response: "INVALID.TOKEN" }),
      );
      assert(
        tsFormFail.status === 200 && tsFormFail.data?.success === false,
        "Turnstile invalid token should fail",
      );

      fixture.setTurnstileMode("always-fail");
      const tsForcedFail = await client.post("/turnstile/siteverify", {
        response: "XXXX.DUMMY.TOKEN.XXXX",
      });
      assert(tsForcedFail.data?.success === false, "setTurnstileMode(always-fail) failed");

      const ghUser = await client.get("/stub/github/user");
      assert(
        ghUser.status === 200 && ghUser.data?.login === "cinepull-tester",
        "/stub/github/user failed",
      );

      const starDefault = await client.get("/stub/github/user/starred/sol1560/Cinepull");
      assert(starDefault.status === 404, "GitHub star should default to 404");

      fixture.setGithubStarState(true);
      const starTrue = await client.get("/stub/github/user/starred/sol1560/Cinepull");
      assert(starTrue.status === 204, "GitHub star true should return 204");

      fixture.setGithubStarState("tok_unstarred", false);
      const starTokenFalse = await client.get("/stub/github/user/starred/sol1560/Cinepull", {
        bearerToken: "tok_unstarred",
      });
      assert(starTokenFalse.status === 404, "Per-token GitHub star false should return 404");

      const emailPost = await client.post("/stub/resend/sink", {
        to: "tester@example.com",
        subject: "Verify your email",
        html: '<a href="http://127.0.0.1:3000/api/auth/verify?token=abc123">Verify</a>',
      });
      assert(emailPost.status === 200 && emailPost.data?.ok === true, "Resend sink POST failed");

      const sinks = fixture.getEmailSinks();
      assert(
        sinks.length === 1 && sinks[0].verificationUrl?.includes("token=abc123"),
        "Email sink failed to extract verificationUrl",
      );

      const emailList = await client.get("/stub/resend/emails");
      assert(
        emailList.status === 200 && emailList.data?.emails?.length === 1,
        "GET /stub/resend/emails failed",
      );

      const emailClear = await client.del("/stub/resend/emails");
      assert(
        emailClear.status === 200 && fixture.getEmailSinks().length === 0,
        "DELETE /stub/resend/emails failed",
      );

      fixture.resetStubs();
      const afterReset = await client.get("/stub/github/user/starred/sol1560/Cinepull");
      assert(afterReset.status === 404, "resetStubs() must reset GitHub star state");

      return "Turnstile, GitHub, Resend stubs + resetStubs() OK";
    });
  } finally {
    if (fixture) {
      await fixture.close();
    }
  }

  await record("syntax.all_mjs", async () => {
    const mjsFiles = collectMjsFiles(E2E_ROOT);
    assert(mjsFiles.length >= 8, `Expected >= 8 .mjs files, found ${mjsFiles.length}`);
    for (const file of mjsFiles) {
      await execFile(process.execPath, ["--check", file], { timeout: 10_000 });
    }
    return `${mjsFiles.length} .mjs files passed node --check`;
  });

  await record("fixtures.share_texts", async () => {
    assert(
      SHARE_TEXT_FIXTURES.length >= 28,
      `Expected >= 28 share-text fixtures, got ${SHARE_TEXT_FIXTURES.length}`,
    );
    assert(
      INVALID_SHARE_TEXT_FIXTURES.length >= 6,
      `Expected >= 6 invalid fixtures, got ${INVALID_SHARE_TEXT_FIXTURES.length}`,
    );
    const ids = new Set();
    for (const fx of [...SHARE_TEXT_FIXTURES, ...INVALID_SHARE_TEXT_FIXTURES]) {
      assert(!ids.has(fx.id), `Duplicate share-text fixture id: ${fx.id}`);
      ids.add(fx.id);
    }
    for (const fx of SHARE_TEXT_FIXTURES) {
      const parsed = new URL(fx.expectedCleanUrl);
      assert(
        parsed.protocol === "http:" || parsed.protocol === "https:",
        `Bad expectedCleanUrl protocol in ${fx.id}`,
      );
    }
    return `${SHARE_TEXT_FIXTURES.length} valid + ${INVALID_SHARE_TEXT_FIXTURES.length} invalid fixtures validated`;
  });

  await record("imports.opaque_isolation", async () => {
    const violations = checkImportIsolation();
    assert(violations.length === 0, violations.join("; "));
    return "0 internal or top-level third-party imports";
  });

  await record("tier1.no_assert_in_evaluate", async () => {
    const f17Src = fs.readFileSync(path.join(E2E_ROOT, "tier1", "f17-seo-pages.mjs"), "utf8");
    const f17Stripped = stripStringsAndCommentsKeepCode(f17Src);
    assert(
      f17Stripped.includes("export const tests") && !f17Stripped.includes("T1-F17-01"),
      "stripStringsAndCommentsKeepCode must strip strings while preserving executable code",
    );
    assert(
      f17Stripped.includes("assert.equal"),
      "stripStringsAndCommentsKeepCode must NOT wipe executable lines after regex literals in f17-seo-pages.mjs",
    );
    const violations = checkBrowserCallbacksSafety();
    assert(violations.length === 0, violations.join("; "));
    return "0 Node assert references inside page.evaluate/evaluateAll/waitForFunction callbacks";
  });

  await record("env_and_db_guard", async () => {
    const env = getTestEnv();
    assert(env.turnstileDummyToken === "XXXX.DUMMY.TOKEN.XXXX", "Dummy token mismatch");
    const relEnv = getTestEnv({ dataTmpDir: "./.data-tmp/relative-check" });
    assert(
      relEnv.dataTmpDir === path.resolve(env.projectRoot, ".data-tmp/relative-check"),
      `Relative DATA_TMP_DIR must resolve against projectRoot, got ${relEnv.dataTmpDir}`,
    );
    let refused5432 = false;
    try {
      createDbHelper("postgresql://postgres:postgres@127.0.0.1:5432/cinepull_test");
    } catch {
      refused5432 = true;
    }
    assert(refused5432, "db-helper must refuse port 5432 by default");
    const appEnv = buildAppServerEnv({
      fixtureBaseUrl: "http://127.0.0.1:4199",
      port: 3000,
      publicMode: true,
    });
    assert(
      appEnv.SSRF_TEST_ALLOW_ORIGINS === "http://127.0.0.1:4199",
      "buildAppServerEnv SSRF_TEST_ALLOW_ORIGINS mismatch",
    );
    assert(
      appEnv.TURNSTILE_VERIFY_URL === "http://127.0.0.1:4199/turnstile/siteverify",
      "buildAppServerEnv TURNSTILE_VERIFY_URL mismatch",
    );
    return "env + :5433 guard verified";
  });

  await record("discovery.tiers", async () => {
    const discovered = await discoverTests("all");
    return `discovered total=${discovered.tests.length} (T1=${discovered.byTier["1"]}, T2=${discovered.byTier["2"]}, T3=${discovered.byTier["3"]}, T4=${discovered.byTier["4"]})`;
  });

  const failed = checks.filter((c) => c.status === "FAIL").length;
  console.log(
    `\nSelf-test summary: ${checks.length - failed}/${checks.length} passed, ${failed} failed.`,
  );
  return failed === 0 ? 0 : 1;
}

function createRunnerHelpers({ baseUrl, fixture, db, createClient }) {
  const makeClient = createClient || ((opts = {}) => createHttpClient({ baseUrl, ...opts }));
  async function provisionVerifiedUser({
    email,
    password = "TestPassword123!",
    name = "E2E Test User",
    roleId,
    bonusCredits,
    linkGithub = false,
    githubAccountId,
    githubToken = "gho_e2e_test_token",
  } = {}) {
    const userEmail = email || `e2e-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
    const client = makeClient();

    const signUp = await client.post("/api/auth/sign-up/email", {
      email: userEmail,
      password,
      name,
    });
    assert(
      signUp.status >= 200 && signUp.status < 300,
      `sign-up failed for ${userEmail}: HTTP ${signUp.status} ${signUp.text}`,
    );

    // Verify via captured email sink if available, then ensure DB flag is true.
    const sinks = fixture.getEmailSinks().filter((e) => e.to === userEmail && e.verificationUrl);
    if (sinks.length > 0) {
      await client.get(sinks[sinks.length - 1].verificationUrl).catch(() => {});
    }
    await db.setUserEmailVerified(userEmail, true);

    const userRow = await db.getUserByEmail(userEmail);
    assert(userRow?.id, `User row not found in DB after sign-up for ${userEmail}`);

    if (roleId) {
      await db.setUserRole(userRow.id, roleId);
    }
    if (bonusCredits !== undefined) {
      await db.setUserBonusCredits(userRow.id, bonusCredits);
    }
    if (linkGithub) {
      await db.linkGithubAccountForTest(userRow.id, { githubAccountId, accessToken: githubToken });
    }

    const signIn = await client.post("/api/auth/sign-in/email", {
      email: userEmail,
      password,
    });
    assert(
      signIn.status >= 200 && signIn.status < 300,
      `sign-in failed for ${userEmail}: HTTP ${signIn.status} ${signIn.text}`,
    );

    return {
      userId: userRow.id,
      email: userEmail,
      password,
      name,
      client,
    };
  }

  async function provisionApiKey({ client, name = "e2e-agent-key" } = {}) {
    assert(client, "provisionApiKey requires an authenticated http client");
    const res = await client.post("/api/keys", { name });
    assert(
      res.status >= 200 && res.status < 300,
      `POST /api/keys failed: HTTP ${res.status} ${res.text}`,
    );
    const key = res.data?.key || res.data?.apiKey?.key || res.data?.plainTextKey;
    const id = res.data?.id || res.data?.apiKey?.id;
    assert(
      typeof key === "string" && key.startsWith("cp_live_"),
      `Expected cp_live_... key, got ${String(key)}`,
    );
    return { id, key, raw: res.data };
  }

  return {
    assert,
    probeMediaFile,
    getTestEnv,
    buildAppServerEnv,
    provisionVerifiedUser,
    provisionApiKey,
  };
}

async function runList(args) {
  const { tests, byTier, byFeature } = await discoverTests(args.tier, args.filter);
  for (const t of tests) {
    console.log(`[T${t.tier}] [${t.feature}] ${t.id} — ${t.title} (${t.file})`);
  }
  console.log(
    JSON.stringify(
      {
        total: tests.length,
        byTier,
        byFeature,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function createExternalFixtureHandle(externalUrl) {
  const parsed = new URL(externalUrl);
  const media = await ensureMediaFixtures();
  const unsupported = (method) => {
    throw new Error(
      `ctx.fixture.${method}() is unavailable with --external-fixture-url (${externalUrl}); use --fixture-port <n> so runner.mjs manages the fixture server in-process.`,
    );
  };
  return {
    baseUrl: externalUrl,
    host: parsed.hostname,
    port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
    media,
    external: true,
    async close() {},
    resetStubs() {
      unsupported("resetStubs");
    },
    getEmailSinks() {
      unsupported("getEmailSinks");
    },
    clearEmailSinks() {
      unsupported("clearEmailSinks");
    },
    setGithubStarState() {
      unsupported("setGithubStarState");
    },
    setTurnstileMode() {
      unsupported("setTurnstileMode");
    },
    setMediaRouteBehavior() {
      unsupported("setMediaRouteBehavior");
    },
    getRequestLog() {
      unsupported("getRequestLog");
    },
    clearRequestLog() {
      unsupported("clearRequestLog");
    },
  };
}

const TEST_NET_PREFIXES = ["192.0.2", "198.51.100", "203.0.113"];

function syntheticTestIpForIndex(idx) {
  const prefix = TEST_NET_PREFIXES[Math.floor(idx / 250) % TEST_NET_PREFIXES.length];
  const lastOctet = (idx % 250) + 1;
  return `${prefix}.${lastOctet}`;
}

async function runTierSuite(args) {
  const env = getTestEnv({ baseUrl: args.baseUrl });
  const { tests, byTier, byFeature } = await discoverTests(args.tier, args.filter);

  if (tests.length === 0) {
    console.error(
      `No tests matched --tier ${args.tier}${args.filter ? ` --filter ${args.filter}` : ""}.`,
    );
    return 1;
  }

  const fixture = args.externalFixtureUrl
    ? await createExternalFixtureHandle(args.externalFixtureUrl)
    : await startFixtureServer({ port: args.fixturePort });
  const db = createDbHelper(env.databaseUrl);
  const results = [];

  try {
    const publicClient = createHttpClient({ baseUrl: env.baseUrl });
    let publicMode = env.publicMode;
    let deliveryMode = env.deliveryMode;
    try {
      const healthRes = await publicClient.get("/api/health", { timeoutMs: 5000 });
      if (healthRes.data && typeof healthRes.data === "object") {
        if (healthRes.data.mode === "public" || healthRes.data.mode === "self-host") {
          publicMode = healthRes.data.mode === "public";
        } else if (typeof healthRes.data.publicMode === "boolean") {
          publicMode = healthRes.data.publicMode;
        }
        if (typeof healthRes.data.deliveryMode === "string") {
          deliveryMode = healthRes.data.deliveryMode;
        }
      }
    } catch {
      // Tests that target a live server will surface connection errors directly.
    }

    let currentTestIp = syntheticTestIpForIndex(0);
    const testHttp = {
      createClient: (opts = {}) =>
        createHttpClient({
          baseUrl: env.baseUrl,
          ...opts,
          defaultHeaders: {
            "x-forwarded-for": currentTestIp,
            ...opts.defaultHeaders,
          },
        }),
    };
    const ctx = {
      baseUrl: env.baseUrl,
      publicMode,
      deliveryMode,
      fixture,
      http: testHttp,
      db,
      browser: {
        launchBrowser,
        openPage,
        loadPlaywright,
      },
      env,
      fixtures: {
        shareTexts: SHARE_TEXT_FIXTURES,
        invalidShareTexts: INVALID_SHARE_TEXT_FIXTURES,
        media: fixture.media,
      },
      helpers: createRunnerHelpers({
        baseUrl: env.baseUrl,
        fixture,
        db,
        createClient: testHttp.createClient,
      }),
    };

    for (let testIdx = 0; testIdx < tests.length; testIdx++) {
      const testCase = tests[testIdx];
      currentTestIp = syntheticTestIpForIndex(testIdx);
      const started = Date.now();
      try {
        await testCase.run(ctx);
        const durationMs = Date.now() - started;
        results.push({
          tier: testCase.tier,
          feature: testCase.feature,
          id: testCase.id,
          title: testCase.title,
          status: "PASS",
          durationMs,
        });
        console.log(
          `[PASS] [T${testCase.tier}] ${testCase.id} — ${testCase.title} (${durationMs}ms)`,
        );
      } catch (err) {
        const durationMs = Date.now() - started;
        const message = err instanceof Error ? err.stack || err.message : String(err);
        results.push({
          tier: testCase.tier,
          feature: testCase.feature,
          id: testCase.id,
          title: testCase.title,
          status: "FAIL",
          durationMs,
          error: message,
        });
        console.error(
          `[FAIL] [T${testCase.tier}] ${testCase.id} — ${testCase.title} (${durationMs}ms)\n  ${message}`,
        );
      }
    }
  } finally {
    await fixture.close();
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;
  const summary = {
    executed: results.length,
    passed,
    failed,
    skipped,
    byTier,
    byFeature,
    results,
  };

  if (args.jsonFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.jsonFile)), { recursive: true });
    fs.writeFileSync(path.resolve(args.jsonFile), JSON.stringify(summary, null, 2), "utf8");
  }

  console.log(
    JSON.stringify(
      {
        executed: summary.executed,
        passed: summary.passed,
        failed: summary.failed,
        skipped: summary.skipped,
        byTier: summary.byTier,
      },
      null,
      2,
    ),
  );

  return failed === 0 && skipped === 0 && results.length > 0 ? 0 : 1;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.selfTest) {
    process.exit(await runSelfTest());
  }
  if (args.list) {
    process.exit(await runList(args));
  }
  process.exit(await runTierSuite(args));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
