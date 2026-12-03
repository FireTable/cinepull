import { MediaEngineError } from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";
import { extractClientIp, type ResolvedActor } from "@/lib/jobs/quota-hook";

export async function verifyTurnstileToken(token: string, remoteIp?: string): Promise<boolean> {
  const trimmed = token.trim();
  if (!trimmed) {
    return false;
  }

  const cfg = getServerConfig();
  if (!cfg.turnstileSecretKey) {
    return true;
  }

  const form = new URLSearchParams();
  form.set("secret", cfg.turnstileSecretKey);
  form.set("response", trimmed);
  if (remoteIp) {
    form.set("remoteip", remoteIp);
  }

  try {
    const response = await fetch(cfg.turnstileVerifyUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!response.ok) {
      return false;
    }
    const payload = (await response.json()) as { success?: unknown };
    return payload.success === true;
  } catch {
    return false;
  }
}

export async function assertTurnstileIfRequired(
  actor: ResolvedActor,
  req: Request,
  bodyToken?: string,
): Promise<void> {
  const cfg = getServerConfig();
  if (!cfg.publicMode || !cfg.turnstileSecretKey || actor.type !== "guest") {
    return;
  }

  const token =
    bodyToken?.trim() ||
    req.headers.get("cf-turnstile-response")?.trim() ||
    req.headers.get("x-turnstile-token")?.trim() ||
    "";

  if (!token) {
    throw new MediaEngineError("TURNSTILE_FAILED", 403, "Turnstile verification is required");
  }

  const verified = await verifyTurnstileToken(token, extractClientIp(req));
  if (!verified) {
    throw new MediaEngineError("TURNSTILE_FAILED", 403, "Turnstile verification failed");
  }
}
