import { toNextJsHandler } from "better-auth/next-js";

import { getAuth } from "@/lib/auth/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const { GET, POST, PATCH, PUT, DELETE } = toNextJsHandler((req: Request) =>
  getAuth().handler(req),
);
