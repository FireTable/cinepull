import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { LoginCard } from "@/components/login-card";
import { buildLogtoStartPath, sanitizeReturnTo } from "@/lib/auth/logto";
import { getServerConfig } from "@/lib/env";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in — Cinepull",
  description: "Sign in or create a Cinepull account via Better Auth.",
};

export default async function LoginPage(props: {
  params: Promise<{ path?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await props.params;
  const searchParams = await props.searchParams;
  const segment = params.path?.[0] ?? "sign-in";
  const errorParam = typeof searchParams.error === "string" ? searchParams.error : null;

  if (getServerConfig().logto && !errorParam) {
    const returnTo = sanitizeReturnTo(
      typeof searchParams.returnTo === "string" ? searchParams.returnTo : undefined,
    );
    redirect(buildLogtoStartPath({ method: "email", display: "redirect", returnTo }));
  }

  return <LoginCard segment={segment} initialError={errorParam} />;
}
