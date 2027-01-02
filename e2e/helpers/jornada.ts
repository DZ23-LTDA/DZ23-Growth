import { test as base } from "@playwright/test";

import { rodarJornada } from "../../scripts/ci/artefato-regras.mjs";
import { gravados, gravarAbertos, segredos } from "./traco-aberto";

/** `test` de toda jornada do job `e2e`: o que se guarda na falha está em `scripts/ci/artefato-regras.mjs`. */
export const test = base.extend<{ jornada: void }>({
  jornada: [async ({ browser }, use, testInfo) => {
    await rodarJornada({ browser, testInfo, ci: Boolean(process.env.CI), segredos, gravarAbertos, gravados }, use);
  }, { auto: true }],
});
