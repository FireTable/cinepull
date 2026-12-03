import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { ImageResponse } from "next/og";

export const runtime = "nodejs";
export const alt = "Cinepull — Pull Any Video";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const PILLS = ["4K MP4", "Audio", "0-Credit Transcripts", "Streamable HTTP MCP"] as const;

async function loadLogoDataUri(): Promise<string | null> {
  try {
    const file = await readFile(join(process.cwd(), "assets", "logo", "cinepull-logo-512.png"));
    return `data:image/png;base64,${file.toString("base64")}`;
  } catch {
    return null;
  }
}

export async function renderCinepullOgImage(): Promise<ImageResponse> {
  const logoSrc = await loadLogoDataUri();

  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: "58px 68px",
        backgroundColor: "#F7F6F2",
        backgroundImage:
          "radial-gradient(circle at 88% 14%, rgba(59, 82, 217, 0.14) 0%, rgba(59, 82, 217, 0) 46%), radial-gradient(circle at 12% 88%, rgba(194, 109, 72, 0.14) 0%, rgba(194, 109, 72, 0) 48%)",
        color: "#111114",
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "18px" }}>
          {logoSrc ? (
            <img
              src={logoSrc}
              width={64}
              height={64}
              alt="Cinepull"
              style={{ borderRadius: "16px" }}
            />
          ) : (
            <div
              style={{
                width: 64,
                height: 64,
                borderRadius: "16px",
                backgroundColor: "#3B52D9",
                color: "#F7F6F2",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "32px",
                fontWeight: 700,
              }}
            >
              C
            </div>
          )}
          <div style={{ display: "flex", flexDirection: "column" }}>
            <span
              style={{
                fontSize: "26px",
                fontWeight: 600,
                letterSpacing: "-0.02em",
                color: "#111114",
              }}
            >
              Cinepull
            </span>
            <span style={{ fontSize: "16px", color: "#575761" }}>dl.firetable.tech</span>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "10px 18px",
            borderRadius: "999px",
            backgroundColor: "rgba(59, 82, 217, 0.1)",
            border: "1px solid rgba(59, 82, 217, 0.25)",
            color: "#3B52D9",
            fontSize: "17px",
            fontWeight: 600,
          }}
        >
          MIT Open Source · Self-Hostable
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: "20px", maxWidth: "980px" }}>
        <div
          style={{
            fontSize: "74px",
            fontWeight: 700,
            lineHeight: 1.05,
            letterSpacing: "-0.035em",
            color: "#111114",
          }}
        >
          Cinepull — Pull Any Video
        </div>
        <div
          style={{
            fontSize: "28px",
            lineHeight: 1.38,
            color: "#43434D",
            maxWidth: "920px",
          }}
        >
          Editorial web video downloader, 0-credit Markdown/SRT transcript extractor, and Streamable
          HTTP MCP server.
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", gap: "12px" }}>
          {PILLS.map((label, idx) => {
            const isAccent = idx === 0;
            const isApricot = idx === 2;
            return (
              <div
                key={label}
                style={{
                  display: "flex",
                  alignItems: "center",
                  padding: "11px 20px",
                  borderRadius: "999px",
                  fontSize: "20px",
                  fontWeight: 600,
                  backgroundColor: isAccent
                    ? "#111114"
                    : isApricot
                      ? "rgba(194, 109, 72, 0.14)"
                      : "rgba(17, 17, 20, 0.06)",
                  border: isAccent
                    ? "1px solid #111114"
                    : isApricot
                      ? "1px solid rgba(194, 109, 72, 0.35)"
                      : "1px solid rgba(17, 17, 20, 0.12)",
                  color: isAccent ? "#F7F6F2" : isApricot ? "#9C4A28" : "#111114",
                }}
              >
                {label}
              </div>
            );
          })}
        </div>

        <div style={{ fontSize: "18px", color: "#575761", fontWeight: 500 }}>
          YouTube · Bilibili · Douyin · TikTok · X
        </div>
      </div>
    </div>,
    { ...size },
  );
}

export default async function OpenGraphImage() {
  return renderCinepullOgImage();
}
