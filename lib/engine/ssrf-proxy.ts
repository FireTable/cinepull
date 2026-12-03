import type * as dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net, { isIP } from "node:net";
import type { Duplex } from "node:stream";

import {
  assertSafeUrl,
  SsrfBlockedError,
  type AssertSafeUrlOptions,
  type SafeUrlResult,
} from "@/lib/security/ssrf";

export interface SsrfProxyHandle {
  url: string;
  readonly blockedError: SsrfBlockedError | null;
  close: () => Promise<void>;
}

const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

type LookupCallbackSingle = (
  err: NodeJS.ErrnoException | null,
  address: string,
  family: number,
) => void;
type LookupCallbackAll = (
  err: NodeJS.ErrnoException | null,
  addresses: dns.LookupAddress[],
) => void;

function buildPinnedLookup(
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

async function validateSingleHopUrl(
  rawUrl: string,
  opts?: AssertSafeUrlOptions,
): Promise<SafeUrlResult> {
  return assertSafeUrl(rawUrl, {
    ...opts,
    maxHops: 0,
    fetch: async () => new Response(null, { status: 200 }),
  });
}

function stripHopByHopHeaders(
  headers: http.IncomingHttpHeaders,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (val === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    out[key] = val;
  }
  return out;
}

function stripHostnameBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export async function startSsrfProxy(ssrfOpts?: AssertSafeUrlOptions): Promise<SsrfProxyHandle> {
  let firstBlockedError: SsrfBlockedError | null = null;
  const activeSockets = new Set<Duplex>();

  const recordBlocked = (err: SsrfBlockedError) => {
    if (!firstBlockedError) {
      firstBlockedError = err;
    }
  };

  const server = http.createServer({ maxHeaderSize: 65_536 }, (req, res) => {
    void (async () => {
      const rawUrl = req.url ?? "";
      let targetUrlObj: URL;
      try {
        if (!/^https?:\/\//i.test(rawUrl)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: "BAD_PROXY_REQUEST", message: "Expected absolute URL" },
            }),
          );
          return;
        }
        targetUrlObj = new URL(rawUrl);
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { code: "BAD_PROXY_REQUEST", message: "Malformed target URL" } }),
        );
        return;
      }

      let safe: SafeUrlResult;
      try {
        safe = await validateSingleHopUrl(targetUrlObj.toString(), ssrfOpts);
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          recordBlocked(err);
          res.writeHead(403, {
            "content-type": "application/json",
            "x-cinepull-error": err.code,
          });
          res.end(JSON.stringify({ error: { code: err.code, message: err.message } }));
          return;
        }
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "PROXY_ERROR",
              message: err instanceof Error ? err.message : "Proxy validation failed",
            },
          }),
        );
        return;
      }

      const outHeaders = stripHopByHopHeaders(req.headers);
      outHeaders.host = targetUrlObj.host;
      outHeaders.connection = "close";

      const isHttps = targetUrlObj.protocol === "https:";
      const transport = isHttps ? https : http;
      const pinnedIp = safe.resolvedIps[0];
      const hostBare = stripHostnameBrackets(targetUrlObj.hostname);
      const usePinnedLookup =
        pinnedIp && isIP(hostBare) === 0 ? buildPinnedLookup(pinnedIp) : undefined;

      const upstreamReq = transport.request(
        {
          protocol: targetUrlObj.protocol,
          hostname: hostBare,
          port: targetUrlObj.port ? Number.parseInt(targetUrlObj.port, 10) : isHttps ? 443 : 80,
          path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
          method: req.method ?? "GET",
          headers: outHeaders,
          agent: false,
          lookup: usePinnedLookup,
          timeout: 30_000,
          maxHeaderSize: 65_536,
        },
        (upstreamRes) => {
          upstreamRes.on("error", () => {
            if (!res.destroyed) res.destroy();
          });

          const status = upstreamRes.statusCode ?? 502;
          if (!REDIRECT_STATUS_CODES.has(status)) {
            const respHeaders = stripHopByHopHeaders(upstreamRes.headers);
            respHeaders.connection = "close";
            if (!res.headersSent) {
              res.writeHead(status, respHeaders);
            }
            upstreamRes.pipe(res);
            return;
          }

          void (async () => {
            const location = upstreamRes.headers.location;
            if (!location) {
              const invalidErr = new SsrfBlockedError(
                "INVALID_REDIRECT",
                "3xx response missing Location header",
              );
              recordBlocked(invalidErr);
              upstreamRes.destroy();
              if (!res.headersSent) {
                res.writeHead(403, {
                  "content-type": "application/json",
                  "x-cinepull-error": invalidErr.code,
                });
                res.end(
                  JSON.stringify({
                    error: { code: invalidErr.code, message: invalidErr.message },
                  }),
                );
              }
              return;
            }

            try {
              const nextUrl = new URL(location, targetUrlObj).toString();
              await validateSingleHopUrl(nextUrl, ssrfOpts);
            } catch (err) {
              const ssrfErr =
                err instanceof SsrfBlockedError
                  ? err
                  : new SsrfBlockedError("INVALID_REDIRECT", "Invalid redirect Location URL");
              recordBlocked(ssrfErr);
              upstreamRes.destroy();
              if (!res.headersSent) {
                res.writeHead(403, {
                  "content-type": "application/json",
                  "x-cinepull-error": ssrfErr.code,
                });
                res.end(
                  JSON.stringify({ error: { code: ssrfErr.code, message: ssrfErr.message } }),
                );
              }
              return;
            }

            const respHeaders = stripHopByHopHeaders(upstreamRes.headers);
            respHeaders.connection = "close";
            if (!res.headersSent) {
              res.writeHead(status, respHeaders);
            }
            upstreamRes.pipe(res);
          })();
        },
      );

      upstreamReq.on("timeout", () => {
        upstreamReq.destroy(new Error("Upstream request timed out"));
      });

      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "UPSTREAM_ERROR", message: err.message } }));
        } else {
          res.destroy();
        }
      });

      req.on("aborted", () => {
        upstreamReq.destroy();
      });

      res.on("close", () => {
        if (!res.writableFinished) {
          upstreamReq.destroy();
        }
      });

      if (req.method === "GET" || req.method === "HEAD") {
        req.resume();
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
      }
    })();
  });

  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  });

  server.on("connect", (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.once("close", () => activeSockets.delete(clientSocket));

    void (async () => {
      const authority = (req.url ?? "").trim();
      let parsed: URL;
      let port: number;
      try {
        if (!authority || authority.includes("/") || authority.includes("@")) {
          throw new Error("Invalid CONNECT authority");
        }
        parsed = new URL(`https://${authority}`);
        port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
        if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error("Invalid CONNECT port");
        }
      } catch {
        clientSocket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
        return;
      }

      let safe: SafeUrlResult;
      try {
        safe = await validateSingleHopUrl(`https://${parsed.host}`, ssrfOpts);
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          recordBlocked(err);
          clientSocket.write(
            `HTTP/1.1 403 Forbidden\r\nX-Cinepull-Error: ${err.code}\r\nConnection: close\r\n\r\n`,
          );
          clientSocket.destroy();
          return;
        }
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
        return;
      }

      const hostBare = stripHostnameBrackets(parsed.hostname);
      const connectHost = safe.resolvedIps[0] ?? hostBare;
      const upstreamSocket = net.connect({ host: connectHost, port });
      activeSockets.add(upstreamSocket);
      upstreamSocket.once("close", () => activeSockets.delete(upstreamSocket));

      const closeBoth = () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      upstreamSocket.once("connect", () => {
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });

      upstreamSocket.on("error", closeBoth);
      clientSocket.on("error", closeBoth);
      upstreamSocket.once("close", () => {
        if (!clientSocket.destroyed) clientSocket.end();
      });
      clientSocket.once("close", () => {
        if (!upstreamSocket.destroyed) upstreamSocket.end();
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind SSRF proxy on loopback address");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    get blockedError() {
      return firstBlockedError;
    },
    close: async () => {
      for (const sock of activeSockets) {
        if (!sock.destroyed) sock.destroy();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export async function withSsrfProxy<T>(
  fn: (proxy: SsrfProxyHandle) => Promise<T>,
  ssrfOpts?: AssertSafeUrlOptions,
): Promise<T> {
  const proxy = await startSsrfProxy(ssrfOpts);
  try {
    return await fn(proxy);
  } finally {
    await proxy.close();
  }
}
