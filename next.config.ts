import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // ffmpeg-static resuelve la ruta del binario con __dirname. Si Next lo empaqueta
  // dentro del bundle, esa ruta se rompe; hay que dejarlo como paquete externo.
  serverExternalPackages: ["ffmpeg-static"],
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