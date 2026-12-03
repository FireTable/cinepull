import type { Metadata } from "next";

import { SeoLandingView } from "@/components/seo-landing";
import { buildSeoMetadata, SEO_PAGES } from "@/lib/seo/pages";

export const metadata: Metadata = buildSeoMetadata(SEO_PAGES.douyin);

export default function DouyinDownloaderPage() {
  return <SeoLandingView config={SEO_PAGES.douyin} />;
}
