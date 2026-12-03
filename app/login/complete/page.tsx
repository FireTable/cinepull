import type { Metadata } from "next";

import { AuthComplete } from "@/components/auth-complete";
import { parseLogtoDisplay, sanitizeReturnTo } from "@/lib/auth/logto";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Signing in — Cinepull",
  robots: { index: false, follow: false },
};

export default async function LoginCompletePage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const searchParams = await props.searchParams;
  const pick = (key: string) => {
    const value = searchParams[key];
    return typeof value === "string" ? value : null;
  };

  return (
    <AuthComplete
      display={parseLogtoDisplay(pick("display"))}
      returnTo={sanitizeReturnTo(pick("returnTo"))}
      error={pick("error")}
    />
  );
}
