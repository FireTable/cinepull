import Link from "next/link";

import { SilkCanvas } from "@/components/silk-canvas";
import { buildSeoJsonLd, type SeoPageConfig } from "@/lib/seo/pages";

export function SeoLandingView({ config }: { config: SeoPageConfig }) {
  const jsonLd = buildSeoJsonLd(config);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
      <SilkCanvas />
      <div className="shell">
        <header className="topbar">
          <Link className="brand" href="/">
            Cinepull
          </Link>
          <nav className="nav-actions" aria-label="Platform guides">
            <Link className="nav-link" href="/youtube-downloader">
              YouTube
            </Link>
            <Link className="nav-link" href="/douyin-downloader">
              Douyin
            </Link>
            <Link className="nav-link" href="/bilibili-downloader">
              Bilibili
            </Link>
            <Link className="nav-link" href="/agent-skill" data-strong="true">
              MCP &amp; Skill
            </Link>
          </nav>
        </header>

        <main className="editorial-main">
          <section className="seo-hero">
            <h1>{config.heading}</h1>
            <p className="seo-lead">{config.lead}</p>
            <Link className="seo-cta" href={config.ctaHref}>
              {config.ctaLabel}
            </Link>
          </section>

          <section className="seo-grid" aria-label="Features and workflow">
            {config.sections.map((section) => (
              <article key={section.title} className="editorial-card">
                <h2 className="seo-section-title">{section.title}</h2>
                <p className="seo-body">{section.body}</p>
                {section.items && section.items.length > 0 ? (
                  <ul className="seo-list">
                    {section.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : null}
              </article>
            ))}
          </section>

          {config.agentLinks && config.agentLinks.length > 0 ? (
            <section className="editorial-card" aria-label="Agent endpoints">
              <h2 className="seo-section-title">Machine-Readable Endpoints</h2>
              <div className="footer-links">
                {config.agentLinks.map((item) => (
                  <a key={item.href} className="seo-link" href={item.href}>
                    {item.label}
                  </a>
                ))}
              </div>
            </section>
          ) : null}
        </main>

        <footer className="site-footer">
          <div className="footer-links">
            <Link href="/">Studio</Link>
            <Link href="/youtube-downloader">YouTube</Link>
            <Link href="/douyin-downloader">Douyin</Link>
            <Link href="/bilibili-downloader">Bilibili</Link>
            <Link href="/agent-skill">Agent Skill</Link>
          </div>
          <span>Auto-deletes after 30m · Trademarks belong to their respective owners</span>
        </footer>
      </div>
    </>
  );
}
