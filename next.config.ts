import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // Other corners have controls that this would cover.
  devIndicators: { position: "bottom-right" },
};

export default nextConfig;
