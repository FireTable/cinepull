import { NextResponse, type NextRequest } from "next/server";

const SEO_PAGE_PATHS = new Set([
  "/youtube-downloader",
  "/douyin-downloader",
  "/bilibili-downloader",
  "/agent-skill",
]);

const KNOWN_EXACT_ROUTES = new Set([
  "/",
  "/youtube-downloader",
  "/douyin-downloader",
  "/bilibili-downloader",
  "/agent-skill",
  "/llms.txt",
  "/openapi.json",
  "/.well-known/mcp.json",
  "/robots.txt",
  "/sitemap.xml",
  "/opengraph-image",
  "/twitter-image",
]);

const STATIC_404_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>404 — Not Found</title></head><body><h1>404 — Not Found</h1><p>The requested page could not be found.</p></body></html>';

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();

  if (pathname.startsWith("/api/") || pathname === "/api") {
    return NextResponse.next();
  }

  if (pathname.startsWith("/_next/") || pathname.startsWith("/__nextjs_")) {
    return NextResponse.next();
  }

  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;

  if (SEO_PAGE_PATHS.has(normalized) && method !== "GET" && method !== "HEAD") {
    return new NextResponse("Method Not Allowed", {
      status: 405,
      headers: {
        allow: "GET, HEAD",
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  const isKnownRoute =
    KNOWN_EXACT_ROUTES.has(normalized) ||
    normalized === "/login" ||
    normalized.startsWith("/login/");

  if (!isKnownRoute) {
    return new NextResponse(STATIC_404_HTML, {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/:path*"],
};
