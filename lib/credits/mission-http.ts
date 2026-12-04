import { NextResponse } from "next/server";

import { MediaEngineError } from "@/lib/engine/types";

export async function runMissionPost<T>(
  action: () => Promise<T>,
  fallbackMessage: string,
): Promise<Response> {
  try {
    const result = await action();
    return NextResponse.json(result, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      {
        error: {
          code: "MISSION_FAILED",
          message: err instanceof Error ? err.message : fallbackMessage,
        },
      },
      { status: 500 },
    );
  }
}
