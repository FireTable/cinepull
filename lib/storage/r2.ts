import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { getR2Config, type R2Config } from "@/lib/env";

export class R2ConfigError extends Error {
  readonly code = "R2_NOT_CONFIGURED" as const;
  readonly status = 500 as const;

  constructor(message = "Cloudflare R2 credentials are not configured") {
    super(message);
    this.name = "R2ConfigError";
  }
}

export interface R2ClientOptions {
  config?: R2Config;
  client?: S3Client;
  signUrlImpl?: typeof getSignedUrl;
}

function resolveR2(opts?: R2ClientOptions): { config: R2Config; client: S3Client } {
  const config = opts?.config ?? getR2Config();
  if (!config) {
    throw new R2ConfigError();
  }
  if (opts?.client) {
    return { config, client: opts.client };
  }
  const endpoint = config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`;
  const client = new S3Client({
    region: "auto",
    endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    forcePathStyle: Boolean(config.endpoint),
  });
  return { config, client };
}

function encodeCopySource(bucket: string, key: string): string {
  const encodedKey = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${bucket}/${encodedKey}`;
}

export function sanitizeHeaderFilename(name: string | null | undefined): string {
  const raw = (name ?? "cinepull_media").replace(/[\r\n\0"/\\;]/g, "_");
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += raw[i];
    }
  }
  return cleaned.trim() || "cinepull_media";
}

export function toAsciiAttachmentFallback(name: string | null | undefined): string {
  const safe = sanitizeHeaderFilename(name);
  const dotIdx = safe.lastIndexOf(".");
  const hasExt = dotIdx > 0 && dotIdx < safe.length - 1;
  const rawStem = hasExt ? safe.slice(0, dotIdx) : safe;
  const rawExt = hasExt ? safe.slice(dotIdx) : "";

  const cleanStem = rawStem
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["/\\;]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_\s.]+|[_\s.]+$/g, "");

  const cleanExt = rawExt.replace(/[^\x21-\x7e]/g, "").replace(/["/\\;]/g, "");

  const stem = cleanStem && cleanStem !== "." && cleanStem !== ".." ? cleanStem : "cinepull_media";
  return cleanExt.length > 1 ? `${stem}${cleanExt}` : stem;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildAttachmentContentDisposition(name: string | null | undefined): string {
  const utf8Name = sanitizeHeaderFilename(name);
  const asciiName = toAsciiAttachmentFallback(utf8Name);
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeRfc5987(utf8Name)}`;
}

export async function uploadFileToR2(
  localFilePath: string,
  r2Key: string,
  contentType: string,
  opts?: R2ClientOptions,
): Promise<{ sizeBytes: number }> {
  const { config, client } = resolveR2(opts);
  const fileStat = await stat(localFilePath);
  const stream = createReadStream(localFilePath);

  await client.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: r2Key,
      Body: stream,
      ContentLength: fileStat.size,
      ContentType: contentType,
    }),
  );

  return { sizeBytes: fileStat.size };
}

export async function headR2Object(r2Key: string, opts?: R2ClientOptions): Promise<boolean> {
  const { config, client } = resolveR2(opts);
  try {
    await client.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: r2Key,
      }),
    );
    return true;
  } catch (err) {
    const meta = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (meta?.name === "NotFound" || meta?.$metadata?.httpStatusCode === 404) {
      return false;
    }
    throw err;
  }
}

export async function copyR2Object(
  sourceKey: string,
  destKey: string,
  opts?: R2ClientOptions,
): Promise<void> {
  const { config, client } = resolveR2(opts);
  await client.send(
    new CopyObjectCommand({
      Bucket: config.bucket,
      CopySource: encodeCopySource(config.bucket, sourceKey),
      Key: destKey,
    }),
  );
}

export async function deleteR2Object(r2Key: string, opts?: R2ClientOptions): Promise<void> {
  const { config, client } = resolveR2(opts);
  try {
    await client.send(
      new DeleteObjectCommand({
        Bucket: config.bucket,
        Key: r2Key,
      }),
    );
  } catch (err) {
    const meta = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (meta?.name === "NotFound" || meta?.$metadata?.httpStatusCode === 404) {
      return;
    }
    throw err;
  }
}

export async function getR2PresignedUrl(
  r2Key: string,
  fileName: string,
  expiresInSeconds: number,
  opts?: R2ClientOptions,
): Promise<string> {
  const { config, client } = resolveR2(opts);
  const signFn = opts?.signUrlImpl ?? getSignedUrl;
  const clampedExpiry = Math.max(1, Math.min(Math.floor(expiresInSeconds), 3600));
  const contentDisposition = buildAttachmentContentDisposition(fileName);

  return signFn(
    client,
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: r2Key,
      ResponseContentDisposition: contentDisposition,
    }),
    { expiresIn: clampedExpiry },
  );
}
