/**
 * F4-L1 (telas) — notas do sistema anterior: SÓ LEITURA, pela API antiga que a L1 manteve (`GET /api/fiscal/documents`, a nota e o
 * download do XML/DANFE). Escrever, cancelar e enviar certificado por aquelas rotas respondem 410; emitir e cancelar é pelo caminho
 * novo (`/api/fiscal/v2/*`). Este arquivo não tem nenhuma chamada de escrita (a varredura `sem-imposto-no-navegador` confere).
 *
 * A resposta antiga traz a situação crua do emissor antigo e a resposta crua dele (`providerResponse`): a tela só LÊ número, série,
 * chave e valor dali, para mostrar; não calcula nem monta nada. FIX-O9 (d): a tela pede `?legacy=true` e o servidor devolve só as
 * notas do sistema anterior (`model_version` 1), por cursor. FIX-O16 (I-2): a rota antiga só enxerga as notas antigas, com ou sem o parâmetro.
 */
import { api } from "@/lib/api";

import { toCents } from "../../../../backend/shared/src/money";
import { unwrap } from "../api";

/** FIX-O9 (d): quantas notas antigas por página (o servidor devolve o cursor da próxima em `meta.nextCursor`). */
export const LEGACY_PAGE_SIZE = 50;

export interface LegacyDocument {
  id: string;
  providerId: string;
  /** nfe, nfce, nfse, cte ou mdfe. */
  type: string;
  reference: string;
  /** Situação crua do emissor antigo (`autorizado`, `cancelado`…). */
  status: string;
  providerHttpStatus: number;
  providerResponse: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  cancelledAt?: string;
}

export interface LegacyPage {
  /** Só as notas do sistema anterior (o servidor filtra: `model_version` 1), da mais nova para a mais antiga. */
  items: LegacyDocument[];
  /** Cursor da próxima página (`meta.nextCursor`); `null` no fim. */
  nextCursor: string | null;
}

const enc = encodeURIComponent;

/** FIX-O9 (d): `GET /api/fiscal/documents?legacy=true` — só as notas antigas, paginadas por cursor. */
export async function listLegacyPage(cursor: string | null): Promise<LegacyPage> {
  const raw = await api.get("/api/fiscal/documents", {
    query: { legacy: "true", limit: LEGACY_PAGE_SIZE, ...(cursor ? { cursor } : {}) }, skipGlobalErrorHandler: true,
  });
  const data = unwrap<LegacyDocument[] | null>(raw);
  const meta = raw && typeof raw === "object" && "meta" in raw ? (raw as { meta?: { nextCursor?: unknown } }).meta : undefined;
  return { items: Array.isArray(data) ? data : [], nextCursor: typeof meta?.nextCursor === "string" && meta.nextCursor !== "" ? meta.nextCursor : null };
}

export type LegacyArtifactKind = "xml" | "danfe";

/** O arquivo da nota antiga (XML ou DANFE em PDF), como a API antiga o entrega. */
export async function fetchLegacyArtifact(id: string, kind: LegacyArtifactKind): Promise<Blob> {
  return (await api.get(`/api/fiscal/documents/${enc(id)}/artifacts/${kind}`, { responseType: "blob", skipGlobalErrorHandler: true })) as Blob;
}

export interface LegacyPresentation {
  number: string | null;
  series: string | null;
  accessKey: string | null;
  /** Valor da nota em centavos, quando a resposta do emissor antigo trouxe. */
  totalCents: number | null;
}

/** A resposta do emissor antigo pode vir com a nota dentro de `documents[0]`. */
function primaryResponse(value: Record<string, unknown>): Record<string, unknown> {
  const documents = value.documents;
  const first = Array.isArray(documents) ? documents[0] : undefined;
  return first && typeof first === "object" && !Array.isArray(first) ? { ...value, ...(first as Record<string, unknown>) } : value;
}

function text(source: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function cents(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  if (typeof value !== "string" && typeof value !== "number") return null;
  try {
    return toCents(value);
  } catch {
    return null;
  }
}

export function legacyPresentation(document: LegacyDocument): LegacyPresentation {
  const response = primaryResponse(document.providerResponse ?? {});
  return {
    number: text(response, "numero", "numero_rps"),
    series: text(response, "serie"),
    accessKey: text(response, "chave_nfe", "chave"),
    totalCents: cents(response, "valor_total"),
  };
}
