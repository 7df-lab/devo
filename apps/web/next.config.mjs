import { createMDX } from "fumadocs-mdx/next";

/** @type {import("next").NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async redirects() {
    return ["/docs", "/zh/docs"].map((prefix) => ({
      source: `${prefix}/using-devo/plan-mode`,
      destination: `${prefix}/using-devo/plan`,
      permanent: true,
    }));
  },
};

const withMDX = createMDX();

export default withMDX(nextConfig);

import('@opennextjs/cloudflare').then(m => m.initOpenNextCloudflareForDev());
