/**
 * F4-M8b — cliente da declaração de conteúdo (DC-e, modelo 99): cadastro da declaração (a operação de origem), prévia e emissão. Só
 * HTTP: o servidor confere o leiaute (Manual DC-e Anexo I e NT 2024.001), calcula o total e diz se o papel de quem assina está
 * credenciado. A DC-e não tem tributo e não substitui a nota fiscal. Dinheiro em centavos inteiros; quantidade em texto decimal.
 * Emitir é o `POST /api/fiscal/v2/documents` com a origem `declaracao_conteudo` (nenhuma rota de emissão paralela).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { unwrap, type FiscalDocument } from "../api";
import { transportErrorInfo, type TransportErrorInfo, type TransportProblem } from "../transport/api";

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const enc = encodeURIComponent;

export const DCE_EMITTER_ROLES = ["marketplace", "transportadora", "proprio"] as const;
export type DceEmitterRole = (typeof DCE_EMITTER_ROLES)[number];
export const DCE_ROLE_LABEL: Readonly<Record<DceEmitterRole, string>> = { marketplace: "Marketplace", transportadora: "Transportadora", proprio: "Emissão própria" };

export const DCE_TRANSPORT_MODES = ["correios", "conta_propria", "transportadora"] as const;
export type DceTransportMode = (typeof DCE_TRANSPORT_MODES)[number];
export const DCE_MODE_LABEL: Readonly<Record<DceTransportMode, string>> = { correios: "Correios", conta_propria: "Por conta própria", transportadora: "Empresa transportadora" };

export interface DceItem {
  description: string;
  ncm: string | null;
  quantityDec: string;
  unitValueCents: number;
  additionalInfo: string | null;
}

export interface DceDeclarationInput {
  establishmentId: string;
  emitterRole: DceEmitterRole;
  senderPartyId: string | null;
  recipientPartyId: string;
  factDate: string;
  items: DceItem[];
  transport: { mode: DceTransportMode; carrierCnpj: string | null };
  additionalInfo: string | null;
  marketplaceSite: string | null;
}

export interface DceDeclaration extends DceDeclarationInput {
  id: string;
  /** Soma dos valores dos itens, em centavos (conta do servidor). */
  totalCents: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** A declaração como a lista a mostra: `locked` = já tem DC-e emitida e não muda mais. */
export type DceDeclarationView = DceDeclaration & { locked: boolean };

export interface DceIssue {
  code: string;
  field: string;
  message: string;
  source: string;
  severity: "erro" | "aviso";
}

export interface DcePreview {
  declarationId: string;
  previewHash: string;
  factDate: string;
  totalCents: number;
  items: Array<{ nItem: number; description: string; quantityDec: string; unitValueCents: number; valueCents: number }>;
  /** Documentos já mascarados pelo servidor (CPF nunca inteiro). */
  sender: { name: string; document: string };
  recipient: { name: string; document: string };
  issues: DceIssue[];
  /** Por que a DC-e não vai sair agora e o que fazer, como o servidor escreveu (trava da Reforma, R-27-25). */
  warnings?: string[];
  /** Sem erro de regra, sem trava e papel credenciado: só então a emissão é oferecida. */
  canEmit: boolean;
  /** FIX-O16: `emitterUnavailable` = não foi possível perguntar ao emissor agora (≠ credenciamento pendente). */
  role: { role: DceEmitterRole; credentialed: boolean | null; emitterUnavailable?: boolean; step: string | null };
  notice: string;
}

export async function listDceDeclarations(): Promise<{ items: DceDeclarationView[]; total: number }> {
  const data = unwrap<{ items?: DceDeclarationView[]; total?: number } | null>(await api.get("/api/fiscal/v2/dce/declarations", { query: { limit: 50, offset: 0 }, ...OPTIONS }));
  return { items: Array.isArray(data?.items) ? data.items : [], total: typeof data?.total === "number" ? data.total : 0 };
}

export async function createDceDeclaration(input: DceDeclarationInput): Promise<DceDeclarationView> {
  return unwrap<{ declaration: DceDeclarationView }>(await api.post("/api/fiscal/v2/dce/declarations", input, OPTIONS)).declaration;
}

export async function replaceDceDeclaration(id: string, input: DceDeclarationInput): Promise<DceDeclarationView> {
  return unwrap<{ declaration: DceDeclarationView }>(await api.put(`/api/fiscal/v2/dce/declarations/${enc(id)}`, input, OPTIONS)).declaration;
}

/** Prévia da DC-e (nada é gravado nem enviado; vai por POST). */
export async function previewDce(id: string): Promise<DcePreview> {
  return unwrap<{ preview: DcePreview }>(await api.post(`/api/fiscal/v2/dce/declarations/${enc(id)}/preview`, {}, OPTIONS)).preview;
}

/** Emite a partir da declaração guardada no servidor: o corpo leva só o tipo, a origem, o `previewHash` e a chave. */
export async function issueDce(input: { declarationId: string; establishmentId: string; previewHash: string; idempotencyKey: string }): Promise<FiscalDocument> {
  const body = {
    type: "dce",
    establishmentId: input.establishmentId,
    previewHash: input.previewHash,
    idempotencyKey: input.idempotencyKey,
    origin: { kind: "declaracao_conteudo", id: input.declarationId },
  };
  return unwrap<{ document: FiscalDocument }>(await api.post("/api/fiscal/v2/documents", body, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).document;
}

/** Erro de uma ação da DC-e: o mesmo desenho do transporte; os pontos do leiaute (`details.issues`) viram problemas com a fonte. */
export function dceErrorInfo(error: unknown): TransportErrorInfo {
  const base = transportErrorInfo(error);
  const issues = ApiError.from(error).details?.issues;
  if (!Array.isArray(issues)) return base;
  const problems: TransportProblem[] = issues
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
    .map((entry) => ({
      field: typeof entry.field === "string" ? entry.field : "",
      problem: typeof entry.message === "string" ? entry.message : "Dado fora da regra.",
      source: typeof entry.source === "string" ? entry.source : null,
    }));
  return { ...base, problems: [...base.problems, ...problems] };
}

/** "12,50" → 1250 (centavos). Só o texto vira número inteiro: sem float; `null` = não é um valor em reais. */
export function parseMoneyToCents(value: string): number | null {
  const text = value.trim().replace(/\s/gu, "");
  const normalized = text.includes(",") ? text.replace(/\./gu, "").replace(",", ".") : text;
  const match = /^(\d{1,13})(?:\.(\d{1,2}))?$/u.exec(normalized);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Quantidade em texto decimal do servidor (até 11 inteiros e 4 casas), aceitando vírgula; `null` = fora do formato. */
export function parseQuantity(value: string): string | null {
  const text = value.trim().replace(",", ".");
  return /^\d{1,11}(\.\d{1,4})?$/u.test(text) ? text : null;
}
