/**
 * F4-M8a — rótulos e pequenas leituras das telas de transporte. Aqui só se formata e se organiza o que o servidor mandou:
 * nenhuma conta de imposto, nenhuma chave de acesso montada.
 */
import { accessKeyMatchesModel, type FiscalDocumentModel } from "../../../../backend/shared/src/fiscal-document-models";
import { normalizeFiscalCode } from "../../../../backend/shared/src/fiscal-codes";

import type { FiscalDocument, FiscalStatus } from "../api";

import type { RuleSource, TransportOsService, TransportPartyRole, TransportServiceKind, TransportServiceType, TransportTaker } from "./api";

export const KIND_LABEL: Record<TransportServiceKind, string> = {
  carga: "Carga (CT-e)",
  carga_simplificado: "Carga simplificada (CT-e Simplificado)",
  pessoas_valores: "Pessoas e valores (CT-e OS)",
};

export const SERVICE_TYPE_LABEL: Record<TransportServiceType, string> = {
  normal: "Normal",
  subcontratacao: "Subcontratação",
  redespacho: "Redespacho",
  redespacho_intermediario: "Redespacho intermediário",
  vinculado_multimodal: "Vinculado a serviço multimodal",
};

export const OS_SERVICE_LABEL: Record<TransportOsService, string> = {
  transporte_pessoas: "Transporte de pessoas",
  transporte_valores: "Transporte de valores",
  excesso_bagagem: "Excesso de bagagem",
};

export const TAKER_LABEL: Record<TransportTaker, string> = {
  remetente: "Remetente",
  expedidor: "Expedidor",
  recebedor: "Recebedor",
  destinatario: "Destinatário",
  outro: "Outra pessoa",
};

export const PARTY_ROLE_LABEL: Record<TransportPartyRole, string> = {
  remetente: "Remetente",
  expedidor: "Expedidor",
  recebedor: "Recebedor",
  destinatario: "Destinatário",
  tomador_outro: "Tomador (outra pessoa)",
};

export const UFS = ["AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"] as const;

/** Unidades da quantidade da carga (`infQ/cUnid` do leiaute): a tela só pede o peso bruto, em kg. */
export const CARGO_UNIT_KG = "01" as const;
export const CARGO_MEASURE = "PESO BRUTO";

/** Situações em que a nota não vale mais (nada em andamento): a prestação ou o manifesto voltam a poder ser alterados. */
const DEAD: readonly FiscalStatus[] = ["rejeitada", "denegada", "erro_envio", "cancelada"];

export interface OriginDocuments {
  /** Nota em andamento ou autorizada: trava a edição da operação de origem. */
  live: FiscalDocument | null;
  /** Última tentativa (viva ou não): é o que a linha mostra. */
  last: FiscalDocument | null;
}

/** Liga as notas à operação de origem pelo `origin.id`; entre as vivas vale a mais recente, senão a última tentativa. */
export function documentsByOrigin(documents: readonly FiscalDocument[]): Map<string, OriginDocuments> {
  const groups = new Map<string, FiscalDocument[]>();
  for (const document of documents) groups.set(document.origin.id, [...(groups.get(document.origin.id) ?? []), document]);
  const newest = (list: FiscalDocument[]) => [...list].sort((a, b) => b.attempt - a.attempt || b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  const result = new Map<string, OriginDocuments>();
  for (const [id, list] of groups) {
    const live = newest(list.filter((item) => !DEAD.includes(item.status)));
    result.set(id, { live, last: live ?? newest(list) });
  }
  return result;
}

/** "GO → SP" a partir das UFs que o servidor guardou. */
export const routeText = (startUf: string, endUf: string): string => `${startUf} → ${endUf}`;

/** 120000 → "1.200,00" para o campo de valor; só formatação. */
export const centsToInput = (cents: number): string => (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Código IBGE de 7 dígitos como a tabela oficial escreve; `null` = não é um código. */
export const ibgeOf = (value: string): string | null => normalizeFiscalCode("ibge_municipio", value.trim());

/** Chaves de acesso coladas (uma por linha, ou separadas por vírgula, espaço ou ponto e vírgula), sem repetição. */
export function parseKeys(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/u).map((item) => item.replace(/\D/gu, "")).filter((item) => item !== ""))];
}

/** Chaves que não fecham como chave do modelo (44 posições, dígito verificador e modelo nas posições 21–22). */
export const invalidKeys = (keys: readonly string[], model: FiscalDocumentModel): string[] => keys.filter((key) => !accessKeyMatchesModel(key, model));

/** CPF e documentos: só dígitos, para comparar sem máscara. */
export const digitsOnly = (value: string): string => value.replace(/\D/gu, "");

/** Data de hoje no fuso de Brasília (AAAA-MM-DD), para o padrão do campo de data. Só sugere: quem confere é o servidor. */
export function todayBr(now: Date = new Date()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Origem de uma regra de imposto como o servidor a descreveu: "Aguardando o ato oficial" quando não há ato; só texto. */
export function sourceText(rule: { source: RuleSource }): string {
  const { source } = rule;
  if (source.status === "pendente_fonte") return "Aguardando o ato oficial";
  if (source.status === "configurada_empresa") return `${source.label} · ${source.validatedBy ? "validada pelo contador" : "ainda não validada pelo contador"}`;
  return source.label;
}