import type { ImportTarget } from "./api";

/** F2-G7 — Configurações › Importar dados (rota no `router.tsx` e entrada em `settings-navigation.ts`, junção). */
export const IMPORT_DATA_PATH = "/dashboard/configuracoes/importar-dados";
/** Parâmetros do endereço: destino pré-escolhido e lote para retomar (recarregar a página não perde a prévia). */
export const IMPORT_TARGET_PARAM = "destino";
export const IMPORT_BATCH_PARAM = "lote";

export function importDataHref(target?: ImportTarget): string {
  return target ? `${IMPORT_DATA_PATH}?${IMPORT_TARGET_PARAM}=${target}` : IMPORT_DATA_PATH;
}
