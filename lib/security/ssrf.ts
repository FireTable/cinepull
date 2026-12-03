import type * as dns from "node:dns";
import { lookup as nodeLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { getServerConfig } from "@/lib/env";

export type SsrfBlockReason =
  | "INVALID_URL"
  | "INVALID_SCHEME"
  | "CREDENTIALS_NOT_ALLOWED"
  | "BLOCKED_HOST"
  | "BLOCKED_IP"
  | "DNS_LOOKUP_FAILED"
  | "TOO_MANY_REDIRECTS"
  | "INVALID_REDIRECT";

export class SsrfBlockedError extends Error {
  readonly status = 403 as const;
  readonly code = "SSRF_BLOCKED" as const;
  readonly reason: SsrfBlockReason;

  constructor(reason: SsrfBlockReason, message: string) {
    super(message);
    this.name = "SsrfBlockedError";
    this.reason = reason;
  }
}

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export interface AssertSafeUrlOptions {
  maxHops?: number;
  timeoutMs?: number;
  lookup?: (hostname: string, opts: { all: true }) => Promise<DnsLookupAddress[]>;
  fetch?: typeof globalThis.fetch;
}

export interface SafeUrlResult {
  canonicalUrl: string;
  resolvedIps: string[];
  hops: number;
  bypassExtractorProxy: boolean;
}

interface Ipv4Cidr {
  net: number;
  mask: number;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;

  let result = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result >>> 0;
}

function cidr4(a: number, b: number, c: number, d: number, prefix: number): Ipv4Cidr {
  const net = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { net: (net & mask) >>> 0, mask };
}

const BLOCKED_IPV4_CIDRS: readonly Ipv4Cidr[] = [
  cidr4(0, 0, 0, 0, 8),
  cidr4(10, 0, 0, 0, 8),
  cidr4(100, 64, 0, 0, 10),
  cidr4(127, 0, 0, 0, 8),
  cidr4(169, 254, 0, 0, 16),
  cidr4(172, 16, 0, 0, 12),
  cidr4(192, 0, 0, 0, 24),
  cidr4(192, 0, 2, 0, 24),
  cidr4(192, 88, 99, 0, 24),
  cidr4(192, 168, 0, 0, 16),
  cidr4(198, 18, 0, 0, 15),
  cidr4(224, 0, 0, 0, 4),
  cidr4(240, 0, 0, 0, 4),
];

export function isBlockedIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  for (const { net, mask } of BLOCKED_IPV4_CIDRS) {
    if ((ipInt & mask) >>> 0 === net) return true;
  }
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr) return null;

  if (addr.includes(".")) {
    const lastColon = addr.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4Str = addr.slice(lastColon + 1);
    const v4Int = ipv4ToInt(v4Str);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseWords = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const words: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      words.push(Number.parseInt(token, 16));
    }
    return words;
  };

  if (doubleColonParts.length === 1) {
    const words = parseWords(doubleColonParts[0]);
    if (!words || words.length !== 8) return null;
    return words;
  }

  const left = parseWords(doubleColonParts[0]);
  const right = parseWords(doubleColonParts[1]);
  if (!left || !right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function ipv6ToBigInt(ip: string): bigint | null {
  const words = expandIpv6Groups(ip);
  if (!words) return null;
  let value = 0n;
  for (const word of words) {
    value = (value << 16n) | BigInt(word);
  }
  return value;
}

export function isBlockedIpv6(ip: string): boolean {
  const value = ipv6ToBigInt(ip);
  if (value === null) return true;

  // ::/128 (unspecified) and ::1/128 (loopback) and deprecated ::/96 IPv4-compatible
  if (value >> 32n === 0n) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (value >> 32n === 0xffffn) return true;

  // ::ffff:0:0:0/96 (IPv4-translated addresses, RFC 2765)
  if (value >> 32n === 0xffff0000n) return true;

  // 64:ff9b::/96 (NAT64 Well-Known Prefix, RFC 6052)
  if (value >> 32n === 0x0064ff9b0000000000000000n) return true;

  // 64:ff9b:1::/48 (NAT64 Local-Use Prefix, RFC 8215)
  if (value >> 80n === 0x0064ff9b0001n) return true;

  // 2002::/16 (6to4 tunneling, RFC 3056)
  if (value >> 112n === 0x2002n) return true;

  // 2001::/32 (Teredo tunneling, RFC 4380)
  if (value >> 96n === 0x20010000n) return true;

  // 2001:2::/48 (Benchmarking, RFC 5180)
  if (value >> 80n === 0x200100020000n) return true;

  // 100::/64 (Discard-Only)
  if (value >> 64n === 0x0100n << 48n) return true;

  // fc00::/7 (Unique Local Addresses fc00:: - fdff::)
  if (value >> 121n === 0x7en) return true;

  // fe80::/10 (Link-Local fe80:: - febf::)
  if (value >> 118n === 0x3fan) return true;

  // ff00::/8 (Multicast)
  if (value >> 120n === 0xffn) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.trim();
  const bare = clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean;
  const zoneStripped = bare.split("%")[0] ?? bare;
  const normalized = zoneStripped.toLowerCase();

  const customBlockedIps = getServerConfig().ssrfBlockedIps;
  if (customBlockedIps.includes(normalized)) {
    return true;
  }

  const ipVersion = isIP(zoneStripped);
  if (ipVersion === 4) return isBlockedIpv4(zoneStripped);
  if (ipVersion === 6) return isBlockedIpv6(bare);

  // Also check bare IPv6 with zone ID if Node's isIP returned 0
  if (bare.includes(":")) return isBlockedIpv6(bare);
  if (bare.includes(".")) return isBlockedIpv4(bare);

  return true;
}

function stripHostBracketsAndTrailingDot(hostname: string): string {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function isBlockedHostname(hostBare: string): boolean {
  if (!hostBare) return true;
  if (hostBare === "localhost") return true;
  if (hostBare.endsWith(".localhost")) return true;
  if (hostBare.endsWith(".local")) return true;
  if (hostBare.endsWith(".internal")) return true;

  for (const rawRule of getServerConfig().ssrfBlockedHosts) {
    const rule = stripHostBracketsAndTrailingDot(rawRule);
    if (!rule) continue;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(2);
      if (suffix && (hostBare === suffix || hostBare.endsWith(`.${suffix}`))) {
        return true;
      }
    } else if (rule.startsWith(".")) {
      const suffix = rule.slice(1);
      if (suffix && (hostBare === suffix || hostBare.endsWith(`.${suffix}`))) {
        return true;
      }
    } else if (hostBare === rule) {
      return true;
    }
  }

  return false;
}

async function validateHopHost(
  url: URL,
  lookupFn: (hostname: string, opts: { all: true }) => Promise<DnsLookupAddress[]>,
  testAllowedOrigins: ReadonlySet<string>,
): Promise<{ ips: string[]; allowlisted: boolean }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfBlockedError("INVALID_SCHEME", `Unsupported URL scheme: ${url.protocol}`);
  }

  if (url.username !== "" || url.password !== "") {
    throw new SsrfBlockedError("CREDENTIALS_NOT_ALLOWED", "URL credentials are not allowed");
  }

  const hostBare = stripHostBracketsAndTrailingDot(url.hostname);

  if (testAllowedOrigins.has(url.origin)) {
    const ipType = isIP(hostBare.split("%")[0] ?? hostBare);
    return {
      ips: ipType !== 0 ? [hostBare] : [],
      allowlisted: true,
    };
  }

  if (isBlockedHostname(hostBare)) {
    throw new SsrfBlockedError("BLOCKED_HOST", `Blocked hostname: ${hostBare}`);
  }

  const ipType = isIP(hostBare.split("%")[0] ?? hostBare);
  if (ipType === 4 || ipType === 6) {
    if (isBlockedIp(hostBare)) {
      throw new SsrfBlockedError("BLOCKED_IP", `Blocked IP address: ${hostBare}`);
    }
    return { ips: [hostBare], allowlisted: false };
  }

  let records: DnsLookupAddress[];
  try {
    records = await lookupFn(hostBare, { all: true });
  } catch (err) {
    throw new SsrfBlockedError(
      "DNS_LOOKUP_FAILED",
      `DNS lookup failed for ${hostBare}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfBlockedError("DNS_LOOKUP_FAILED", `DNS returned no records for ${hostBare}`);
  }

  const ips: string[] = [];
  for (const record of records) {
    if (!record || typeof record.address !== "string" || isBlockedIp(record.address)) {
      throw new SsrfBlockedError(
        "BLOCKED_IP",
        `DNS for ${hostBare} resolved to blocked IP: ${record?.address ?? "unknown"}`,
      );
    }
    ips.push(record.address);
  }

  return { ips, allowlisted: false };
}

type LookupCallbackSingle = (
  err: NodeJS.ErrnoException | null,
  address: string,
  family: number,
) => void;
type LookupCallbackAll = (
  err: NodeJS.ErrnoException | null,
  addresses: dns.LookupAddress[],
) => void;

export function buildPinnedLookup(
  pinnedIp: string | undefined,
): http.RequestOptions["lookup"] | undefined {
  if (!pinnedIp) return undefined;
  const family = isIP(pinnedIp) === 6 ? 6 : 4;
  return ((
    _hostname: string,
    lookupOpts: dns.LookupOptions | LookupCallbackSingle,
    cb?: LookupCallbackSingle | LookupCallbackAll,
  ) => {
    if (typeof lookupOpts === "function") {
      lookupOpts(null, pinnedIp, family);
      return;
    }
    if (!cb) return;
    if (lookupOpts.all) {
      (cb as LookupCallbackAll)(null, [{ address: pinnedIp, family }]);
    } else {
      (cb as LookupCallbackSingle)(null, pinnedIp, family);
    }
  }) as http.RequestOptions["lookup"];
}

export async function pinnedNodeFetch(
  targetUrl: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    pinnedIp?: string;
  } = {},
): Promise<Response> {
  const parsed = new URL(targetUrl);
  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;
  const hostBare = stripHostBracketsAndTrailingDot(parsed.hostname);
  const pinnedIp = init.pinnedIp;
  const usePinnedLookup =
    pinnedIp && isIP(hostBare) === 0 ? buildPinnedLookup(pinnedIp) : undefined;
  const method = (init.method ?? "GET").toUpperCase();
  const bodyBuf = init.body !== undefined ? Buffer.from(init.body, "utf8") : undefined;

  const outHeaders: Record<string, string> = {
    "user-agent": "Cinepull/1.0",
    "accept-encoding": "identity",
  };
  if (init.headers) {
    for (const [k, v] of Object.entries(init.headers)) {
      outHeaders[k.toLowerCase()] = v;
    }
  }
  if (bodyBuf !== undefined && !outHeaders["content-length"]) {
    outHeaders["content-length"] = String(bodyBuf.byteLength);
  }
  if (!outHeaders.host) {
    outHeaders.host = parsed.host;
  }

  return await new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(
        init.signal.reason instanceof Error ? init.signal.reason : new Error("Request aborted"),
      );
      return;
    }

    let settled = false;
    let cleanupCalled = false;
    let resEnded = false;
    let streamFinished = false;
    let activeRes: http.IncomingMessage | null = null;
    let activeDecompressor:
      | (NodeJS.ReadWriteStream & { destroy: (err?: Error) => unknown })
      | null = null;
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;

    let req: http.ClientRequest;

    const cleanupAbort = () => {
      if (cleanupCalled) return;
      cleanupCalled = true;
      init.signal?.removeEventListener("abort", onAbort);
    };

    const destroyAll = (reason?: Error) => {
      cleanupAbort();
      const err = reason ?? new Error("Request aborted");
      if (
        activeDecompressor &&
        !("destroyed" in activeDecompressor && activeDecompressor.destroyed)
      ) {
        activeDecompressor.destroy(err);
      }
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy(err);
      }
      if (!req.destroyed) {
        req.destroy(err);
      }
      if (activeController && !streamFinished) {
        streamFinished = true;
        try {
          activeController.error(err);
        } catch {
          // Ignore
        }
      }
    };

    const onAbort = () => {
      const reason =
        init.signal?.reason instanceof Error ? init.signal.reason : new Error("Request aborted");
      destroyAll(reason);
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };

    req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: hostBare,
        port: parsed.port ? Number.parseInt(parsed.port, 10) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: outHeaders,
        agent: false,
        lookup: usePinnedLookup,
        maxHeaderSize: 65_536,
      },
      (res) => {
        activeRes = res;
        res.once("end", () => {
          resEnded = true;
        });

        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }

        const status = res.statusCode ?? 502;
        const hasNoBody = method === "HEAD" || status === 204 || status === 205 || status === 304;

        if (hasNoBody) {
          res.resume();
          cleanupAbort();
          settled = true;
          resolve(new Response(null, { status, headers: respHeaders }));
          return;
        }

        const encoding = (res.headers["content-encoding"] ?? "").trim().toLowerCase();
        let streamSource: NodeJS.ReadableStream = res;
        if (encoding === "gzip" || encoding === "deflate" || encoding === "br") {
          const decompressor =
            encoding === "gzip"
              ? createGunzip()
              : encoding === "deflate"
                ? createInflate()
                : createBrotliDecompress();
          activeDecompressor = decompressor;
          streamSource = res.pipe(decompressor);
          respHeaders.delete("content-encoding");
          respHeaders.delete("content-length");
          res.on("error", (err) => {
            const errorObj = err instanceof Error ? err : new Error(String(err));
            if (!decompressor.destroyed) {
              decompressor.destroy(errorObj);
            }
          });
          res.on("close", () => {
            if (!resEnded && !decompressor.destroyed) {
              decompressor.destroy(new Error("Upstream response closed prematurely"));
            }
          });
        } else {
          res.on("close", () => {
            if (!resEnded && !streamFinished) {
              destroyAll(new Error("Upstream response closed prematurely"));
            }
          });
        }

        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              activeController = controller;
              streamSource.on("data", (chunk: Buffer | string) => {
                try {
                  const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                  controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
                  if ((controller.desiredSize ?? 0) <= 0) {
                    streamSource.pause();
                  }
                } catch {
                  destroyAll(new Error("Stream enqueue failed"));
                }
              });
              streamSource.on("end", () => {
                if (!streamFinished) {
                  streamFinished = true;
                  cleanupAbort();
                  try {
                    controller.close();
                  } catch {
                    // Ignore
                  }
                }
              });
              streamSource.on("error", (err) => {
                const errorObj = err instanceof Error ? err : new Error(String(err));
                destroyAll(errorObj);
              });
            },
            pull() {
              streamSource.resume();
            },
            cancel(reason) {
              streamFinished = true;
              destroyAll(reason instanceof Error ? reason : new Error("Stream cancelled"));
            },
          },
          { highWaterMark: 1 },
        );

        settled = true;
        resolve(new Response(body, { status, headers: respHeaders }));
      },
    );

    init.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      destroyAll(errorObj);
      if (!settled) {
        settled = true;
        reject(errorObj);
      }
    });

    if (bodyBuf !== undefined) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export interface FetchSafeUrlOptions extends AssertSafeUrlOptions {
  method?: "GET" | "HEAD" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export async function fetchSafeUrl(
  rawUrl: string,
  options: FetchSafeUrlOptions = {},
): Promise<{ response: Response; safeUrl: SafeUrlResult }> {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new SsrfBlockedError("INVALID_URL", "URL must be a non-empty string");
  }

  let currentUrl: URL;
  try {
    currentUrl = new URL(rawUrl.trim());
  } catch {
    throw new SsrfBlockedError("INVALID_URL", "Malformed URL");
  }

  const maxHops = options.maxHops ?? 5;
  const timeoutMs = options.timeoutMs ?? 8000;
  const lookupFn = options.lookup ?? nodeLookup;
  const customFetch = options.fetch;
  const testAllowedOrigins = new Set(getServerConfig().ssrfTestAllowOrigins);

  const allResolvedIps: string[] = [];
  let hops = 0;

  while (true) {
    const { ips, allowlisted } = await validateHopHost(currentUrl, lookupFn, testAllowedOrigins);
    for (const ip of ips) {
      if (!allResolvedIps.includes(ip)) allResolvedIps.push(ip);
    }

    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (options.signal) signals.push(options.signal);
    const combinedSignal = AbortSignal.any(signals);
    const headers: Record<string, string> = {
      "user-agent": "Cinepull/1.0",
      ...options.headers,
    };
    const hopMethod = hops === 0 ? (options.method ?? "GET") : "GET";
    const hopBody = hops === 0 ? options.body : undefined;

    let response: Response;
    if (customFetch) {
      response = await customFetch(currentUrl.toString(), {
        method: hopMethod,
        redirect: "manual",
        signal: combinedSignal,
        headers,
        body: hopBody,
      });
    } else if (allowlisted) {
      response = await globalThis.fetch(currentUrl.toString(), {
        method: hopMethod,
        redirect: "manual",
        signal: combinedSignal,
        headers,
        body: hopBody,
      });
    } else {
      response = await pinnedNodeFetch(currentUrl.toString(), {
        method: hopMethod,
        signal: combinedSignal,
        headers,
        body: hopBody,
        pinnedIp: ips[0],
      });
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) {
        throw new SsrfBlockedError("INVALID_REDIRECT", "3xx response missing Location header");
      }
      if (hops >= maxHops) {
        throw new SsrfBlockedError("TOO_MANY_REDIRECTS", `Exceeded max redirect hops (${maxHops})`);
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new SsrfBlockedError("INVALID_REDIRECT", "Invalid redirect Location URL");
      }

      currentUrl = nextUrl;
      hops += 1;
      continue;
    }

    return {
      response,
      safeUrl: {
        canonicalUrl: currentUrl.toString(),
        resolvedIps: allResolvedIps,
        hops,
        bypassExtractorProxy: allowlisted,
      },
    };
  }
}

export async function assertSafeUrl(
  rawUrl: string,
  options: AssertSafeUrlOptions = {},
): Promise<SafeUrlResult> {
  const { response, safeUrl } = await fetchSafeUrl(rawUrl, {
    ...options,
    method: "GET",
  });
  await response.body?.cancel().catch(() => {});
  return safeUrl;
}
