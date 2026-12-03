import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import { SilkCanvas } from "@/components/silk-canvas";
import { getAuth } from "@/lib/auth/config";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Email Verified — Cinepull",
  description: "Your Cinepull email address has been verified.",
};

export default async function VerifiedPage() {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });

  if (!session?.user) {
    redirect("/login");
  }

  return (
    <>
      <SilkCanvas />
      <div className="shell">
        <header className="topbar">
          <Link className="brand" href="/">
            Cinepull
          </Link>
          <nav className="nav-actions" aria-label="Account navigation">
            <Link className="nav-link" href="/">
              Studio
            </Link>
          </nav>
        </header>

        <main className="editorial-main">
          <section className="editorial-card login-card">
            <h1 style={{ fontSize: "2.25rem", marginBottom: "0.5rem" }}>Email Verified</h1>
            <p className="seo-body" style={{ marginBottom: "1.25rem" }}>
              Your account ({session.user.email}) is verified and signed in.
            </p>
            <Link className="seo-cta" href="/">
              Continue to Cinepull
            </Link>
          </section>
        </main>
      </div>
    </>
  );
}
