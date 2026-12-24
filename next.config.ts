import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // The default corner covers the viewer's status bar.
  devIndicators: { position: "top-right" },
};

export default nextConfig;
