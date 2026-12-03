import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { getDb } from "@/db/client";
import { ensureM3QuotaPolicy } from "@/lib/credits/quotas";
import { creditLedger } from "@/lib/credits/schema";
import { MediaEngineError } from "@/lib/engine/types";
import { buildJobSnapshotEvent, subscribeJobEvents, type JobSseEvent } from "@/lib/jobs/events";
import { assertJobAccess } from "@/lib/jobs/ownership";
import { getQuotaPolicy, type ResolvedActor } from "@/lib/jobs/quota-hook";
import { jobs } from "@/lib/jobs/schema";
import { assertValidJobId, SafeExecError } from "@/lib/security/exec";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isTerminalStatus(status: string): boolean {
  return (
    status === "completed" || status === "failed" || status === "deleted" || status === "expired"
  );
}

function formatSseFrame(ev: JobSseEvent): string {
  return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  ensureM3QuotaPolicy();
  const { id } = await context.params;
  try {
    assertValidJobId(id);
  } catch (err) {
    if (err instanceof SafeExecError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 400 },
      );
    }
    throw err;
  }

  const [job] = await getDb().select().from(jobs).where(eq(jobs.id, id)).limit(1);
  if (!job) {
    return NextResponse.json(
      { error: { code: "JOB_NOT_FOUND", message: "Job not found" } },
      { status: 404 },
    );
  }

  let actor: ResolvedActor;
  try {
    actor = await getQuotaPolicy().resolveActor(req);
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Authentication failed" } },
      { status: 401 },
    );
  }

  if (!assertJobAccess(req, actor, job)) {
    return NextResponse.json(
      { error: { code: "FORBIDDEN", message: "You do not have access to this job" } },
      { status: 403 },
    );
  }

  const encoder = new TextEncoder();
  let cleanupFn: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        if (unsubscribe) unsubscribe();
        req.signal.removeEventListener("abort", closeStream);
        try {
          controller.close();
        } catch {
          // Already closed
        }
      };
      cleanupFn = closeStream;

      const sendFrame = (frame: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          closeStream();
        }
      };

      // Subscribe BEFORE reading fresh DB snapshot so no in-flight events are missed
      unsubscribe = subscribeJobEvents(id, (ev) => {
        sendFrame(formatSseFrame(ev));
        if (isTerminalStatus(ev.status)) {
          closeStream();
        }
      });

      req.signal.addEventListener("abort", closeStream, { once: true });

      const [fresh] = await getDb().select().from(jobs).where(eq(jobs.id, id)).limit(1);
      if (!fresh) {
        closeStream();
        return;
      }

      let refunded = false;
      if (fresh.status === "failed" && fresh.creditCost > 0) {
        const [refundRow] = await getDb()
          .select({ id: creditLedger.id })
          .from(creditLedger)
          .where(eq(creditLedger.idempotencyKey, `refund:${fresh.id}`))
          .limit(1);
        refunded = Boolean(refundRow);
      }

      const snapshot = buildJobSnapshotEvent(fresh, { refunded });
      sendFrame(formatSseFrame(snapshot));
      if (isTerminalStatus(fresh.status)) {
        closeStream();
        return;
      }

      heartbeat = setInterval(() => {
        sendFrame(": ping\n\n");
      }, 15_000);
      heartbeat.unref?.();
    },
    cancel() {
      cleanupFn?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
