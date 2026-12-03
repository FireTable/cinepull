import { renderCinepullOgImage } from "./opengraph-image";

export const runtime = "nodejs";
export const alt = "Cinepull — Pull Any Video";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function TwitterImage() {
  return renderCinepullOgImage();
}
