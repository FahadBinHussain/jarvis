import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // the contracts package ships typescript source, like the local shell
  // consumes it -- transpile it instead of demanding a build step.
  transpilePackages: ['@monitor/contracts'],
  turbopack: {},
  // the image route reads story pngs off disk at runtime -- nft
  // cannot trace a dynamic fs path, so list them explicitly or the
  // deployed function ships without the files and every image 404s.
  outputFileTracingIncludes: {
    // the image route streams pngs off disk at runtime; the pages
    // read the story markdown off disk too (the root layout calls
    // auth(), so every page is dynamic) -- nft traces neither dynamic
    // fs path on its own.
    '/api/mnemora/image/*': ['./src/content/mnemora/**/*'],
    '/mnemora': ['./src/content/mnemora/**/*'],
    '/mnemora/*': ['./src/content/mnemora/**/*'],
  },
};

export default nextConfig;
