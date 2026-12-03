import type { NextConfig } from "next";

const nextDistDir = process.env.NEXT_DIST_DIR?.trim();

const nextConfig: NextConfig = {
  output: "standalone",
  distDir: nextDistDir || ".next",
};

export default nextConfig;
