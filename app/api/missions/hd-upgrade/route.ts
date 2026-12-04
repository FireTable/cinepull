import { withAuth } from "@/lib/auth/with-auth";
import { runMissionPost } from "@/lib/credits/mission-http";
import { claimHdUpgradeMission } from "@/lib/credits/missions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth((_req, ctx) =>
  runMissionPost(() => claimHdUpgradeMission(ctx.user.id), "Failed to claim 4K upgrade mission"),
);
