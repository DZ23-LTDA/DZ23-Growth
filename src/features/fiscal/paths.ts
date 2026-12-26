/**
 * F4-I1: endereços da área fiscal. Um só lugar para quem liga uma tela a outra (a lista leva ao detalhe da nota; a
 * lista vazia leva às vendas e à configuração da emissão).
 */
export const FISCAL_PATH = "/dashboard/fiscal";
export const SALES_PATH = "/dashboard/vendas";
/** Configurações fiscais (F4-I5): certificado A1, regime, ambiente, regras e o que falta para emitir. */
export const FISCAL_SETUP_PATH = "/dashboard/configuracoes/fiscal";

/** Aba "Recebidas" (F4-I4) de Notas fiscais; `filtro` abre já filtrada (`a_manifestar`, `vence_7_dias` ou `sem_conta`). */
export const FISCAL_RECEIVED_PATH = `${FISCAL_PATH}?aba=recebidas`;
export const fiscalReceivedPath = (filter?: "a_manifestar" | "vence_7_dias" | "sem_conta"): string => (filter ? `${FISCAL_RECEIVED_PATH}&filtro=${filter}` : FISCAL_RECEIVED_PATH);

/** R27-AVISO: Notas fiscais já com a lista das vendas de antes da virada sem nota. */
export const PENDING_PARAM = "pendencia";
export const YEAR_END_PENDING = "vendas-sem-nota";
export const FISCAL_YEAR_END_PATH = `${FISCAL_PATH}?${PENDING_PARAM}=${YEAR_END_PENDING}`;
/** R27: Notas fiscais já com a lista dos clientes sem tipo de comprador. */
export const BUYERS_PENDING = "tipo-de-comprador";
export const FISCAL_BUYERS_PATH = `${FISCAL_PATH}?${PENDING_PARAM}=${BUYERS_PENDING}`;

export const fiscalDocumentPath = (id: string): string => `${FISCAL_PATH}/${encodeURIComponent(id)}`;

/** Onde a pessoa resolve uma pendência de configuração: a seção certa (`#certificado`…), já no estabelecimento certo. */
export const fiscalSetupLink = (anchor: string, establishmentId?: string): string => `${FISCAL_SETUP_PATH}${establishmentId ? `?estabelecimento=${encodeURIComponent(establishmentId)}` : ""}#${anchor}`;
