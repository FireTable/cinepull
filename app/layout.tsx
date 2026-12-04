import type { Metadata } from "next";
import { Instrument_Serif, Inter } from "next/font/google";
import type { ReactNode } from "react";

import { getPublicClientConfig } from "@/lib/env";
import { resolveRequestLang } from "@/lib/i18n/server";
import { resolveBaseUrl } from "@/lib/seo/pages";

import "./globals.css";

export const dynamic = "force-dynamic";

const instrumentSerif = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  display: "swap",
  variable: "--font-instrument-serif",
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
  variable: "--font-inter",
});

const SITE_TITLE = "Cinepull — Pull Any Video. Editorial Studio & AI Agent";
const SITE_DESCRIPTION =
  "Open-source, self-hostable web video downloader, 0-credit Markdown/SRT transcript extractor, and Streamable HTTP MCP service.";

export async function generateMetadata(): Promise<Metadata> {
  const baseUrl = resolveBaseUrl();
  return {
    metadataBase: new URL(baseUrl),
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    applicationName: "Cinepull",
    keywords: [
      "Cinepull",
      "video downloader",
      "YouTube downloader",
      "Douyin downloader",
      "Bilibili downloader",
      "transcript extractor",
      "MCP server",
      "Streamable HTTP MCP",
      "yt-dlp",
      "self-hosted",
    ],
    alternates: {
      canonical: "/",
    },
    openGraph: {
      type: "website",
      siteName: "Cinepull",
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      url: "/",
      locale: "en_US",
      alternateLocale: ["zh_CN"],
      images: [
        {
          url: "/opengraph-image",
          width: 1200,
          height: 630,
          alt: "Cinepull — Pull Any Video",
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      images: ["/twitter-image"],
    },
  };
}

const FAVICON_HREF =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%233B52D9' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 16c4-8 12-8 16 0'/%3E%3Cpath d='M12 6v10M8.5 12.5 12 16l3.5-3.5'/%3E%3C/svg%3E";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const initialLang = await resolveRequestLang();
  const publicConfig = getPublicClientConfig();
  const serializedConfig = JSON.stringify(publicConfig).replace(/</g, "\\u003c");

  const bootstrapScript = `(()=>{window.__CONFIG__=${serializedConfig};try{var params=new URLSearchParams(location.search);var p=params.get("theme");var val="light dark";if(p==="light"||p==="dark"){val=p;}else{var stored=localStorage.getItem("cinepull:color-scheme");if(stored==="light"||stored==="dark"){val=stored;}}var meta=document.querySelector('meta[name="color-scheme"]');if(!meta){meta=document.createElement("meta");meta.name="color-scheme";document.head.prepend(meta);}meta.content=val;var l=params.get("lang")||localStorage.getItem("cinepull:lang");if(l){var c=l.trim().toLowerCase().replace(/_/g,"-");if(c==="zh"||c.indexOf("zh-")===0){document.documentElement.lang="zh-CN";}else if(c==="ja"||c==="jp"||c.indexOf("ja-")===0){document.documentElement.lang="ja";}else if(c==="ko"||c==="kr"||c.indexOf("ko-")===0){document.documentElement.lang="ko";}else if(c==="en"||c.indexOf("en-")===0){document.documentElement.lang="en";}}}catch(e){}})();`;

  return (
    <html
      lang={initialLang}
      className={`${instrumentSerif.variable} ${inter.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: bootstrapScript }} />
        <link rel="icon" href={FAVICON_HREF} />
      </head>
      <body>{children}</body>
    </html>
  );
}
