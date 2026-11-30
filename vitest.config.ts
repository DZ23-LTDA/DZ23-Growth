import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // A matriz comercial única, o mesmo arquivo que o backend lê.
      "@matrix": fileURLToPath(new URL("./backend/shared/src/plan-matrix.ts", import.meta.url)),
    },
  },
  test: {
    globals: true,
    maxWorkers: 2,
    // F0-D9 (A26): o Node 22+ expõe um localStorage experimental no global e avisa
    // ("--localstorage-file was not provided") em cada worker. O jsdom e o setup.ts já dão o
    // localStorage dos testes; o do Node fica desligado para a saída da suíte ficar limpa.
    execArgv: ["--no-experimental-webstorage"],
    // O padrão de 5 s é curto para testes de tela com a suíte inteira em
    // paralelo (216 arquivos): falhavam por tempo, e passavam isolados.
    // O backend usa 20 s pelo mesmo motivo.
    testTimeout: 15_000,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    exclude: ["e2e/**", "node_modules/**", "dist/**"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/**/*.spec.{ts,tsx}",
        "src/**/*.d.ts",
        "src/test/**",
        "src/types/**",
        "src/mocks/**",
        "src/pwa/**",
        "src/main.tsx",
        "src/vite-env.d.ts",
        "e2e/**",
        "dist/**",
        "backend/**",
        "coverage/**",
        "node_modules/**",
      ],
      /**
       * A ratchet, not an aspiration.
       *
       * There were no thresholds at all, so `test:coverage` printed numbers and
       * always passed — and `frontend:validate` treated it as a gate, implying a
       * rigour that did not exist. These sit just under what the suite covers
       * today (measured: 29.36% / 27.81% / 23.17% / 32.01%), so they cannot be
       * met by deleting tests and they fail the moment coverage slips.
       *
       * They are low. That is the honest number for 101k lines of frontend, and
       * a real floor beats a flattering one that nothing enforces. Raise them as
       * coverage grows.
       */
      thresholds: {
        statements: 29,
        branches: 27,
        functions: 23,
        lines: 31,
      },
    },
    css: false,
  },
});
