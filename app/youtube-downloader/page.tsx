import type { Metadata } from "next";

import { SeoLandingView } from "@/components/seo-landing";
import { buildSeoMetadata, SEO_PAGES } from "@/lib/seo/pages";

export const metadata: Metadata = buildSeoMetadata(SEO_PAGES.youtube);

export default function YouTubeDownloaderPage() {
  return <SeoLandingView config={SEO_PAGES.youtube} />;
}
