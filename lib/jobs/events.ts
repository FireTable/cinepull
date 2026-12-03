import { signDownloadToken } from "@/lib/security/hmac";
import type { JobRow } from "@/lib/storage/manager";

export interface JobSseEvent {
  type: "status" | "progress" | "completed" | "failed";
  jobId: string;
  status: string;
  progressPct: number;
  speedText?: string | null;
  downloadUrl?: string | null;
  expiresAt?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  refunded?: boolean;
  fileName?: string | null;
  fileSizeBytes?: number | null;
  cacheHit?: boolean;
}

type EventListener = (event: JobSseEvent) => void;

declare global {
  var __cinepullJobEvents: Map<string, Set<EventListener>> | undefined;
}

function getEventBus(): Map<string, Set<EventListener>> {
  if (!globalThis.__cinepullJobEvents) {
    globalThis.__cinepullJobEvents = new Map<string, Set<EventListener>>();
  }
  return globalThis.__cinepullJobEvents;
}

export function subscribeJobEvents(jobId: string, listener: EventListener): () => void {
  const bus = getEventBus();
  let listeners = bus.get(jobId);
  if (!listeners) {
    listeners = new Set<EventListener>();
    bus.set(jobId, listeners);
  }
  listeners.add(listener);

  return () => {
    const current = bus.get(jobId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      bus.delete(jobId);
    }
  };
}

export function emitJobEvent(jobId: string, event: JobSseEvent): void {
  const listeners = getEventBus().get(jobId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch {
      // Ignore individual subscriber delivery failure
    }
  }
}

export function buildJobDownloadUrl(job: Pick<JobRow, "id" | "expiresAt" | "hmacNonce">): string {
  const expMs = job.expiresAt.getTime();
  const token = signDownloadToken({
    jobId: job.id,
    expiresAt: expMs,
    nonce: job.hmacNonce,
  });
  return `/api/jobs/${encodeURIComponent(job.id)}/download?token=${encodeURIComponent(token)}&exp=${expMs}`;
}

export function buildJobSnapshotEvent(job: JobRow, opts?: { refunded?: boolean }): JobSseEvent {
  if (job.status === "completed") {
    return {
      type: "completed",
      jobId: job.id,
      status: job.status,
      progressPct: 100,
      speedText: job.speedText,
      downloadUrl: buildJobDownloadUrl(job),
      expiresAt: job.expiresAt.toISOString(),
      fileName: job.fileName,
      fileSizeBytes: job.fileSizeBytes,
      cacheHit: job.cacheHit,
    };
  }
  if (job.status === "failed" || job.status === "deleted" || job.status === "expired") {
    return {
      type: "failed",
      jobId: job.id,
      status: job.status,
      progressPct: job.progressPct,
      errorCode: job.errorCode ?? job.status.toUpperCase(),
      errorMessage: job.errorMessage ?? `Job ${job.status}`,
      ...(opts?.refunded ? { refunded: true } : {}),
    };
  }
  return {
    type: "status",
    jobId: job.id,
    status: job.status,
    progressPct: job.progressPct,
    speedText: job.speedText,
  };
}
