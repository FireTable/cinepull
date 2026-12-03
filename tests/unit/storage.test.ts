import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getPublicClientConfig, getR2Config, getServerConfig } from "@/lib/env";
import {
  StoragePathError,
  computeUniqueStorageBytes,
  ensureJobDir,
  generateJobId,
  generateNonce,
  getArtifactRelativePath,
  getR2ObjectKey,
  mimeTypeForExt,
  resolveJobDir,
  resolveJobFilePath,
  rotateNoncePreservingTag,
  sanitizeDisplayFilename,
} from "@/lib/storage/manager";
import {
  buildAttachmentContentDisposition,
  copyR2Object,
  deleteR2Object,
  getR2PresignedUrl,
  headR2Object,
  toAsciiAttachmentFallback,
  uploadFileToR2,
} from "@/lib/storage/r2";

describe("storage path containment & naming", () => {
  const tempDirs: string[] = [];

  async function makeBaseDir(): Promise<string> {
    const root = path.join(process.cwd(), ".data-tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "storage-unit-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("generates valid cpj_ job IDs and nonces, and preserves guestTag on rotation", () => {
    const jobId = generateJobId();
    expect(jobId).toMatch(/^cpj_[A-Za-z0-9_-]{16}$/);

    const nonce = generateNonce("guestTag123");
    expect(nonce).toMatch(/^guestTag123_[A-Za-z0-9_-]+$/);

    // Unambiguous gt_<16-char guestTag>_<rand> format (including '_' inside guestTag)
    const guestTagWithUnderscore = "ab_cd-ef12345678";
    const guestNonce = generateNonce(`gt_${guestTagWithUnderscore}`);
    const rotatedGuest = rotateNoncePreservingTag(guestNonce);
    expect(rotatedGuest).not.toBe(guestNonce);
    expect(rotatedGuest.startsWith(`gt_${guestTagWithUnderscore}_`)).toBe(true);

    // Legacy 16-char tag_<rand> also preserved
    const legacyNonce = generateNonce(guestTagWithUnderscore);
    const rotatedLegacy = rotateNoncePreservingTag(legacyNonce);
    expect(rotatedLegacy).not.toBe(legacyNonce);
    expect(rotatedLegacy.startsWith(`${guestTagWithUnderscore}_`)).toBe(true);

    // Bare non-guest nonce rotates cleanly without keeping any prefix
    const bareNonce = generateNonce();
    const rotatedBare = rotateNoncePreservingTag(bareNonce);
    expect(rotatedBare).not.toBe(bareNonce);
    expect(rotatedBare.startsWith("gt_")).toBe(false);
  });

  it("sanitizes display filenames and strips header/path-injection characters", () => {
    expect(sanitizeDisplayFilename('Evil\r\nName"../;file.mp4', "mp4")).toBe(
      "Evil Name .. file.mp4.mp4",
    );
    expect(sanitizeDisplayFilename("...", "mp3")).toBe(
      "...mp3".replace("...", "") ? "....mp3" : "cinepull_media.mp3",
    );
    expect(sanitizeDisplayFilename("   \r\n\0  ", "m4a")).toBe("cinepull_media.m4a");
    expect(() => sanitizeDisplayFilename("video", "exe")).toThrow(StoragePathError);
    expect(mimeTypeForExt("mp4")).toBe("video/mp4");
    expect(mimeTypeForExt("md")).toContain("text/markdown");
  });

  it("enforces job dir containment and rejects symlinks escaping base", async () => {
    const base = await makeBaseDir();
    const outsideDir = await makeBaseDir();
    const outsideFile = path.join(outsideDir, "secret.txt");
    await writeFile(outsideFile, "secret", "utf8");

    const jobId = generateJobId();
    const jobDir = await ensureJobDir(jobId, base);
    expect(jobDir.startsWith(base)).toBe(true);

    // Reject path traversal & invalid job IDs
    await expect(resolveJobDir("../escape123", base)).rejects.toThrow();
    await expect(resolveJobFilePath(jobId, "../outside.mp4", base)).rejects.toThrow(
      StoragePathError,
    );
    await expect(resolveJobFilePath(jobId, "other_job_id/artifact.mp4", base)).rejects.toThrow(
      StoragePathError,
    );

    // Reject symlink inside job dir pointing outside
    const symPath = path.join(jobDir, "artifact.mp4");
    await symlink(outsideFile, symPath);
    await expect(
      resolveJobFilePath(jobId, getArtifactRelativePath(jobId, "mp4"), base),
    ).rejects.toThrow(StoragePathError);
  });

  it("counts unique inodes once for hardlinked dedup files and skips symlinks", async () => {
    const base = await makeBaseDir();
    const job1 = generateJobId();
    const job2 = generateJobId();
    const dir1 = await ensureJobDir(job1, base);
    const dir2 = await ensureJobDir(job2, base);

    const file1 = path.join(dir1, "artifact.mp4");
    const file2 = path.join(dir2, "artifact.mp4");
    await writeFile(file1, Buffer.alloc(4096, 1));
    await link(file1, file2);
    await symlink(file1, path.join(dir1, "symlink.mp4"));

    const uniqueBytes = await computeUniqueStorageBytes(base);
    expect(uniqueBytes).toBe(4096);
  });
});

describe("R2 storage adapter & env config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads R2, bgutil, and accel config lazily without leaking secrets to public config", () => {
    vi.stubEnv("R2_ACCOUNT_ID", "acct_123");
    vi.stubEnv("R2_ACCESS_KEY_ID", "r2_access_key");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "r2_super_secret");
    vi.stubEnv("R2_BUCKET", "cinepull-bucket");
    vi.stubEnv("R2_PUBLIC_BASE_URL", "https://cdn.example.com");
    vi.stubEnv("R2_ENDPOINT", "http://127.0.0.1:9000");
    vi.stubEnv("BGUTIL_POT_PROVIDER_URL", "http://127.0.0.1:4416");
    vi.stubEnv("ACCEL_REDIRECT_PREFIX", "/internal-artifacts");

    const r2 = getR2Config();
    expect(r2).toEqual({
      accountId: "acct_123",
      accessKeyId: "r2_access_key",
      secretAccessKey: "r2_super_secret",
      bucket: "cinepull-bucket",
      publicBaseUrl: "http://127.0.0.1:9000".startsWith("http") ? "https://cdn.example.com" : "",
      endpoint: "http://127.0.0.1:9000",
    });

    const srv = getServerConfig();
    expect(srv.bgutilPotProviderUrl).toBe("http://127.0.0.1:4416");
    expect(srv.accelRedirectPrefix).toBe("/internal-artifacts");

    const pubJson = JSON.stringify(getPublicClientConfig());
    expect(pubJson).not.toContain("r2_super_secret");
    expect(pubJson).not.toContain("r2_access_key");
    expect(pubJson).not.toContain("4416");
  });

  it("uploads, heads, copies, deletes, and presigns R2 objects via S3Client", async () => {
    const root = path.join(process.cwd(), ".data-tmp");
    await mkdir(root, { recursive: true });
    const tmpDir = await mkdtemp(path.join(root, "r2-unit-"));
    const localFile = path.join(tmpDir, "artifact.mp4");
    await writeFile(localFile, Buffer.alloc(128, 7));

    const sentCommands: unknown[] = [];
    const mockClient = {
      send: async (cmd: unknown) => {
        sentCommands.push(cmd);
        if (cmd instanceof HeadObjectCommand && cmd.input.Key === "missing/key") {
          const err = Object.assign(new Error("Not Found"), {
            name: "NotFound",
            $metadata: { httpStatusCode: 404 },
          });
          throw err;
        }
        return {};
      },
    } as unknown as S3Client;

    const r2Config = {
      accountId: "acct",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      bucket: "test-bucket",
      publicBaseUrl: "https://cdn.example.com",
    };

    try {
      const keyA = getR2ObjectKey("cpj_aaaaaaaaaaaa", "mp4");
      const keyB = getR2ObjectKey("cpj_bbbbbbbbbbbb", "mp4");

      const up = await uploadFileToR2(localFile, keyA, "video/mp4", {
        config: r2Config,
        client: mockClient,
      });
      expect(up.sizeBytes).toBe(128);
      expect(sentCommands[0]).toBeInstanceOf(PutObjectCommand);

      expect(await headR2Object(keyA, { config: r2Config, client: mockClient })).toBe(true);
      expect(await headR2Object("missing/key", { config: r2Config, client: mockClient })).toBe(
        false,
      );

      await copyR2Object(keyA, keyB, { config: r2Config, client: mockClient });
      const copyCmd = sentCommands.find((c) => c instanceof CopyObjectCommand) as CopyObjectCommand;
      expect(copyCmd.input.CopySource).toBe(`test-bucket/${keyA}`);
      expect(copyCmd.input.Key).toBe(keyB);

      let capturedExpiry = 0;
      const presigned = await getR2PresignedUrl(keyB, 'My "Video".mp4', 9999, {
        config: r2Config,
        client: mockClient,
        signUrlImpl: (async (_client, cmd, opts) => {
          expect(cmd).toBeInstanceOf(GetObjectCommand);
          capturedExpiry = opts?.expiresIn ?? 0;
          return "https://r2.signed.example/download";
        }) as typeof import("@aws-sdk/s3-request-presigner").getSignedUrl,
      });
      expect(presigned).toBe("https://r2.signed.example/download");
      expect(capturedExpiry).toBe(3600);

      await deleteR2Object(keyA, { config: r2Config, client: mockClient });
      expect(sentCommands.some((c) => c instanceof DeleteObjectCommand)).toBe(true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds pure-ASCII Content-Disposition fallbacks and UTF-8 filename* for non-ASCII CJK/emoji titles", async () => {
    expect(toAsciiAttachmentFallback("【测试】中文视频 🎬.mp4")).toBe("cinepull_media.mp4");
    expect(toAsciiAttachmentFallback("日本語タイトル")).toBe("cinepull_media");
    expect(toAsciiAttachmentFallback('Hello "世界"!.webm')).toBe("Hello _!.webm");

    const cd = buildAttachmentContentDisposition("【测试】中文视频 🎬.mp4");
    expect(cd).toContain('filename="cinepull_media.mp4"');
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).not.toMatch(/[^\x20-\x7e]/);

    let capturedDisposition = "";
    const mockClient = { send: async () => ({}) } as unknown as S3Client;
    const r2Config = {
      accountId: "acct",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      bucket: "test-bucket",
      publicBaseUrl: "https://cdn.example.com",
    };

    await getR2PresignedUrl("jobs/cpj_aaaaaaaaaaaa/artifact.mp4", "【测试】中文视频 🎬.mp4", 300, {
      config: r2Config,
      client: mockClient,
      signUrlImpl: (async (_client, cmd) => {
        const getCmd = cmd as unknown as GetObjectCommand;
        capturedDisposition = getCmd.input.ResponseContentDisposition ?? "";
        return "https://r2.signed.example/unicode";
      }) as typeof import("@aws-sdk/s3-request-presigner").getSignedUrl,
    });

    expect(capturedDisposition).toContain('filename="cinepull_media.mp4"');
    expect(capturedDisposition).toContain("filename*=UTF-8''");
    expect(capturedDisposition).not.toMatch(/[^\x20-\x7e]/);
  });
});
