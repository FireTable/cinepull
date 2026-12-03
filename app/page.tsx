import { CinepullStudio } from "@/components/cinepull-studio";
import { getPublicClientConfig } from "@/lib/env";
import { resolveRequestLang } from "@/lib/i18n/server";
import { buildHomeJsonLd } from "@/lib/seo/pages";

export default async function HomePage() {
  const [initialLang, initialPublicConfig] = await Promise.all([
    resolveRequestLang(),
    Promise.resolve(getPublicClientConfig()),
  ]);
  const homeJsonLd = buildHomeJsonLd();

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: homeJsonLd }} />
      <CinepullStudio initialLang={initialLang} initialPublicConfig={initialPublicConfig} />
    </>
  );
}
