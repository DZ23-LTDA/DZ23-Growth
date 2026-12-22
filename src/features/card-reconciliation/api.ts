/**
 * F5-D7 — cliente da conciliação de cartões (`/api/card-reconciliation/*`, F5-D5): arquivo do adquirente (CSV SINTETICO em
 * base64), casamentos conciliado/divergente/sem par, prévia da baixa no financeiro e confirmação com `previewHash`.
 *
 * Só HTTP: o casamento, a taxa, o líquido e o que pode ser confirmado são do servidor. Dinheiro em centavos inteiros. Nenhum
 * dado de cartão: só NSU, autorização, bandeira, parcela e os 4 últimos dígitos (o servidor recusa arquivo com número de cartão).
 * Só débito e crédito: o Pix é conferido na conciliação bancária da F3 (a rota da D5 não tem Pix).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

export type MatchState = "conciliado" | "divergente" | "sem_par";
export type LineKind = "venda" | "liquidacao" | "cancelamento" | "chargeback";

export interface AcquirerFile {
  id: string;
  acquirerDocument: string;
  fileName: string;
  lineCount: number;
  bankAccountId: string | null;
  createdAt: string;
}

export interface FileSummary { lines: number; conciliado: number; divergente: number; semPar: number; aguardando: number; confirmados: number }

export interface AcquirerLine {
  lineNumber: number;
  kind: LineKind;
  nsu: string;
  authorizationCode: string;
  brand: string;
  method: "debito" | "credito";
  installmentNumber: number;
  installmentsTotal: number;
  grossCents: number;
  mdrFeeCents: number;
  advanceFeeCents: number;
  netCents: number;
  saleDate: string;
  paidDate: string | null;
  cardLast4: string | null;
}

export interface MatchView {
  id: string;
  lineId: string;
  kind: LineKind;
  installmentNumber: number;
  saleId: string | null;
  rule: "nsu_autorizacao" | "valor_data" | "sem_par";
  state: MatchState;
  reasons: string[];
  differenceCents: number;
  expectedGrossCents: number | null;
  confirmedAt: string | null;
  undoneAt: string | null;
  line: AcquirerLine;
}

export interface ConfirmPreview {
  items: Array<{ matchId: string; netCents: number; expenseCents: number; state: MatchState }>;
  totals: { netCents: number; expenseCents: number };
  previewHash: string;
}

export function cardReconErrorMessage(error: unknown): string {
  const failure = ApiError.from(error);
  if (failure.code === "network" || failure.code === "timeout") return "Sem conexão com o servidor. Confira a internet e tente de novo.";
  return failure.message?.trim() || "Não foi possível concluir. Tente de novo em instantes.";
}

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  if (raw && typeof raw === "object" && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const quiet = { skipGlobalErrorHandler: true } as const;
const enc = encodeURIComponent;

export async function listFiles(): Promise<AcquirerFile[]> {
  const data = unwrap<{ items?: AcquirerFile[] }>(await api.get("/api/card-reconciliation/files", { query: { limit: 50 }, ...quiet }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getFile(id: string): Promise<{ file: AcquirerFile; summary: FileSummary }> {
  return unwrap(await api.get(`/api/card-reconciliation/files/${enc(id)}`, quiet));
}

export async function importFile(input: { idempotencyKey: string; fileName: string; contentBase64: string }): Promise<{ file: AcquirerFile; summary: FileSummary; replayed: boolean; duplicateLines: number }> {
  return unwrap(await api.post("/api/card-reconciliation/files", input, quiet));
}

export async function listMatches(query: { fileId: string; state?: MatchState }): Promise<MatchView[]> {
  const data = unwrap<{ items?: MatchView[] }>(await api.get("/api/card-reconciliation/matches", { query: { ...query, limit: 200 }, ...quiet }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function confirmPreview(matchIds: string[]): Promise<ConfirmPreview> {
  return unwrap<{ preview: ConfirmPreview }>(await api.post("/api/card-reconciliation/confirm-preview", { matchIds }, quiet)).preview;
}

export async function confirmMatches(input: { matchIds: string[]; previewHash: string; acceptDivergence?: boolean }): Promise<{ replayed: boolean }> {
  return unwrap(await api.post("/api/card-reconciliation/confirm", input, quiet));
}

/** Arquivo do navegador → base64 (o servidor lê e confere; nada do conteúdo fica na tela). */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Não foi possível ler o arquivo."));
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      resolve(text.slice(text.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}
