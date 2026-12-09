import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // Paquetes nativos / binarios que Next.js no debe empaquetar dentro del bundle.
  serverExternalPackages: [
    "@huggingface/transformers",
    "onnxruntime-node",
    "ffmpeg-static",
    "fluent-ffmpeg",
    "better-sqlite3",
  ],
  experimental: {
    // Las grabaciones de clase pueden pesar varios GB; el proxy debe aceptar hasta 2 GB.
    proxyClientMaxBodySize: "2gb",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;