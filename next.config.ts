import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/api/telegram/webhook": ["./CONTENT_OS_PERSONAL_v2.1.zip"],
  },
};

export default nextConfig;
