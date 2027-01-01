import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";

import f2 from "./playwright.f2.config";
import { argsSemRedeExterna } from "./scripts/lib/barreira-rede.mjs";

/**
 * Queda e permanência da sessão, devolução do foco das janelas e contraste do botão principal, em navegador real
 * sobre a pilha local e descartável da F2.
 *
 *   npx playwright test -c playwright.sessao.config.ts
 */
const [stack, app] = f2.webServer as Extract<PlaywrightTestConfig["webServer"], unknown[]>;

export default defineConfig({
  ...f2,
  // Build próprio: não divide a pasta com o roteiro da F2.
  webServer: [stack!, { ...app!, command: app!.command.replaceAll("node_modules/.cache/dz23-f2-dist", "dist/e2e-sessao") }],
  testMatch: /sessao-(permanece|janelas)\.spec\.ts$/u,
  reporter: [["list"]],
  outputDir: "test-results/sessao",
  // Além da rota que cada teste instala, o navegador não resolve nenhum nome de fora.
  use: { ...f2.use, video: "off", launchOptions: { args: argsSemRedeExterna() } },
});
