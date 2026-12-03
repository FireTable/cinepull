import type { Metadata } from "next";

import { LoginCard } from "@/components/login-card";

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

  return <LoginCard segment={segment} initialError={errorParam} />;
}
