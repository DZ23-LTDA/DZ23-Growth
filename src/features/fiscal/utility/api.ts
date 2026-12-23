/**
 * F4-M8b — cliente da prévia e da emissão da NFCom (modelo 62) e da NFGás (modelo 76) a partir do ciclo de um contrato.
 *
 * Só HTTP: quem decide imposto, consumo, estado da nota e prévia é o servidor. Dinheiro em centavos inteiros (`*_cents`), alíquota
 * em partes por milhão (`*_ppm`). O navegador NUNCA calcula imposto nem monta XML: aqui só se lê a prévia e se manda de volta o
 * `previewHash`. Emitir é o `POST /api/fiscal/v2/documents` com a origem `contrato_ciclo` (nenhuma rota de emissão paralela).
 */
import { api } from "@/lib/api";

import { unwrap, type FiscalDocument } from "../api";
import { transportErrorInfo, type TransportErrorInfo, type RuleSource } from "../transport/api";

export type UtilityModel = "nfcom" | "nfgas";

export const UTILITY_MODEL_NAME: Readonly<Record<UtilityModel, string>> = { nfcom: "NFCom", nfgas: "NFGas" };

const PREVIEW_PATH: Readonly<Record<UtilityModel, string>> = {
  nfcom: "/api/fiscal/v2/telecom/nfcom/preview",
  nfgas: "/api/fiscal/v2/gas/nfgas/preview",
};

const OPTIONS = { skipGlobalErrorHandler: true } as const;

/** Um grupo de imposto no leiaute: tag → campos (`*_cents` em centavos, `*_ppm` em partes por milhão, o resto texto). */
export type TagGroup = Record<string, unknown>;

export interface UtilityPreviewItem {
  itemId: string;
  icms: Record<string, TagGroup>;
  pis: TagGroup | null;
  cofins: TagGroup | null;
  ibsCbs: TagGroup | null;
  ibsCbsBaseCents: number;
}

/** A prévia como o servidor devolve: o que a tela mostra; o insumo inteiro e o snapshot ficam no servidor. */
export interface UtilityPreview {
  previewHash: string;
  /** A trava da Reforma vai recusar esta nota (o motivo está nos avisos): a tela não oferece a confirmação. Ausente = não trava. */
  blocked?: true;
  model: UtilityModel;
  origin: { kind: string; id: string };
  factDate: string;
  knownAt: string;
  items: UtilityPreviewItem[];
  totals: { documentCents: number; withheldCents: number; expectedNetCents: number };
  rules: Array<{ id: string; version: number; source: RuleSource }>;
  warnings: string[];
}

export interface CycleRef {
  contractId: string;
  cycleId: string;
  establishmentId: string;
}

/** Prévia dos impostos do ciclo, calculados no servidor (nada é gravado; vai por POST). */
export async function previewUtility(model: UtilityModel, input: CycleRef): Promise<UtilityPreview> {
  return unwrap<UtilityPreview>(await api.post(PREVIEW_PATH[model], { contractId: input.contractId, cycleId: input.cycleId, establishmentId: input.establishmentId }, OPTIONS));
}

/** O identificador da origem `contrato_ciclo` no corpo da emissão: `<contrato>:<ciclo>`. */
export const cycleOriginId = (contractId: string, cycleId: string): string => `${contractId}:${cycleId}`;

/** Emite a partir do ciclo guardado no servidor: o corpo leva só o tipo, a origem, o `previewHash` e a chave. */
export async function issueUtility(model: UtilityModel, input: CycleRef & { previewHash: string; idempotencyKey: string }): Promise<FiscalDocument> {
  const body = {
    type: model,
    establishmentId: input.establishmentId,
    previewHash: input.previewHash,
    idempotencyKey: input.idempotencyKey,
    origin: { kind: "contrato_ciclo", id: cycleOriginId(input.contractId, input.cycleId) },
  };
  return unwrap<{ document: FiscalDocument }>(await api.post("/api/fiscal/v2/documents", body, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).document;
}

/** Erro de uma ação da NFCom ou da NFGás: o mesmo desenho do transporte (problemas, lacunas, prévia vencida, incerteza de rede). */
export type UtilityErrorInfo = TransportErrorInfo;
export const utilityErrorInfo = transportErrorInfo;
