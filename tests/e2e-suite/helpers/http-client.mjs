import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

function parseSetCookieHeader(rawHeader) {
  const parts = String(rawHeader).split(";");
  const first = parts[0] || "";
  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) return null;

  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();

  let remove = false;
  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i].trim().toLowerCase();
    if (attr.startsWith("max-age=")) {
      const age = Number.parseInt(attr.slice("max-age=".length), 10);
      if (Number.isFinite(age) && age <= 0) {
        remove = true;
      }
    } else if (attr.startsWith("expires=")) {
      const ts = Date.parse(parts[i].trim().slice("expires=".length));
      if (Number.isFinite(ts) && ts <= Date.now()) {
        remove = true;
      }
    }
  }

  if (value === "" && remove) {
    return { name, remove: true };
  }
  return { name, value, remove };
}

function getSetCookieHeaders(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function") {
    headers.forEach((val, key) => {
      out[key.toLowerCase()] = val;
    });
    return out;
  }
  for (const [key, val] of Object.entries(headers)) {
    out[key.toLowerCase()] = Array.isArray(val) ? val.join(", ") : String(val);
  }
  return out;
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let id;
  let event = "message";
  const dataLines = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }

  if (dataLines.length === 0 && id === undefined && event === "message") {
    return null;
  }

  const raw = dataLines.join("\n");
  let data = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // Leave as raw string when payload is not JSON.
  }

  return { id, event, data, raw };
}

export function createHttpClient({
  baseUrl,
  bearerToken: defaultBearerToken,
  jobToken: defaultJobToken,
  defaultHeaders = {},
} = {}) {
  const cleanBase = baseUrl ? String(baseUrl).replace(/\/+$/, "") : "";
  const cookieJar = new Map();

  function resolveUrl(pathOrUrl) {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      return pathOrUrl;
    }
    if (!cleanBase) {
      throw new Error(`Relative URL "${pathOrUrl}" passed without baseUrl.`);
    }
    const suffix = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
    return `${cleanBase}${suffix}`;
  }

  function applyCookies(headers) {
    if (cookieJar.size === 0) return;
    const serialized = Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    if (serialized) {
      headers.cookie = headers.cookie ? `${headers.cookie}; ${serialized}` : serialized;
    }
  }

  function storeResponseCookies(headers) {
    for (const raw of getSetCookieHeaders(headers)) {
      const parsed = parseSetCookieHeader(raw);
      if (!parsed) continue;
      if (parsed.remove) {
        cookieJar.delete(parsed.name);
      } else {
        cookieJar.set(parsed.name, parsed.value);
      }
    }
  }

  function buildHeaders(opts = {}) {
    const merged = {};
    for (const [k, v] of Object.entries(defaultHeaders)) {
      if (v !== undefined && v !== null) merged[k.toLowerCase()] = String(v);
    }
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (v !== undefined && v !== null) merged[k.toLowerCase()] = String(v);
    }

    const token = opts.bearerToken !== undefined ? opts.bearerToken : defaultBearerToken;
    if (token && !merged.authorization) {
      merged.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
    }

    const jToken = opts.jobToken !== undefined ? opts.jobToken : defaultJobToken;
    if (jToken && !merged["x-cinepull-job-token"]) {
      merged["x-cinepull-job-token"] = jToken;
    }

    if (!opts.omitCookies) {
      applyCookies(merged);
    }
    return merged;
  }

  async function request(pathOrUrl, opts = {}) {
    const url = resolveUrl(pathOrUrl);
    const method = (opts.method || "GET").toUpperCase();
    const headers = buildHeaders(opts);

    let body = opts.body;
    if (
      body !== undefined &&
      body !== null &&
      typeof body === "object" &&
      !(body instanceof Buffer) &&
      !(body instanceof Uint8Array) &&
      !(body instanceof URLSearchParams) &&
      !(typeof FormData !== "undefined" && body instanceof FormData)
    ) {
      if (!headers["content-type"]) {
        headers["content-type"] = "application/json";
      }
      body = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const timer = setTimeout(
      () => controller.abort(new Error(`Request timeout after ${timeoutMs}ms: ${method} ${url}`)),
      timeoutMs,
    );

    try {
      const response = await fetch(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: opts.redirect ?? "follow",
        signal: opts.signal || controller.signal,
      });

      if (!opts.omitCookies) {
        storeResponseCookies(response.headers);
      }

      const resHeaders = headersToObject(response.headers);
      if (opts.rawBinary || method === "HEAD") {
        const ab = method === "HEAD" ? new ArrayBuffer(0) : await response.arrayBuffer();
        return {
          status: response.status,
          ok: response.ok,
          headers: resHeaders,
          rawHeaders: response.headers,
          buffer: Buffer.from(ab),
          url: response.url,
          redirected: response.redirected,
        };
      }

      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }

      return {
        status: response.status,
        ok: response.ok,
        headers: resHeaders,
        rawHeaders: response.headers,
        text,
        data,
        json: data,
        url: response.url,
        redirected: response.redirected,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function downloadRange(
    pathOrUrl,
    { start, end, ifRange, omitCookies, headers = {}, method = "GET", timeoutMs } = {},
  ) {
    const reqHeaders = { ...headers };
    if (start !== undefined && end !== undefined) {
      reqHeaders.range = `bytes=${start}-${end}`;
    } else if (start !== undefined) {
      reqHeaders.range = `bytes=${start}-`;
    } else if (end !== undefined) {
      reqHeaders.range = `bytes=-${end}`;
    }

    if (ifRange !== undefined && ifRange !== null) {
      reqHeaders["if-range"] = String(ifRange);
    }

    const res = await request(pathOrUrl, {
      method,
      headers: reqHeaders,
      omitCookies,
      rawBinary: true,
      timeoutMs,
    });

    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      buffer: res.buffer,
      length: res.buffer.length,
      contentRange: res.headers["content-range"] || null,
      etag: res.headers.etag || null,
      acceptRanges: res.headers["accept-ranges"] || null,
      contentType: res.headers["content-type"] || null,
    };
  }

  async function streamSse(
    pathOrUrl,
    {
      timeoutMs = 15_000,
      jobToken,
      headers = {},
      omitCookies = false,
      stopOnEventTypes = ["completed", "failed", "deleted"],
    } = {},
  ) {
    const url = resolveUrl(pathOrUrl);
    const reqHeaders = buildHeaders({
      headers: { accept: "text/event-stream", ...headers },
      jobToken,
      omitCookies,
    });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const events = [];
    let status = 0;
    let resHeaders = {};

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: reqHeaders,
        signal: controller.signal,
      });

      status = response.status;
      resHeaders = headersToObject(response.headers);
      if (!omitCookies) {
        storeResponseCookies(response.headers);
      }

      if (!response.body) {
        return { status, headers: resHeaders, events, timedOut };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const stopSet = new Set(stopOnEventTypes || []);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        let boundaryMatch;
        while ((boundaryMatch = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundaryMatch.index);
          buffer = buffer.slice(boundaryMatch.index + boundaryMatch[0].length);
          const parsed = parseSseBlock(block);
          if (parsed) {
            events.push(parsed);
            if (stopSet.has(parsed.event)) {
              await reader.cancel().catch(() => {});
              return { status, headers: resHeaders, events, timedOut: false };
            }
          }
        }
      }

      if (buffer.trim()) {
        const parsed = parseSseBlock(buffer);
        if (parsed) events.push(parsed);
      }
      return { status, headers: resHeaders, events, timedOut };
    } catch (err) {
      if (timedOut) {
        return { status, headers: resHeaders, events, timedOut: true };
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function openRawStream(
    pathOrUrl,
    { headers = {}, omitCookies = false, maxInitialBytes = 8192, timeoutMs = 10_000 } = {},
  ) {
    const urlStr = resolveUrl(pathOrUrl);
    const urlObj = new URL(urlStr);
    const transport = urlObj.protocol === "https:" ? https : http;
    const reqHeaders = buildHeaders({ headers, omitCookies });

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          req.destroy(new Error(`openRawStream timeout after ${timeoutMs}ms`));
          reject(new Error(`openRawStream timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const req = transport.request(
        urlObj,
        {
          method: "GET",
          headers: reqHeaders,
        },
        (res) => {
          const resHeaders = headersToObject(res.headers);
          const initialChunks = [];
          let initialSize = 0;

          const finishInitial = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            res.pause();

            resolve({
              status: res.statusCode || 0,
              headers: resHeaders,
              initialBytes: Buffer.concat(initialChunks),
              abort() {
                res.destroy();
                req.destroy();
              },
              drain() {
                return new Promise((resolveDrain, rejectDrain) => {
                  const rest = [...initialChunks];
                  if (res.complete) {
                    resolveDrain(Buffer.concat(rest));
                    return;
                  }
                  const onData = (chunk) => rest.push(Buffer.from(chunk));
                  const onEnd = () => {
                    cleanup();
                    resolveDrain(Buffer.concat(rest));
                  };
                  const onError = (err) => {
                    cleanup();
                    rejectDrain(err);
                  };
                  const cleanup = () => {
                    res.removeListener("data", onData);
                    res.removeListener("end", onEnd);
                    res.removeListener("error", onError);
                  };
                  res.on("data", onData);
                  res.on("end", onEnd);
                  res.on("error", onError);
                  res.resume();
                });
              },
            });
          };

          res.on("data", (chunk) => {
            const buf = Buffer.from(chunk);
            initialChunks.push(buf);
            initialSize += buf.length;
            if (initialSize >= maxInitialBytes) {
              finishInitial();
            }
          });

          res.on("end", () => {
            finishInitial();
          });

          res.on("error", (err) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(err);
            }
          });
        },
      );

      req.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      req.end();
    });
  }

  async function mcpCall(
    method,
    params = {},
    { id, sessionId, bearerToken, path = "/api/mcp", headers = {} } = {},
  ) {
    const reqHeaders = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    };
    if (sessionId) {
      reqHeaders["mcp-session-id"] = sessionId;
    }

    const res = await request(path, {
      method: "POST",
      bearerToken,
      headers: reqHeaders,
      body: {
        jsonrpc: "2.0",
        id: id ?? crypto.randomUUID(),
        method,
        params,
      },
    });

    const contentType = String(res.headers["content-type"] || "").toLowerCase();
    let rpc = res.data;
    let events = null;

    if (contentType.includes("text/event-stream") && res.text) {
      events = res.text
        .split(/\r?\n\r?\n/)
        .map((blk) => parseSseBlock(blk))
        .filter(Boolean);
      const jsonEvent = events.find((e) => e.data && typeof e.data === "object");
      if (jsonEvent) {
        rpc = jsonEvent.data;
      }
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      sessionId: res.headers["mcp-session-id"] || sessionId || null,
      rpc,
      events,
      text: res.text,
    };
  }

  return {
    baseUrl: cleanBase,
    request,
    get(pathOrUrl, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "GET" });
    },
    head(pathOrUrl, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "HEAD" });
    },
    post(pathOrUrl, body, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "POST", body });
    },
    put(pathOrUrl, body, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "PUT", body });
    },
    patch(pathOrUrl, body, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "PATCH", body });
    },
    del(pathOrUrl, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "DELETE" });
    },
    delete(pathOrUrl, opts = {}) {
      return request(pathOrUrl, { ...opts, method: "DELETE" });
    },
    downloadRange,
    rangeGet: downloadRange,
    streamSse,
    openRawStream,
    mcpCall,
    getCookie(name) {
      return cookieJar.get(name);
    },
    setCookie(name, value) {
      cookieJar.set(name, String(value));
    },
    getCookies() {
      return Object.fromEntries(cookieJar.entries());
    },
    clearCookies() {
      cookieJar.clear();
    },
  };
}
