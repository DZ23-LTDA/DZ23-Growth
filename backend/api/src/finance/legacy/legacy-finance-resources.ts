/**
 * F3-C4: os recursos do financeiro ANTIGO de `workspace_records` (títulos em JSON, categorias e centros de
 * custo só com nome). Desde a C3 tudo foi copiado para o razão (`fin_*`, a parcela com o MESMO id do
 * registro antigo); desde a C4 nenhum leitor do backend os lê. Esta lista só serve para RECONHECER o que
 * sobrou deles (eventos antigos da linha do tempo, trilha) e levar ao dado novo — nunca para ler o JSON.
 * O corte (C5) faz as rotas antigas responderem 410 e o banco recusar gravação.
 */
export const LEGACY_FINANCE_TITLE_RESOURCE = 'finance' as const;
export const LEGACY_FINANCE_CATALOG_RESOURCES = ['finance-categories', 'finance-cost-centers'] as const;
export const LEGACY_FINANCE_RESOURCES = [LEGACY_FINANCE_TITLE_RESOURCE, ...LEGACY_FINANCE_CATALOG_RESOURCES] as const;

export type LegacyFinanceResource = (typeof LEGACY_FINANCE_RESOURCES)[number];

/** O recurso é um título antigo (o id do registro é o id da parcela no razão). */
export function isLegacyFinanceTitleResource(resource: string): boolean {
  return resource === LEGACY_FINANCE_TITLE_RESOURCE;
}

/** O recurso é qualquer um do financeiro antigo (títulos, categorias ou centros de custo). */
export function isLegacyFinanceResource(resource: string): resource is LegacyFinanceResource {
  return (LEGACY_FINANCE_RESOURCES as readonly string[]).includes(resource);
}
