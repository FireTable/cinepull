import { NextResponse } from "next/server";

import { getAuth } from "@/lib/auth/config";
import {
  buildLogtoCompletePath,
  LOGTO_PROVIDER_ID,
  logtoAuthorizationParams,
  parseLogtoDisplay,
  parseLogtoSignInMethod,
  sanitizeReturnTo,
} from "@/lib/auth/logto";
import { getServerConfig } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * GET /api/sso/logto?method=github|google|email&display=popup|redirect&returnTo=/path
 *
 * Starts the Better Auth `logto` (genericOAuth) flow server-side so a popup or
 * a full-page navigation can open it directly. Sets the Better Auth OAuth state
 * cookie and 302s to the Logto authorization endpoint. After the callback
 * Better Auth redirects to /login/complete on this origin.
 */
export async function GET(req: Request): Promise<Response> {
  const cfg = getServerConfig();
  if (!cfg.logto) {
    return NextResponse.json(
      { error: "LOGTO_DISABLED", message: "FireTable ID sign-in is not configured." },
      { status: 404, headers: NO_STORE },
    );
  }

  const url = new URL(req.url);
  const method = parseLogtoSignInMethod(url.searchParams.get("method"));
  const display = parseLogtoDisplay(url.searchParams.get("display"));
  const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"));
  const completePath = buildLogtoCompletePath({ display, returnTo });

  let authRes: Response;
  try {
    authRes = await getAuth().api.signInSocial({
      body: {
        provider: LOGTO_PROVIDER_ID,
        callbackURL: completePath,
        errorCallbackURL: completePath,
        disableRedirect: true,
        additionalParams: logtoAuthorizationParams(method),
      },
      headers: req.headers,
      asResponse: true,
    });
  } catch (err) {
    console.error("[sso/logto] failed to start sign-in:", err instanceof Error ? err.message : err);
    return NextResponse.redirect(new URL(`${completePath}&error=sso_start_failed`, url.origin), {
      status: 302,
      headers: NO_STORE,
    });
  }

  const data = (await authRes.json().catch(() => null)) as { url?: unknown } | null;
  const target = typeof data?.url === "string" ? data.url : null;
  if (!authRes.ok || !target || !target.startsWith(`${cfg.logto.endpoint}/`)) {
    console.error("[sso/logto] unexpected sign-in response status:", authRes.status);
    return NextResponse.redirect(new URL(`${completePath}&error=sso_start_failed`, url.origin), {
      status: 302,
      headers: NO_STORE,
    });
  }

  const res = NextResponse.redirect(target, { status: 302, headers: NO_STORE });
  for (const cookie of authRes.headers.getSetCookie()) {
    res.headers.append("set-cookie", cookie);
  }
  return res;
}
