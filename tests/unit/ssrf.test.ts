import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SsrfBlockedError,
  assertSafeUrl,
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  pinnedNodeFetch,
  type DnsLookupAddress,
} from "@/lib/security/ssrf";

function makeLookup(mapping: Record<string, DnsLookupAddress[]>) {
  return async (hostname: string): Promise<DnsLookupAddress[]> => {
    const records = mapping[hostname];
    if (!records) {
      throw new Error(`ENOTFOUND ${hostname}`);
    }
    return records;
  };
}

function makeOkFetch(): typeof globalThis.fetch {
  return async () => new Response("ok", { status: 200 });
}

async function withLocalServer(
  handler: http.RequestListener,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("IPv4 / IPv6 CIDR blockers", () => {
  it("blocks all 12 special-use/private IPv4 CIDRs", () => {
    expect(isBlockedIpv4("0.0.0.0")).toBe(true);
    expect(isBlockedIpv4("10.0.0.1")).toBe(true);
    expect(isBlockedIpv4("100.64.0.1")).toBe(true);
    expect(isBlockedIpv4("100.127.255.254")).toBe(true);
    expect(isBlockedIpv4("127.0.0.1")).toBe(true);
    expect(isBlockedIpv4("169.254.169.254")).toBe(true);
    expect(isBlockedIpv4("172.16.0.1")).toBe(true);
    expect(isBlockedIpv4("172.31.255.254")).toBe(true);
    expect(isBlockedIpv4("192.0.0.1")).toBe(true);
    expect(isBlockedIpv4("192.0.2.10")).toBe(true);
    expect(isBlockedIpv4("192.168.1.1")).toBe(true);
    expect(isBlockedIpv4("198.18.0.1")).toBe(true);
    expect(isBlockedIpv4("224.0.0.1")).toBe(true);
    expect(isBlockedIpv4("240.0.0.1")).toBe(true);
    expect(isBlockedIpv4("255.255.255.255")).toBe(true);
  });

  it("allows public IPv4 addresses including exact CIDR boundaries", () => {
    expect(isBlockedIpv4("100.63.255.254")).toBe(false);
    expect(isBlockedIpv4("100.128.0.1")).toBe(false);
    expect(isBlockedIpv4("172.15.255.254")).toBe(false);
    expect(isBlockedIpv4("172.32.0.1")).toBe(false);
    expect(isBlockedIpv4("192.0.1.1")).toBe(false);
    expect(isBlockedIpv4("93.184.216.34")).toBe(false);
    expect(isBlockedIpv4("1.1.1.1")).toBe(false);
  });

  it("blocks all 7 special-use/private IPv6 CIDRs including ::ffff: hex & dotted and zone IDs", () => {
    expect(isBlockedIpv6("::")).toBe(true);
    expect(isBlockedIpv6("0:0:0:0:0:0:0:0")).toBe(true);
    expect(isBlockedIpv6("::1")).toBe(true);
    expect(isBlockedIpv6("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIpv6("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIpv6("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedIpv6("fc00::1")).toBe(true);
    expect(isBlockedIpv6("fd12:3456::1")).toBe(true);
    expect(isBlockedIpv6("fe80::1")).toBe(true);
    expect(isBlockedIpv6("febf::1")).toBe(true);
    expect(isBlockedIpv6("fe80::1%en0")).toBe(true);
    expect(isBlockedIpv6("ff02::1")).toBe(true);
    expect(isBlockedIpv6("100::1")).toBe(true);
  });

  it("allows public IPv6 addresses", () => {
    expect(isBlockedIpv6("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedIpv6("2001:4860:4860::8888")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
  });

  it("blocks IPv4-translated, NAT64, 6to4, Teredo, and benchmarking IPv6 transition CIDRs", async () => {
    expect(isBlockedIpv4("192.88.99.1")).toBe(true);
    for (const addr of [
      "::ffff:0:127.0.0.1",
      "::ffff:0:7f00:1",
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::10.0.0.1",
      "2002:7f00:0001::",
      "2002:a9fe:a9fe::",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
    ]) {
      expect(isBlockedIpv6(addr)).toBe(true);
      expect(isBlockedIp(addr)).toBe(true);
      await expect(assertSafeUrl(`http://[${addr}]/`)).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "BLOCKED_IP",
      });
    }
  });

  it("fails closed on malformed IPs", () => {
    expect(isBlockedIpv4("999.0.0.1")).toBe(true);
    expect(isBlockedIpv4("127.0.1")).toBe(true);
    expect(isBlockedIpv6("not-an-ip")).toBe(true);
    expect(isBlockedIp("invalid")).toBe(true);
  });
});

describe("assertSafeUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects non-HTTP(S) schemes and malformed URLs", async () => {
    for (const bad of [
      "file:///etc/passwd",
      "ftp://example.com/a",
      "gopher://127.0.0.1:70/",
      "not-a-url",
      "",
    ]) {
      await expect(assertSafeUrl(bad)).rejects.toBeInstanceOf(SsrfBlockedError);
    }
  });

  it("rejects credentials in URL (user:pass@)", async () => {
    await expect(
      assertSafeUrl("https://user:pass@example.com/video.mp4", {
        lookup: makeLookup({ "example.com": [{ address: "93.184.216.34", family: 4 }] }),
        fetch: makeOkFetch(),
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "CREDENTIALS_NOT_ALLOWED",
    });
  });

  it("rejects localhost, trailing-dot localhost., .local, and .internal hostnames", async () => {
    for (const hostUrl of [
      "http://localhost/video.mp4",
      "http://localhost./video.mp4",
      "http://sub.localhost/video.mp4",
      "http://printer.local/video.mp4",
      "http://metadata.internal/latest",
    ]) {
      await expect(assertSafeUrl(hostUrl)).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "BLOCKED_HOST",
      });
    }
  });

  it("rejects obfuscated loopback IP forms (decimal 2130706433, hex 0x7f000001)", async () => {
    await expect(assertSafeUrl("http://2130706433/")).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_IP",
    });
    await expect(assertSafeUrl("http://0x7f000001/")).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_IP",
    });
  });

  it("rejects metadata IP 169.254.169.254, Tailscale 100.64.0.1, and mixed DNS records", async () => {
    await expect(assertSafeUrl("http://169.254.169.254/latest/meta-data/")).rejects.toMatchObject({
      reason: "BLOCKED_IP",
    });
    await expect(assertSafeUrl("http://100.64.0.1/")).rejects.toMatchObject({
      reason: "BLOCKED_IP",
    });
    await expect(
      assertSafeUrl("https://dual.example.com/v.mp4", {
        lookup: makeLookup({
          "dual.example.com": [
            { address: "93.184.216.34", family: 4 },
            { address: "10.0.0.1", family: 4 },
          ],
        }),
        fetch: makeOkFetch(),
      }),
    ).rejects.toMatchObject({ reason: "BLOCKED_IP" });
  });

  it("fails closed when DNS lookup fails or returns empty records", async () => {
    await expect(
      assertSafeUrl("https://missing.example.com/v.mp4", {
        lookup: makeLookup({}),
        fetch: makeOkFetch(),
      }),
    ).rejects.toMatchObject({ reason: "DNS_LOOKUP_FAILED" });

    await expect(
      assertSafeUrl("https://empty.example.com/v.mp4", {
        lookup: makeLookup({ "empty.example.com": [] }),
        fetch: makeOkFetch(),
      }),
    ).rejects.toMatchObject({ reason: "DNS_LOOKUP_FAILED" });
  });

  it("uses real node:http server to block 302 redirects to 169.254.169.254, 127.0.0.1, 100.64.0.1, and DNS-rebound private host", async () => {
    const srv = await withLocalServer((req, res) => {
      if (req.url === "/to-meta") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/to-loopback") {
        res.writeHead(302, { Location: "http://127.0.0.1:8080/admin" });
        res.end();
        return;
      }
      if (req.url === "/to-tailscale") {
        res.writeHead(302, { Location: "http://100.64.0.1/metrics" });
        res.end();
        return;
      }
      if (req.url === "/to-rebound") {
        res.writeHead(302, { Location: "https://rebound.cinepull-test.example/secret" });
        res.end();
        return;
      }
      if (req.url?.startsWith("/loop/")) {
        const step = Number.parseInt(req.url.slice(6), 10);
        res.writeHead(302, { Location: `/loop/${step + 1}` });
        res.end();
        return;
      }
      if (req.url === "/hop1") {
        res.writeHead(302, { Location: "https://hop2.cinepull-test.example/final.mp4" });
        res.end();
        return;
      }
      if (req.url === "/missing-location") {
        res.writeHead(302);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end("ok");
    });

    try {
      const lookup = makeLookup({
        "hop1.cinepull-test.example": [{ address: "93.184.216.34", family: 4 }],
        "hop2.cinepull-test.example": [{ address: "93.184.216.35", family: 4 }],
        "rebound.cinepull-test.example": [{ address: "10.0.0.42", family: 4 }],
      });

      const localFetch: typeof globalThis.fetch = (input, init) => {
        const raw =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const u = new URL(raw);
        if (
          u.hostname === "hop1.cinepull-test.example" ||
          u.hostname === "hop2.cinepull-test.example"
        ) {
          const rewritten = `http://127.0.0.1:${srv.port}${u.pathname}${u.search}`;
          return globalThis.fetch(rewritten, init);
        }
        return globalThis.fetch(input, init);
      };

      await expect(
        assertSafeUrl("https://hop1.cinepull-test.example/to-meta", { lookup, fetch: localFetch }),
      ).rejects.toMatchObject({ reason: "BLOCKED_IP" });

      await expect(
        assertSafeUrl("https://hop1.cinepull-test.example/to-loopback", {
          lookup,
          fetch: localFetch,
        }),
      ).rejects.toMatchObject({ reason: "BLOCKED_IP" });

      await expect(
        assertSafeUrl("https://hop1.cinepull-test.example/to-tailscale", {
          lookup,
          fetch: localFetch,
        }),
      ).rejects.toMatchObject({ reason: "BLOCKED_IP" });

      await expect(
        assertSafeUrl("https://hop1.cinepull-test.example/to-rebound", {
          lookup,
          fetch: localFetch,
        }),
      ).rejects.toMatchObject({ reason: "BLOCKED_IP" });

      await expect(
        assertSafeUrl("https://hop1.cinepull-test.example/loop/0", { lookup, fetch: localFetch }),
      ).rejects.toMatchObject({ reason: "TOO_MANY_REDIRECTS" });

      await expect(
        assertSafeUrl("https://hop1.cinepull-test.example/missing-location", {
          lookup,
          fetch: localFetch,
        }),
      ).rejects.toMatchObject({ reason: "INVALID_REDIRECT" });

      const valid = await assertSafeUrl("https://hop1.cinepull-test.example/hop1", {
        lookup,
        fetch: localFetch,
      });
      expect(valid).toEqual({
        canonicalUrl: "https://hop2.cinepull-test.example/final.mp4",
        resolvedIps: ["93.184.216.34", "93.184.216.35"],
        hops: 1,
        bypassExtractorProxy: false,
      });
    } finally {
      await srv.close();
    }
  });

  it("enforces SSRF_TEST_ALLOW_ORIGINS exact-origin contract in non-production and rejects everything else", async () => {
    const srv = await withLocalServer((req, res) => {
      if (req.url === "/same-origin-redir") {
        res.writeHead(302, { Location: "/fixture.mp4" });
        res.end();
        return;
      }
      if (req.url === "/escape-to-meta") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/escape-to-other-port") {
        const addr = srvPort + 1;
        res.writeHead(302, { Location: `http://127.0.0.1:${addr}/other` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end("fixture");
    });
    const srvPort = srv.port;

    try {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", `http://127.0.0.1:${srvPort}`);

      // Exact origin match succeeds with bypassExtractorProxy: true
      const direct = await assertSafeUrl(`http://127.0.0.1:${srvPort}/fixture.mp4`);
      expect(direct.canonicalUrl).toBe(`http://127.0.0.1:${srvPort}/fixture.mp4`);
      expect(direct.bypassExtractorProxy).toBe(true);
      expect(direct.hops).toBe(0);

      // Same-origin 302 redirect stays allowlisted
      const sameOriginRedir = await assertSafeUrl(`http://127.0.0.1:${srvPort}/same-origin-redir`);
      expect(sameOriginRedir.canonicalUrl).toBe(`http://127.0.0.1:${srvPort}/fixture.mp4`);
      expect(sameOriginRedir.bypassExtractorProxy).toBe(true);
      expect(sameOriginRedir.hops).toBe(1);

      // Credentials on allowlisted origin are still blocked
      await expect(
        assertSafeUrl(`http://user:pass@127.0.0.1:${srvPort}/fixture.mp4`),
      ).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "CREDENTIALS_NOT_ALLOWED",
      });

      // Non-allowlisted port, localhost, [::1], metadata, Tailscale are all still blocked
      await expect(
        assertSafeUrl(`http://127.0.0.1:${srvPort + 1}/fixture.mp4`),
      ).rejects.toMatchObject({ status: 403, code: "SSRF_BLOCKED", reason: "BLOCKED_IP" });

      await expect(assertSafeUrl(`http://localhost:${srvPort}/fixture.mp4`)).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "BLOCKED_HOST",
      });

      await expect(assertSafeUrl(`http://[::1]:${srvPort}/fixture.mp4`)).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "BLOCKED_IP",
      });

      await expect(assertSafeUrl("http://169.254.169.254/latest/meta-data/")).rejects.toMatchObject(
        { status: 403, code: "SSRF_BLOCKED", reason: "BLOCKED_IP" },
      );

      await expect(assertSafeUrl("http://100.64.0.1/")).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "BLOCKED_IP",
      });

      // Redirect from allowlisted origin to metadata or non-allowlisted port is blocked
      await expect(
        assertSafeUrl(`http://127.0.0.1:${srvPort}/escape-to-meta`),
      ).rejects.toMatchObject({ status: 403, code: "SSRF_BLOCKED", reason: "BLOCKED_IP" });

      await expect(
        assertSafeUrl(`http://127.0.0.1:${srvPort}/escape-to-other-port`),
      ).rejects.toMatchObject({ status: 403, code: "SSRF_BLOCKED", reason: "BLOCKED_IP" });

      // Ignored when NODE_ENV === "production"
      vi.stubEnv("NODE_ENV", "production");
      await expect(assertSafeUrl(`http://127.0.0.1:${srvPort}/fixture.mp4`)).rejects.toMatchObject({
        status: 403,
        code: "SSRF_BLOCKED",
        reason: "BLOCKED_IP",
      });
    } finally {
      await srv.close();
    }
  });

  it("pins resolved IP on the socket via pinnedNodeFetch without invoking unpinned globalThis.fetch", async () => {
    let seenHostHeader = "";
    const srv = await withLocalServer((req, res) => {
      seenHostHeader = req.headers.host ?? "";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });

    try {
      // 1. Direct pinnedNodeFetch connects to pinnedIp even for an unresolvable hostname, preserving Host header
      const pinnedRes = await pinnedNodeFetch(
        `http://rebind-pinned.invalid:${srv.port}/video.mp4`,
        {
          pinnedIp: "127.0.0.1",
        },
      );
      expect(pinnedRes.status).toBe(200);
      expect(await pinnedRes.text()).toBe("pinned-ok");
      expect(seenHostHeader).toBe(`rebind-pinned.invalid:${srv.port}`);

      // 2. Default assertSafeUrl (no options.fetch) routes through http.request with a pinned lookup to resolvedIps[0]
      const globalFetchSpy = vi.spyOn(globalThis, "fetch");
      const origHttpRequest = http.request.bind(http);
      const reqSpy = vi.spyOn(http, "request").mockImplementation(((
        opts: http.RequestOptions,
        cb?: (res: http.IncomingMessage) => void,
      ) => {
        expect(opts.hostname).toBe("rebind.example.com");
        expect(typeof opts.lookup).toBe("function");
        let pinnedAddr = "";
        (
          opts.lookup as (
            h: string,
            o: Record<string, unknown>,
            fn: (err: null, addr: string, fam: number) => void,
          ) => void
        )("rebind.example.com", {}, (_err, addr) => {
          pinnedAddr = addr;
        });
        expect(pinnedAddr).toBe("93.184.216.34");

        // Route the mocked request to our local HTTP server so response handling completes cleanly
        return origHttpRequest(
          {
            ...opts,
            hostname: "127.0.0.1",
            port: srv.port,
            lookup: undefined,
          },
          cb,
        );
      }) as typeof http.request);

      try {
        const safe = await assertSafeUrl("http://rebind.example.com/video.mp4", {
          lookup: makeLookup({
            "rebind.example.com": [{ address: "93.184.216.34", family: 4 }],
          }),
        });
        expect(safe.resolvedIps).toEqual(["93.184.216.34"]);
        expect(reqSpy).toHaveBeenCalledTimes(1);
        expect(globalFetchSpy).not.toHaveBeenCalled();
      } finally {
        reqSpy.mockRestore();
        globalFetchSpy.mockRestore();
      }
    } finally {
      await srv.close();
    }
  });

  it("rejects promptly on upstream TCP reset during gzip response and honors AbortSignal.timeout mid-body", async () => {
    const partialGzip = gzipSync(Buffer.from("hello cinepull gzip stream payload")).subarray(0, 14);
    const srv = await withLocalServer((req, res) => {
      if (req.url === "/gzip-reset") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        res.write(partialGzip);
        setTimeout(() => {
          res.socket?.resetAndDestroy();
        }, 25);
        return;
      }
      if (req.url === "/gzip-stall") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        res.write(partialGzip);
        // Intentionally leave socket open to verify AbortSignal.timeout aborts decompression cleanly
        return;
      }
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(gzipSync(Buffer.from("complete-gzip")));
    });

    try {
      // 1. Upstream TCP reset mid-gzip must reject promptly instead of hanging gunzip forever
      const t0 = Date.now();
      const resetRes = await pinnedNodeFetch(`http://rebind.invalid:${srv.port}/gzip-reset`, {
        pinnedIp: "127.0.0.1",
      });
      await expect(resetRes.text()).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(1500);

      // 2. AbortSignal.timeout mid-compressed-body must reject promptly past headers (settled = true)
      const t1 = Date.now();
      const stallRes = await pinnedNodeFetch(`http://rebind.invalid:${srv.port}/gzip-stall`, {
        pinnedIp: "127.0.0.1",
        signal: AbortSignal.timeout(200),
      });
      await expect(stallRes.text()).rejects.toThrow();
      expect(Date.now() - t1).toBeLessThan(1500);

      // 3. Normal complete gzip response still decodes intact
      const okRes = await pinnedNodeFetch(`http://rebind.invalid:${srv.port}/gzip-ok`, {
        pinnedIp: "127.0.0.1",
      });
      expect(await okRes.text()).toBe("complete-gzip");
    } finally {
      await srv.close();
    }
  });

  it("blocks custom SSRF_BLOCKED_HOSTS (exact & wildcard) and SSRF_BLOCKED_IPS (including via DNS)", async () => {
    vi.stubEnv("SSRF_BLOCKED_HOSTS", "firetable.tech,*.firetable.tech");
    vi.stubEnv("SSRF_BLOCKED_IPS", "203.0.113.10,198.51.100.7");

    await expect(assertSafeUrl("https://firetable.tech/")).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_HOST",
    });
    await expect(assertSafeUrl("https://ai.firetable.tech/api/health")).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_HOST",
    });
    await expect(assertSafeUrl("https://dl.firetable.tech/")).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_HOST",
    });
    await expect(assertSafeUrl("http://203.0.113.10/")).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_IP",
    });
    await expect(
      assertSafeUrl("https://alias.example.com/video.mp4", {
        lookup: makeLookup({
          "alias.example.com": [{ address: "203.0.113.10", family: 4 }],
        }),
        fetch: makeOkFetch(),
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "SSRF_BLOCKED",
      reason: "BLOCKED_IP",
    });

    vi.unstubAllEnvs();
  });

  it("handles large >20 KiB upstream HTTP response headers via pinnedNodeFetch", async () => {
    const bigHeader = "x".repeat(22 * 1024);
    const srv = await withLocalServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/plain",
        "x-large-csp": bigHeader,
      });
      res.end("ok-large-headers");
    });

    try {
      const res = await pinnedNodeFetch(`http://large-headers.invalid:${srv.port}/`, {
        pinnedIp: "127.0.0.1",
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok-large-headers");
    } finally {
      await srv.close();
    }
  });
});
