import { defineConfig } from "@playwright/test";

import f6 from "./playwright.f6.config";

/**
 * F7: telas da fase em navegador real, em 1280 e 390 px, sobre a mesma pilha local da F6 (servidor compilado, banco descartável, nada simulado no
 * navegador). Pré-requisitos e variáveis: `playwright.f6.config.ts`.
 *
 *   npx playwright test -c playwright.f7.config.ts
 */
export default defineConfig({ ...f6, testMatch: /f7-[a-z0-9-]+\.spec\.ts$/u });
