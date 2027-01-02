import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";

import { DEFAULT_ADMIN_MASTER_HOST, resolveAdminMasterHost } from "./src/config/admin-host";
import { SW_RUNTIME_CACHING } from "./src/pwa/sw-cache-policy";

const isAdminMasterBuild = process.env.VITE_APP_SHELL === "admin-master";

/**
 * F1-I4 (A08): o pdf-lib só carrega ao gerar o PDF de um documento financeiro, mas chegava num
 * pedaço só de ~171 KB gzip (acima do orçamento de 160 KB por chunk). As dependências dele
 * (pako, métricas das fontes padrão, upng) viram chunks próprios: baixam em paralelo e ficam em
 * cache separadas quando o pdf-lib muda de versão. Nada disso entra na carga inicial.
 */
const PDF_CHUNK_GROUPS = [
  { name: "pdf-compressao", test: /node_modules[\\/]pako[\\/]/u },
  { name: "pdf-fontes", test: /node_modules[\\/]@pdf-lib[\\/](standard-fonts|upng)[\\/]/u },
];

/**
 * Mesmo host que `isAdminMasterHost` (src/config/runtime.ts) lê de `VITE_ADMIN_HOST`, com a MESMA validação (F3-FIX9:
 * hostname puro; inválido → host de produção e aviso no console).
 */
function adminMasterHost(mode: string): string {
  const configured = process.env.VITE_ADMIN_HOST ?? loadEnv(mode, process.cwd(), "VITE_").VITE_ADMIN_HOST;
  return resolveAdminMasterHost(configured);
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
        "assets/logo/icon-192.png",
        "assets/logo/icon-512.png",
        "assets/logo/icon-maskable-512.png",
      ],
      manifest: false,
      workbox: {
        // Sem fallback global: a tela offline vale só para navegações do app
        // (regra NetworkOnly + precacheFallback em sw-cache-policy.ts).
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
        // Só casca estática e a tela offline. API e dado de empresa nunca
        // entram em cache: ver src/pwa/sw-cache-policy.ts e o teste dele.
        runtimeCaching: SW_RUNTIME_CACHING,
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
    // Só a própria máquina. Para abrir em outro aparelho da rede, é escolha de quem roda: `npm run dev -- --host`.
    host: "127.0.0.1",
    port: 8080,
  },
  preview: {
    // The Admin Master is selected by hostname; keep local browser E2E able
    // to exercise that branch without opening Vite preview to arbitrary hosts.
    allowedHosts: [...new Set([adminMasterHost(mode), DEFAULT_ADMIN_MASTER_HOST, "localhost", "127.0.0.1"])],
  },
  build: {
    chunkSizeWarningLimit: 700,
    // F1-I4: scripts/bundle-budget.mjs lê dist/.vite/manifest.json para medir a carga inicial.
    manifest: true,
    rollupOptions: {
      ...(isAdminMasterBuild ? { input: fileURLToPath(new URL("./admin.html", import.meta.url)) } : {}),
      output: { codeSplitting: { groups: PDF_CHUNK_GROUPS } },
    },
  },
}));
