import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";

import { DEFAULT_ADMIN_MASTER_HOST } from "./src/config/admin-host";

const isAdminMasterBuild = process.env.VITE_APP_SHELL === "admin-master";

/** Mesmo host que `isAdminMasterHost` (src/config/runtime.ts) lê de `VITE_ADMIN_HOST`. */
function adminMasterHost(mode: string): string {
  const configured = process.env.VITE_ADMIN_HOST ?? loadEnv(mode, process.cwd(), "VITE_").VITE_ADMIN_HOST;
  return configured?.trim().toLowerCase() || DEFAULT_ADMIN_MASTER_HOST;
}

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: null,
      filename: "sw.js",
      devOptions: { enabled: false },
      includeAssets: [
        "assets/logo/favicon-16.png",
        "assets/logo/favicon-32.png",
        "assets/logo/apple-touch-icon.png",
        "assets/logo/logo-icon-128.webp",
      ],
      manifest: false,
      workbox: {
        navigateFallback: null,
        // Keep installation lightweight. Route JavaScript is cached on demand
        // by the runtime rule below instead of downloading the whole product
        // (including every authenticated module) on the public landing page.
        globPatterns: ["**/*.{html,css,ico,woff2}"],
        // Sofia mascot assets are large and rarely all needed on first load —
        // they go through the runtime cache below instead of precache.
        globIgnores: [
          "**/assets/sofia/webp/**",
          "**/assets/sofia/video/**",
          "**/assets/sofia/posters/**",
          "**/assets/ApplicationRoot-*.css",
        ],
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: ({ url, sameOrigin }) =>
              sameOrigin && url.pathname.startsWith("/assets/sofia/"),
            handler: "CacheFirst",
            options: {
              cacheName: "dz23-sofia",
              expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 60 },
            },
          },
          {
            urlPattern: ({ url, sameOrigin }) =>
              sameOrigin && /\/assets\/.*\.(?:js|css|woff2|png|svg|webp)$/.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "dz23-static",
              expiration: { maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // A matriz comercial é um módulo de dados puro, sem dependências de Node.
      // O frontend importa o MESMO arquivo que o backend, em vez de manter a
      // sua própria cópia do que cada plano vende.
      "@matrix": fileURLToPath(new URL("./backend/shared/src/plan-matrix.ts", import.meta.url)),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 8080,
  },
  preview: {
    // The Admin Master is selected by hostname; keep local browser E2E able
    // to exercise that branch without opening Vite preview to arbitrary hosts.
    allowedHosts: [...new Set([adminMasterHost(mode), DEFAULT_ADMIN_MASTER_HOST, "localhost", "127.0.0.1"])],
  },
  build: {
    chunkSizeWarningLimit: 700,
    ...(isAdminMasterBuild
      ? { rollupOptions: { input: fileURLToPath(new URL("./admin.html", import.meta.url)) } }
      : {}),
  },
}));
