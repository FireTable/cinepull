import { withAuth } from "@/lib/auth/with-auth";
import { runMissionPost } from "@/lib/credits/mission-http";
import {
  claimGithubStarMission,
  isValidStarMissionId,
  type StarMissionId,
} from "@/lib/credits/missions";
import { MediaEngineError } from "@/lib/engine/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth((req, ctx) =>
  runMissionPost(async () => {
    let missionId: StarMissionId = "cinepull";
    const rawBody = await req.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new MediaEngineError("INVALID_REQUEST", 400, "Invalid JSON request body");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new MediaEngineError("INVALID_REQUEST", 400, "Request body must be a JSON object");
      }
      const candidate = (parsed as { missionId?: unknown }).missionId;
      if (candidate !== undefined) {
        if (!isValidStarMissionId(candidate)) {
          throw new MediaEngineError("INVALID_REQUEST", 400, "Invalid missionId");
        }
        missionId = candidate;
      }
    }
    return claimGithubStarMission(ctx.user.id, missionId);
  }, "Failed to verify GitHub star mission"),
);
