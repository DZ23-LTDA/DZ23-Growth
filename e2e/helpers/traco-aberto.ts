import { test, type BrowserContext, type TestInfo } from "@playwright/test";

import { registrarSegredos as registrar } from "../../scripts/ci/artefato-regras.mjs";

/**
 * Traços em andamento, para que a falha no MEIO de uma jornada também deixe o traço na rodada local. Quem começa o traço passa
 * por `tracoAberto`; se o navegador fechar antes do `stopTrace` (por `finally` ou pelo fim do teste), o traço é gravado à
 * parte e o `test` de `jornada.ts` decide se fica.
 */
type Aberto = { context: BrowserContext; fechar: BrowserContext["close"] };

const abertos = new Map<BrowserContext, Aberto>();
export const gravados: string[] = [];
export const segredos = new Set<string>();

export function registrarSegredos<T>(dados: T): T {
  registrar(dados, segredos);
  return dados;
}

async function gravar(aberto: Aberto, testInfo: TestInfo) {
  if (!abertos.delete(aberto.context)) return;
  aberto.context.close = aberto.fechar;
  const path = testInfo.outputPath(`falha-${gravados.length + 1}.zip`);
  // Navegador que já caiu não tem traço para gravar; o erro do teste é o que importa.
  await aberto.context.tracing.stop({ path }).then(() => gravados.push(path), () => undefined);
}

export function tracoAberto(context: BrowserContext) {
  const aberto: Aberto = { context, fechar: context.close };
  abertos.set(context, aberto);
  context.close = async (options) => {
    await gravar(aberto, test.info());
    await aberto.fechar.call(context, options);
  };
}

/** O próprio `stopTrace` vai gravar e conferir este traço. */
export function tracoFechado(context: BrowserContext) {
  const aberto = abertos.get(context);
  if (!aberto) return;
  abertos.delete(context);
  context.close = aberto.fechar;
}

export async function gravarAbertos(testInfo: TestInfo) {
  for (const aberto of [...abertos.values()]) await gravar(aberto, testInfo);
}
