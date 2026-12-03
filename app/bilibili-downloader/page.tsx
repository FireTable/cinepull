import type { Metadata } from "next";

import { SeoLandingView } from "@/components/seo-landing";
import { buildSeoMetadata, SEO_PAGES } from "@/lib/seo/pages";

export const metadata: Metadata = buildSeoMetadata(SEO_PAGES.bilibili);

export default function BilibiliDownloaderPage() {
  return <SeoLandingView config={SEO_PAGES.bilibili} />;
}
