import { CinepullStudio } from "@/components/cinepull-studio";
import { getPublicClientConfig } from "@/lib/env";
import { resolveRequestLang } from "@/lib/i18n/server";

export default async function HomePage() {
  const [initialLang, initialPublicConfig] = await Promise.all([
    resolveRequestLang(),
    Promise.resolve(getPublicClientConfig()),
  ]);
  return <CinepullStudio initialLang={initialLang} initialPublicConfig={initialPublicConfig} />;
}
