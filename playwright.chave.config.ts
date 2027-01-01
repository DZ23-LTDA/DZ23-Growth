import { defineConfig, devices, type PlaywrightTestConfig } from "@playwright/test";

import f2 from "./playwright.f2.config";

/**
 * Chave de acesso em navegador real, com o autenticador virtual do Chromium (CDP WebAuthn), sobre a pilha
 * local e descartável da F2 (`e2e/stubs/f2-stack.mjs`, que já define WEBAUTHN_ORIGIN e WEBAUTHN_RP_ID).
 *
 *   npx playwright test -c playwright.chave.config.ts
 */
// Faz a pilha criar as empresas e a pessoa de duas empresas que só este roteiro usa.
process.env.E2E_CHAVE = "1";
const [stack, app] = f2.webServer as Extract<PlaywrightTestConfig["webServer"], unknown[]>;

export default defineConfig({
  ...f2,
  // Build próprio: não divide a pasta com o roteiro da F2.
  webServer: [stack!, { ...app!, command: app!.command.replaceAll("node_modules/.cache/dz23-f2-dist", "dist/e2e-chave") }],
  testMatch: /chave-de-acesso\.spec\.ts$/u,
  reporter: [["list"]],
  outputDir: "test-results/chave",
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
});
