import { formatInstant, type InstantZone } from "@/lib/instante";

import { FISCAL_MODEL_INFO } from "../../../backend/shared/src/fiscal-document-models";

import type { FiscalDocumentModel, FiscalModelsInfo, ReserveChoice } from "./api";

type Provider = FiscalModelsInfo["provider"];

/**
 * F7-ON-AUTO (DEC-79): o emissor é ligado sozinho pelo DZ23. `desconhecido`: o servidor não conseguiu dizer — nunca vira "pronto" nem "falta".
 * `demorando`: mais de 1 hora na espera, sem erro. `atencao_propria`: a conexão que a própria empresa fez parou. `atencao_dz23`: a conta ligada pelo DZ23 parou.
 */
export type IssuerState = "desligado" | "falhou" | "atencao_propria" | "atencao_dz23" | "preparando" | "demorando" | "simulacao" | "desconhecido" | "pronto";

export function issuerState(provider: Provider): IssuerState {
  if (provider.mode === "desligado" || provider.setup?.status === "desligado") return "desligado";
  if (provider.setup?.status === "atencao") return provider.setup.attention === "propria" ? "atencao_propria" : "atencao_dz23";
  if (provider.setup?.status === "falhou") return "falhou";
  if (provider.setup?.status === "preparando" || provider.setup?.status === "demorando") return provider.setup.status;
  if (provider.mode === "simulador" || provider.simulated) return "simulacao";
  return provider.setup ? "pronto" : "desconhecido";
}

export const ISSUER_STATE_TEXT: Readonly<Record<IssuerState, string>> = {
  desligado: "O emissor de notas está desligado neste sistema. Fale com o suporte do DZ23.",
  falhou: "Não foi possível preparar o emissor. O DZ23 continua tentando sozinho; se passar de um dia, fale com o suporte do DZ23.",
  atencao_propria: "A conexão que a sua empresa fez com o emissor não está funcionando. Abra Integrações, teste a conexão e, se falhar de novo, informe a chave atual. Vendas e notas continuam salvas.",
  atencao_dz23: "O emissor desta empresa precisa de atenção do DZ23 e as notas podem não sair agora. Fale com o suporte do DZ23. Vendas e notas continuam salvas.",
  preparando: "Preparando o emissor. Costuma levar poucos minutos e você não precisa fazer nada.",
  demorando: "O emissor está demorando mais que o normal para ficar pronto. O DZ23 continua preparando e você não precisa fazer nada. Vendas continuam salvas.",
  simulacao: "Emissor em simulação: as notas não têm valor fiscal.",
  desconhecido: "Não deu para conferir o emissor agora. Tente de novo em alguns minutos.",
  pronto: "Emissor pronto.",
};

/** Estados que impedem emitir e pedem alguém: entram em "Falta configurar". */
export const ISSUER_BLOCKED: ReadonlySet<IssuerState> = new Set<IssuerState>(["desligado", "falhou", "atencao_propria", "atencao_dz23"]);

const labels = (models: readonly string[]) => models.map((model) => FISCAL_MODEL_INFO[model as FiscalDocumentModel]?.label ?? model).join(", ");

/** Os modelos que a empresa usa e que saem pelo emissor do DZ23 (os que vão pela reserva ficam de fora). */
function ownModels(info: FiscalModelsInfo, reserve: ReserveChoice | null): string[] {
  const used = [...info.primary, ...info.more];
  if (reserve?.fiscalProviderOverride !== "focus_nfe") return used;
  const byReserve = reserve.fiscalProviderModels;
  return byReserve === null ? [] : used.filter((model) => !byReserve.includes(model));
}

/** Todas as notas da empresa saem pela reserva: a situação do emissor do DZ23 não diz nada sobre elas. */
export function usesOnlyReserve(info: FiscalModelsInfo, reserve: ReserveChoice | null): boolean {
  if (reserve?.fiscalProviderOverride !== "focus_nfe") return false;
  return reserve.fiscalProviderModels === null || (info.primary.length > 0 && ownModels(info, reserve).length === 0);
}

export interface ProductionView {
  /** Tipos de nota que já saem valendo, com o nome que a pessoa conhece; `null` = nenhum que dê para afirmar. */
  released: string | null;
  /** O que ainda falta ou não se sabe; `null` = nada a avisar. */
  notice: string | null;
}

/**
 * Produção confirmada pela pessoa não é produção valendo: isso depende de o emissor liberar, tipo de nota por tipo de nota, e o DZ23 só confere a
 * matriz. Consultar e cancelar nota que já existe não depende disto.
 */
export function productionView(info: FiscalModelsInfo, establishment: { isHeadOffice?: boolean }, reserve: ReserveChoice | null, zone: InstantZone): ProductionView {
  const production = info.provider.setup?.production;
  if (!production) return { released: null, notice: "Não deu para conferir se a emissão valendo já foi liberada." };
  if (establishment.isHeadOffice === false) {
    return { released: null, notice: "A liberação da emissão valendo é conferida só para a matriz. Nesta filial, a resposta vem na hora de emitir: se não estiver liberada, a nota não sai e a venda continua salva." };
  }
  if (production.status === "nao_conferida") {
    const last = production.checkedAt ? `A última conferência foi em ${formatInstant(production.checkedAt, zone)}.` : "Ainda não houve nenhuma conferência.";
    return { released: null, notice: `Não deu para conferir agora se a emissão valendo está liberada. ${last} O DZ23 confere de novo sozinho; ao emitir, se não estiver liberada, a nota não sai e a venda continua salva.` };
  }
  const own = ownModels(info, reserve);
  const released = own.filter((model) => production.released.includes(model));
  const waiting = own.filter((model) => !production.released.includes(model));
  if (released.length > 0) return { released: labels(released), notice: waiting.length > 0 ? `Ainda sem liberação para valer: ${labels(waiting)}.` : null };
  const missing = production.missing.length > 0 ? ` Falta: ${production.missing.join(", ")}.` : "";
  return { released: null, notice: `A emissão valendo ainda não foi liberada. Até lá, nenhuma nota com valor fiscal sai e as vendas continuam salvas.${missing}` };
}
