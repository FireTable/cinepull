import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { getDb } from "@/db/client";
import {
  AuthError,
  extractBearerOrApiKey,
  verifyApiKeyAndUser,
  type UserRow,
} from "@/lib/auth/api-key";
import { getAuth } from "@/lib/auth/config";
import { user } from "@/lib/auth/schema";

const roleIdSchema = z.enum(["guest", "user", "admin"]);

export interface AuthContext<TParams = Record<string, string>> {
  user: UserRow;
  apiKeyId?: string;
  authMethod: "session" | "apikey";
  params: TParams;
}

export type AuthedHandler<TParams = Record<string, string>> = (
  req: Request,
  ctx: AuthContext<TParams>,
) => Response | Promise<Response>;

export interface WithAuthOptions {
  role?: string | string[];
  allowApiKey?: boolean;
}

export function withAuth<TParams = Record<string, string>>(
  handler: AuthedHandler<TParams>,
): (req: Request, routeCtx?: { params: Promise<TParams> }) => Promise<Response>;
export function withAuth<TParams = Record<string, string>>(
  opts: WithAuthOptions,
  handler: AuthedHandler<TParams>,
): (req: Request, routeCtx?: { params: Promise<TParams> }) => Promise<Response>;
export function withAuth<TParams = Record<string, string>>(
  optsOrHandler: WithAuthOptions | AuthedHandler<TParams>,
  maybeHandler?: AuthedHandler<TParams>,
): (req: Request, routeCtx?: { params: Promise<TParams> }) => Promise<Response> {
  const isOpts = typeof optsOrHandler === "object" && optsOrHandler !== null;
  const opts: WithAuthOptions = isOpts ? optsOrHandler : {};
  const handler = (isOpts ? maybeHandler : optsOrHandler)!;
  return withAuthInternal(opts, handler);
}

function withAuthInternal<TParams>(opts: WithAuthOptions, handler: AuthedHandler<TParams>) {
  const allowedRoles = Array.isArray(opts.role) ? opts.role : opts.role ? [opts.role] : null;

  return async (req: Request, routeCtx?: { params: Promise<TParams> }): Promise<Response> => {
    let authedUser: UserRow | null = null;
    let apiKeyId: string | undefined;
    let authMethod: "session" | "apikey" = "session";

    const extracted = extractBearerOrApiKey(req);
    if (extracted !== null) {
      if (extracted.kind === "malformed") {
        return NextResponse.json(
          { error: { code: "INVALID_API_KEY", message: "Invalid API key" } },
          { status: 401 },
        );
      }
      try {
        const verified = await verifyApiKeyAndUser(extracted.token);
        authedUser = verified.user;
        apiKeyId = verified.apiKey.id;
        authMethod = "apikey";
      } catch (err) {
        if (err instanceof AuthError) {
          return NextResponse.json(
            { error: { code: err.code, message: err.message } },
            { status: err.status },
          );
        }
        return NextResponse.json(
          { error: { code: "INVALID_API_KEY", message: "Invalid API key" } },
          { status: 401 },
        );
      }
    } else {
      const session = await getAuth().api.getSession({ headers: req.headers });
      if (!session?.user) {
        return NextResponse.json(
          { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
          { status: 401 },
        );
      }
      const [dbUser] = await getDb()
        .select()
        .from(user)
        .where(eq(user.id, session.user.id))
        .limit(1);

      if (!dbUser) {
        return NextResponse.json(
          { error: { code: "UNAUTHORIZED", message: "User not found" } },
          { status: 401 },
        );
      }
      if (dbUser.banned || session.user.banned) {
        return NextResponse.json(
          { error: { code: "USER_BANNED", message: "User is banned" } },
          { status: 403 },
        );
      }
      authedUser = dbUser;
    }

    if (allowedRoles) {
      const parsed = roleIdSchema.safeParse(authedUser.roleId);
      const userRole = parsed.success ? parsed.data : "user";
      if (!allowedRoles.includes(userRole)) {
        return NextResponse.json(
          { error: { code: "FORBIDDEN", message: "Insufficient permissions" } },
          { status: 403 },
        );
      }
    }

    if (authMethod === "apikey" && !opts.allowApiKey) {
      return NextResponse.json(
        { error: { code: "FORBIDDEN", message: "Session authentication required" } },
        { status: 403 },
      );
    }

    const params = routeCtx?.params ? await routeCtx.params : ({} as TParams);
    return handler(req, {
      user: authedUser,
      ...(apiKeyId ? { apiKeyId } : {}),
      authMethod,
      params,
    });
  };
}
