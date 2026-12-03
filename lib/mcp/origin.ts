import { getServerConfig } from "@/lib/env";

function firstHeaderToken(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

function isValidHostHeader(host: string): boolean {
  if (host.length === 0 || host.length > 255) return false;
  if (/[\s/\\@]/.test(host)) return false;
  try {
    const parsed = new URL(`http://${host}`);
    return parsed.host === host;
  } catch {
    return false;
  }
}

export function resolveRequestOrigin(req: Request): string {
  const forwardedProto = firstHeaderToken(req.headers.get("x-forwarded-proto"))?.toLowerCase();
  const protoFromForwarded =
    forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : null;

  let reqUrlOrigin: string | null = null;
  let reqUrlProto: "http" | "https" | null = null;
  try {
    const parsed = new URL(req.url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      reqUrlOrigin = parsed.origin;
      reqUrlProto = parsed.protocol === "https:" ? "https" : "http";
    }
  } catch {
    // Ignore invalid req.url
  }

  const forwardedHost = firstHeaderToken(req.headers.get("x-forwarded-host"));
  if (forwardedHost && isValidHostHeader(forwardedHost)) {
    const proto = protoFromForwarded ?? reqUrlProto ?? "https";
    return `${proto}://${forwardedHost}`;
  }

  const hostHeader = firstHeaderToken(req.headers.get("host"));
  if (hostHeader && isValidHostHeader(hostHeader)) {
    const proto = protoFromForwarded ?? reqUrlProto ?? "http";
    return `${proto}://${hostHeader}`;
  }

  if (reqUrlOrigin) {
    return reqUrlOrigin;
  }

  try {
    return new URL(getServerConfig().betterAuthUrl).origin;
  } catch {
    return "http://localhost:3000";
  }
}

export function toAbsoluteUrl(
  origin: string,
  maybeRelative: string | null | undefined,
): string | null {
  if (!maybeRelative) return null;
  if (maybeRelative.startsWith("http://") || maybeRelative.startsWith("https://")) {
    return maybeRelative;
  }
  const cleanOrigin = origin.replace(/\/+$/, "");
  const cleanPath = maybeRelative.startsWith("/") ? maybeRelative : `/${maybeRelative}`;
  return `${cleanOrigin}${cleanPath}`;
}
