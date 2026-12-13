/**
 * F4-M8b — cliente do cadastro da NFCom: perfil de cada serviço do catálogo (cClass de 7 dígitos da tabela oficial, pré-pago, unidade,
 * FUST/FUNTTEL) e assinante de cada contrato. Só HTTP: o servidor confere o leiaute (MOC NFCom 1.00a Anexo I) e a versão; a tela
 * manda a versão que leu e trata o 409 recarregando o cadastro.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { collectAllPages, unwrap } from "../api";
import { utilityErrorInfo, type UtilityErrorInfo } from "../utility/api";

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const enc = encodeURIComponent;

/** tpAssinante (campo 63 do MOC NFCom). */
export const NFCOM_SUBSCRIBER_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["1", "Comercial"], ["2", "Industrial"], ["3", "Residencial"], ["4", "Produtor rural"], ["5", "Órgão público estadual"], ["6", "Prestador de telecomunicações"],
  ["7", "Missões diplomáticas"], ["8", "Igrejas e templos"], ["99", "Outros"],
];

/** tpServUtil (campo 64 do MOC NFCom). */
export const NFCOM_SERVICE_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["1", "Telefonia"], ["2", "Comunicação de dados"], ["3", "TV por assinatura"], ["4", "Provimento de acesso à internet"], ["5", "Multimídia"], ["6", "Outros"], ["7", "Vários serviços"],
];

/** uMed (campo 97 do MOC NFCom). */
export const NFCOM_UNITS: ReadonlyArray<readonly [string, string]> = [["1", "Minuto"], ["2", "MB"], ["3", "GB"], ["4", "Unidade"]];

export interface NfcomProfile {
  id: string;
  productId: string;
  cClass: string;
  prepaid: boolean;
  unit: "1" | "2" | "3" | "4";
  fustFunttel: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface NfcomSubscriber {
  id: string;
  contractId: string;
  subscriberCode: string;
  subscriberType: string;
  serviceType: string;
  serviceAddressCityIbge: string;
  mainTerminal: string | null;
  mainTerminalUf: string | null;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type NfcomProfileInput = Pick<NfcomProfile, "cClass" | "prepaid" | "unit" | "fustFunttel"> & { expectedRowVersion?: number };
export type NfcomSubscriberInput = Pick<NfcomSubscriber, "subscriberCode" | "subscriberType" | "serviceType" | "serviceAddressCityIbge"> & {
  mainTerminal?: string | null;
  mainTerminalUf?: string | null;
  expectedRowVersion?: number;
};

interface Page<T> {
  items: T[];
  total: number;
}

function page<T>(raw: unknown): Page<T> {
  const data = unwrap<Partial<Page<T>> | null>(raw);
  return { items: Array.isArray(data?.items) ? data.items : [], total: typeof data?.total === "number" ? data.total : 0 };
}

export async function listNfcomProfiles(): Promise<NfcomProfile[]> {
  return collectAllPages(async (offset, limit) => page<NfcomProfile>(await api.get("/api/fiscal/v2/telecom/product-profiles", { query: { limit, offset }, ...OPTIONS })));
}

export async function saveNfcomProfile(productId: string, input: NfcomProfileInput): Promise<{ profile: NfcomProfile; created: boolean }> {
  return unwrap<{ profile: NfcomProfile; created: boolean }>(await api.put(`/api/fiscal/v2/telecom/product-profiles/${enc(productId)}`, input, OPTIONS));
}

export async function listNfcomSubscribers(): Promise<NfcomSubscriber[]> {
  return collectAllPages(async (offset, limit) => page<NfcomSubscriber>(await api.get("/api/fiscal/v2/telecom/subscribers", { query: { limit, offset }, ...OPTIONS })));
}

export async function saveNfcomSubscriber(contractId: string, input: NfcomSubscriberInput): Promise<{ subscriber: NfcomSubscriber; created: boolean }> {
  return unwrap<{ subscriber: NfcomSubscriber; created: boolean }>(await api.put(`/api/fiscal/v2/telecom/subscribers/${enc(contractId)}`, input, OPTIONS));
}

export interface CadastroErrorInfo extends UtilityErrorInfo {
  /** 409 de versão: o cadastro mudou depois que a pessoa abriu — recarregar e repetir. */
  versionConflict: boolean;
  /** Campo do leiaute que o servidor apontou (`details.field`), quando houver. */
  field: string | null;
}

const VERSION_CODES = new Set(["NFCOM_VERSION_CONFLICT", "GAS_VERSION_CONFLICT"]);

/** Erro de gravação de um cadastro: lacunas e problemas como no restante, mais a versão desatualizada e o campo apontado. */
export function cadastroErrorInfo(error: unknown): CadastroErrorInfo {
  const base = utilityErrorInfo(error);
  const failure = ApiError.from(error);
  const field = typeof failure.details?.field === "string" ? failure.details.field : null;
  return { ...base, versionConflict: base.serverCode !== null && VERSION_CODES.has(base.serverCode), field };
}
