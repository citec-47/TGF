import type { NextConfig } from "next";

const buildVersion = (process.env.VERCEL_GIT_COMMIT_SHA || "local").slice(0, 12);

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_BUILD_VERSION: buildVersion,
  },
  allowedDevOrigins: ["127.0.0.1"],
  poweredByHeader: false,
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
