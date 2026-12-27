/**
 * F4-I3 — rótulos e formatação das telas de "emitir nota". Aqui só se formata o que o servidor mandou: nenhuma conta de
 * imposto (a alíquota vem em partes por milhão e só é escrita como porcentagem).
 */
import type { FiscalEnvironment, FiscalProviderId, IssueDocumentType, IssueStatus } from "./api";

export const MODEL_NAME: Record<IssueDocumentType, string> = {
  nfe: "NF-e",
  nfce: "NFC-e",
  nfse: "NFS-e",
  nfse_nacional: "NFS-e Nacional",
};

export const MODEL_CHOICE: Record<IssueDocumentType, string> = {
  nfe: "NF-e — produtos",
  nfce: "NFC-e — consumidor",
  nfse: "NFS-e — serviços (prefeitura)",
  nfse_nacional: "NFS-e Nacional — serviços",
};

export const STATUS_LABEL: Record<IssueStatus, string> = {
  rascunho: "Rascunho",
  enviando: "Processando…",
  processando: "Processando…",
  autorizada: "Autorizada",
  rejeitada: "Rejeitada — veja o motivo",
  denegada: "Denegada",
  cancelamento_pendente: "Cancelamento em andamento",
  cancelada: "Cancelada",
  erro_envio: "Não chegou ao emissor",
  situacao_incerta: "Situação incerta — consultando",
  em_contingencia: "Em contingência",
};

export type StatusTone = "ok" | "wait" | "bad" | "neutral";

export const STATUS_TONE: Record<IssueStatus, StatusTone> = {
  rascunho: "neutral",
  enviando: "wait",
  processando: "wait",
  autorizada: "ok",
  rejeitada: "bad",
  denegada: "bad",
  cancelamento_pendente: "wait",
  cancelada: "neutral",
  erro_envio: "bad",
  situacao_incerta: "wait",
  em_contingencia: "wait",
};

export const ENVIRONMENT_SEAL: Record<FiscalEnvironment, string> = {
  simulacao: "Simulação — sem valor fiscal",
  homologacao: "Homologação — sem valor fiscal",
  producao: "Produção — nota com valor fiscal",
};

export const PROVIDER_LABEL: Record<FiscalProviderId, string> = {
  open_notas_br: "Emissor do DZ23",
  focus_nfe: "Focus NFe (reserva)",
};

export const TAX_LABEL: Record<string, string> = {
  icms: "ICMS",
  icms_st: "ICMS-ST",
  icms_difal: "DIFAL",
  fcp: "FCP",
  ipi: "IPI",
  pis: "PIS",
  cofins: "COFINS",
  iss: "ISS",
  irrf: "IRRF",
  csll: "CSLL",
  inss: "INSS",
  pis_retido: "PIS retido",
  cofins_retido: "COFINS retido",
  cbs: "CBS",
  ibs_uf: "IBS (estado)",
  ibs_mun: "IBS (município)",
  is: "Imposto Seletivo",
};

export const taxLabel = (kind: string): string => TAX_LABEL[kind] ?? kind.toUpperCase();

/** 180000 ppm → "18 %"; 16500 ppm → "1,65 %". Só escrita: a alíquota é a do servidor. */
export function percentFromPpm(ppm: number): string {
  return `${(ppm / 10_000).toLocaleString("pt-BR", { maximumFractionDigits: 4 })} %`;
}

/** CNPJ de 14 posições (alfanumérico aceito) com a máscara: "11222333000181" → "11.222.333/0001-81". */
export function formatCnpj(cnpj: string): string {
  return /^[0-9A-Z]{14}$/u.test(cnpj) ? `${cnpj.slice(0, 2)}.${cnpj.slice(2, 5)}.${cnpj.slice(5, 8)}/${cnpj.slice(8, 12)}-${cnpj.slice(12)}` : cnpj;
}

/** "NF-e nº 123 · série 1" ou, sem número ainda, só o modelo. */
export function noteTitle(type: IssueDocumentType, number: string | null, series: string | null): string {
  if (!number) return MODEL_NAME[type];
  return `${MODEL_NAME[type]} nº ${number}${series ? ` · série ${series}` : ""}`;
}

const ITEM_UUID_IN_TEXT = /\bItem ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/giu;

/**
 * FIX-O15 (2b): a lacuna do servidor nasce como "Item <id>: informe o CST…" e o id é interno (um uuid). A tela mostra o nome do
 * item quando a operação o conhece (`itemLabels`: id → descrição) e, sem ele, "Item da nota" — o mesmo critério da FIX-O13 no
 * detalhe do cálculo: o id nunca aparece. Só troca texto; o servidor continua sendo quem diz o que falta.
 */
export function gapMessageText(gap: { itemId: string | null; message: string }, itemLabels: Record<string, string> = {}): string {
  const labelOf = (id: string): string => itemLabels[id]?.trim() || "Item da nota";
  const text = gap.itemId ? gap.message.split(`Item ${gap.itemId}`).join(labelOf(gap.itemId)) : gap.message;
  return text.replace(ITEM_UUID_IN_TEXT, (_match, id: string) => labelOf(id));
}

export const documentPath = (id: string): string => `/dashboard/fiscal/${encodeURIComponent(id)}`;