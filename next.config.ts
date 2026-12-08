import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // ffmpeg-static resuelve la ruta del binario con __dirname y fluent-ffmpeg hace requires
  // dinámicos. Si Next los empaqueta dentro del bundle se rompen: hay que dejarlos como externos.
  serverExternalPackages: ["ffmpeg-static", "fluent-ffmpeg"],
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