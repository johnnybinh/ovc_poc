import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  // The server lives one level up in the monorepo; pin the tracing root to web/ so
  // the standalone bundle contains web/server.js and not web/web/server.js.
  outputFileTracingRoot: __dirname,
};

export default nextConfig;
