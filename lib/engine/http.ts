import {
  assertSafeUrl,
  fetchSafeUrl,
  SsrfBlockedError,
  type AssertSafeUrlOptions,
  type SafeUrlResult,
} from "@/lib/security/ssrf";

export interface SafeFetchOptions {
  method?: "GET" | "HEAD" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxHops?: number;
  signal?: AbortSignal;
  ssrfOpts?: AssertSafeUrlOptions;
}

export interface SafeFetchResponse {
  response: Response;
  safeUrl: SafeUrlResult;
}

export async function fetchSsrfSafe(
  rawUrl: string,
  opts: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const maxHops = opts.maxHops ?? 5;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  if (!opts.ssrfOpts?.fetch) {
    return fetchSafeUrl(rawUrl, {
      ...opts.ssrfOpts,
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      timeoutMs,
      maxHops,
      signal: opts.signal,
    });
  }

  const fetchFn = opts.ssrfOpts.fetch;
  let currentUrl = rawUrl;
  let lastSafe = await assertSafeUrl(currentUrl, {
    ...opts.ssrfOpts,
    maxHops,
    timeoutMs: Math.min(timeoutMs, 8000),
  });
  currentUrl = lastSafe.canonicalUrl;

  for (let hop = 0; hop <= maxHops; hop++) {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);
    const combinedSignal = AbortSignal.any(signals);

    const response = await fetchFn(currentUrl, {
      method: hop === 0 ? (opts.method ?? "GET") : "GET",
      redirect: "manual",
      signal: combinedSignal,
      headers: {
        "user-agent": "Cinepull/1.0",
        ...opts.headers,
      },
      body: hop === 0 ? opts.body : undefined,
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) {
        throw new SsrfBlockedError("INVALID_REDIRECT", "3xx response missing Location header");
      }
      if (hop >= maxHops) {
        throw new SsrfBlockedError("TOO_MANY_REDIRECTS", `Exceeded max redirect hops (${maxHops})`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      lastSafe = await assertSafeUrl(nextUrl, {
        ...opts.ssrfOpts,
        maxHops: maxHops - hop,
        timeoutMs: 8000,
      });
      currentUrl = lastSafe.canonicalUrl;
      continue;
    }

    return { response, safeUrl: lastSafe };
  }

  throw new SsrfBlockedError("TOO_MANY_REDIRECTS", `Exceeded max redirect hops (${maxHops})`);
}

export async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded max size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}
