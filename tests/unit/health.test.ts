import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/health/route";
import { buildHealthReport, measureDirectoryBytes } from "@/lib/health";

describe("health report & storage measurement", () => {
  it("returns ok=true and all binary versions when DB and all 4 binaries succeed", async () => {
    const report = await buildHealthReport({
      getConfig: () => ({
        publicMode: false,
        deliveryMode: "local",
        dataTmpDir: "/data/tmp",
      }),
      checkDb: async () => true,
      runBinary: async (bin) => ({
        stdout: `${bin} 1.0.0\nextra line\n`,
        stderr: "",
        exitCode: 0,
      }),
      measureStorageBytes: async () => 4096,
    });

    expect(report).toEqual({
      ok: true,
      mode: "self-host",
      deliveryMode: "local",
      db: "ok",
      binaries: {
        ytDlp: { available: true, version: "yt-dlp 1.0.0" },
        deno: { available: true, version: "deno 1.0.0" },
        ffmpeg: { available: true, version: "ffmpeg 1.0.0" },
        aria2c: { available: true, version: "aria2c 1.0.0" },
      },
      storageBytes: 4096,
    });
  });

  it("returns ok=false when DB fails or any binary is unavailable", async () => {
    const dbFail = await buildHealthReport({
      getConfig: () => ({
        publicMode: true,
        deliveryMode: "r2",
        dataTmpDir: "/data/tmp",
      }),
      checkDb: async () => false,
      runBinary: async () => ({ stdout: "v1", stderr: "", exitCode: 0 }),
      measureStorageBytes: async () => 0,
    });

    expect(dbFail.ok).toBe(false);
    expect(dbFail.db).toBe("error");
    expect(dbFail.mode).toBe("public");
    expect(dbFail.deliveryMode).toBe("r2");

    const binFail = await buildHealthReport({
      getConfig: () => ({
        publicMode: false,
        deliveryMode: "local",
        dataTmpDir: "/data/tmp",
      }),
      checkDb: async () => true,
      runBinary: async (bin) => {
        if (bin === "yt-dlp") throw new Error("ENOENT");
        return { stdout: "v1", stderr: "", exitCode: 0 };
      },
      measureStorageBytes: async () => 0,
    });

    expect(binFail.ok).toBe(false);
    expect(binFail.binaries.ytDlp).toEqual({ available: false });
    expect(binFail.binaries.ffmpeg).toEqual({ available: true, version: "v1" });
  });

  it("measures nested directory bytes while returning 0 for missing dirs and ignoring symlinks", async () => {
    const missingBytes = await measureDirectoryBytes("/nonexistent-cinepull-dir-123456");
    expect(missingBytes).toBe(0);

    const base = join(process.cwd(), ".data-tmp");
    await mkdir(base, { recursive: true });
    const tempDir = await mkdtemp(join(base, "health-test-"));
    try {
      await mkdir(join(tempDir, "job1"), { recursive: true });
      await writeFile(join(tempDir, "job1", "a.bin"), Buffer.alloc(100));
      await writeFile(join(tempDir, "b.bin"), Buffer.alloc(50));
      await symlink(join(tempDir, "b.bin"), join(tempDir, "link.bin"));

      const bytes = await measureDirectoryBytes(tempDir);
      expect(bytes).toBe(150);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("GET /api/health route handler", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns structured JSON with no-store header and zero leaked secrets", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://postgres:supersecretpass@127.0.0.1:5999/nonexistent");
    vi.stubEnv("BETTER_AUTH_SECRET", "top_secret_auth_token_12345");
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "top_secret_hmac_token_67890");
    vi.stubEnv("EXTRACTOR_PROXY_URL", "http://proxyuser:proxypass@proxy.internal:8080");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "r2_secret_key_xyz");

    const response = await GET();
    expect([200, 503]).toContain(response.status);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const bodyText = await response.text();
    expect(bodyText).not.toContain("supersecretpass");
    expect(bodyText).not.toContain("top_secret_auth_token");
    expect(bodyText).not.toContain("top_secret_hmac_token");
    expect(bodyText).not.toContain("proxypass");
    expect(bodyText).not.toContain("r2_secret_key_xyz");

    const json = JSON.parse(bodyText) as Record<string, unknown>;
    expect(typeof json.ok).toBe("boolean");
    expect(json.mode).toBe("self-host");
    expect(json.deliveryMode).toBe("local");
    expect(["ok", "error"]).toContain(json.db);
    expect(typeof json.storageBytes).toBe("number");
    expect(json.binaries).toHaveProperty("ffmpeg");
  });
});
