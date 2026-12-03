import type { Metadata } from "next";

import { SeoLandingView } from "@/components/seo-landing";
import { buildSeoMetadata, SEO_PAGES } from "@/lib/seo/pages";

export const metadata: Metadata = buildSeoMetadata(SEO_PAGES.agentSkill);

export default function AgentSkillPage() {
  return <SeoLandingView config={SEO_PAGES.agentSkill} />;
}
