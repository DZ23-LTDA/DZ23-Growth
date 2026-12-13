/**
 * F4-M8b — cliente do gás canalizado: unidade consumidora (instalação e medidor do contrato) e leituras do medidor. Só HTTP: o servidor
 * confere o leiaute (MOC NFGas 1.00g Anexo I), a leitura (atual ≥ anterior, anterior = última atual) e calcula o consumo. As leituras
 * vão e voltam como TEXTO decimal de 4 casas (`"1234.5000"`): o navegador nunca converte para número nem faz conta com elas.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { collectAllPages, unwrap } from "../api";
import { cadastroErrorInfo, type CadastroErrorInfo } from "../telecom/api";

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const enc = encodeURIComponent;

/** tpInstalacao (campo 64, tabela D30 do MOC NFGas) e tpClasse (campo 66, tabela D31): a tela mostra o código da tabela. */
export const GAS_INSTALLATION_TYPES = ["1", "2", "3"] as const;
export const GAS_CONSUMPTION_CLASSES = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "99"] as const;
/** tpEqp: 1 medidor, 2 conversor. */
export const GAS_EQUIPMENT: ReadonlyArray<readonly [string, string]> = [["1", "Medidor"], ["2", "Conversor"]];
/** tpMedidor: 1 turbina, 2 rotativo, 3 diafragma, 4 ultrassônico. */
export const GAS_METER_TYPES: ReadonlyArray<readonly [string, string]> = [["1", "turbina"], ["2", "rotativo"], ["3", "diafragma"], ["4", "ultrassônico"]];

export interface GasMeter {
  equipmentType: "1" | "2";
  meterType: "1" | "2" | "3" | "4" | null;
  serial: string;
}

export interface GasUnit {
  id: string;
  contractId: string;
  productId: string;
  unitCode: string;
  installationType: "1" | "2" | "3";
  consumptionClass: (typeof GAS_CONSUMPTION_CLASSES)[number];
  classDescription: string | null;
  serviceAddressCityIbge: string;
  cClass: string;
  meter: GasMeter;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type GasUnitInput = Omit<GasUnit, "id" | "contractId" | "rowVersion" | "createdAt" | "updatedAt"> & { expectedRowVersion?: number };

/** Leitura como o servidor guardou: datas AAAA-MM-DD e valores em texto decimal de 4 casas. */
export interface GasReading {
  id: string;
  unitId: string;
  previousReadOn: string;
  previousDec: string;
  readOn: string;
  currentDec: string;
  consumptionDec: string;
  correctionFactorDec: string | null;
  nextReadOn: string;
  createdAt: string;
}

export interface GasReadingInput {
  previousReadOn: string;
  previousDec: string;
  readOn: string;
  currentDec: string;
  correctionFactorDec: string | null;
  nextReadOn: string;
  idempotencyKey: string;
}

export async function listGasUnits(): Promise<GasUnit[]> {
  return collectAllPages(async (offset, limit) => {
    const data = unwrap<{ items?: GasUnit[]; total?: number } | null>(await api.get("/api/fiscal/v2/gas/units", { query: { limit, offset }, ...OPTIONS }));
    const items = Array.isArray(data?.items) ? data.items : [];
    return { items, total: typeof data?.total === "number" ? data.total : items.length };
  });
}

export async function saveGasUnit(contractId: string, input: GasUnitInput): Promise<{ unit: GasUnit; created: boolean }> {
  return unwrap<{ unit: GasUnit; created: boolean }>(await api.put(`/api/fiscal/v2/gas/contracts/${enc(contractId)}/unit`, input, OPTIONS));
}

export async function listGasReadings(unitId: string): Promise<GasReading[]> {
  const data = unwrap<{ items?: GasReading[] } | null>(await api.get(`/api/fiscal/v2/gas/units/${enc(unitId)}/readings`, OPTIONS));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function recordGasReading(unitId: string, input: GasReadingInput): Promise<{ reading: GasReading; replayed: boolean }> {
  return unwrap<{ reading: GasReading; replayed: boolean }>(await api.post(`/api/fiscal/v2/gas/units/${enc(unitId)}/readings`, input, { idempotencyKey: input.idempotencyKey, ...OPTIONS }));
}

/** Texto decimal com ponto ("1234.5") ou vírgula ("1234,5") → o texto do servidor com ponto; `null` = fora do formato (13 inteiros e até 4 casas). */
export function normalizeDecimalText(value: string): string | null {
  const text = value.trim().replace(",", ".");
  return /^\d{1,13}(\.\d{1,4})?$/u.test(text) ? text : null;
}

export interface ReadingErrorInfo extends CadastroErrorInfo {
  /** Última leitura registrada (quando a anterior informada não confere): é o que o servidor manda em `details`. */
  lastReading: { readOn: string; currentDec: string } | null;
}

export function readingErrorInfo(error: unknown): ReadingErrorInfo {
  const base = cadastroErrorInfo(error);
  const details = ApiError.from(error).details;
  const readOn = typeof details?.lastReadOn === "string" ? details.lastReadOn : null;
  const currentDec = typeof details?.lastCurrentDec === "string" ? details.lastCurrentDec : null;
  return { ...base, lastReading: readOn !== null && currentDec !== null ? { readOn, currentDec } : null };
}
