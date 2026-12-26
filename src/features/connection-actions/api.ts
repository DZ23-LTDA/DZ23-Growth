/**
 * F7-FIX-K4F: o pedido de uma IA que ficou sem resultado, e a pessoa que confere por fora e responde.
 *   GET  /api/connection-operations?situacao=duvida|historico&limit=   → { itens, haMais }
 *   GET  /api/connection-operations/:id                                → um pedido
 *   POST /api/connection-operations/:id/resolve                        { aconteceu, motivo }
 * Quem decide o que cada pessoa vê, o que pode ser dito e a partir de quando é o servidor.
 */
import { api } from "@/lib/api";
import { formatInstant, type InstantZone } from "@/lib/instante";
import { ApiError } from "@/lib/http/ApiError";

export type AiRequestSituation = "aguardando" | "precisa_toque" | "em_andamento" | "concluida" | "falhou" | "incerto" | "cancelado" | "expirado" | "mudou";
export type AiRequestView = "duvida" | "historico";

export interface AiRequest {
  pedido: string;
  situacao: AiRequestSituation;
  titulo: string;
  resumo: string;
  valorCents: number | null;
  efeitos: string[];
  destinatarios: string[];
  mensagem: string;
  conexao: string;
  quando: string | null;
  conferir: { deFora: string | null; tela: string | null } | null;
  /** Até esta hora a ação ainda pode estar rodando. Vazio: "não aconteceu" já é aceito. */
  naoAconteceuApos: string | null;
  conferencia: { quando: string; quem: string; aconteceu: boolean } | null;
  pedidoEmDuvida?: string;
}

export interface AiRequestList { itens: AiRequest[]; haMais: boolean }

export const AI_REQUESTS_PATH = "/dashboard/desenvolvedores/pedidos-das-ias";
export const aiRequestPath = (id: string): string => `${AI_REQUESTS_PATH}?pedido=${encodeURIComponent(id)}`;

export const SITUATION_LABELS: Record<AiRequestSituation, string> = {
  aguardando: "Esperando a confirmação",
  precisa_toque: "Esperando o seu toque",
  em_andamento: "Em andamento",
  concluida: "Aconteceu",
  falhou: "Não aconteceu",
  incerto: "Sem resultado",
  cancelado: "Cancelado",
  expirado: "Passou do prazo",
  mudou: "O registro mudou",
};

/** Os mesmos limites do servidor. */
export const REASON_MIN = 5;
export const REASON_MAX = 500;

const BASE = "/api/connection-operations";
const QUIET = { skipGlobalErrorHandler: true } as const;

export async function listAiRequests(situacao: AiRequestView, limit: number): Promise<AiRequestList> {
  const data = (await api.get<{ data?: Partial<AiRequestList> }>(BASE, { query: { situacao, limit }, ...QUIET }))?.data;
  // O que não é lista é resposta quebrada, nunca "nada para conferir".
  if (!Array.isArray(data?.itens)) throw new Error("Resposta do servidor sem a lista de pedidos.");
  return { itens: data.itens, haMais: data.haMais === true };
}

export async function getAiRequest(id: string): Promise<AiRequest> {
  const data = (await api.get<{ data?: AiRequest }>(`${BASE}/${encodeURIComponent(id)}`, QUIET))?.data;
  if (!data?.pedido) throw new Error("Resposta do servidor sem o pedido.");
  return data;
}

export async function resolveAiRequest(id: string, answer: { aconteceu: boolean; motivo: string }): Promise<AiRequest> {
  const data = (await api.post<{ data?: AiRequest }>(`${BASE}/${encodeURIComponent(id)}/resolve`, answer, QUIET))?.data;
  if (!data?.pedido) throw new Error("Resposta do servidor sem o pedido.");
  return data;
}

export const isRefused = (error: unknown): boolean => error instanceof ApiError && (error.httpStatus === 403 || error.httpStatus === 404);

export function aiRequestErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "network" || error.code === "timeout") return "Sem resposta do servidor. Confira a internet e tente de novo: a resposta não é gravada duas vezes.";
    if (isRefused(error)) return "Você não tem mais acesso a este pedido.";
    if (error.httpStatus !== undefined && error.httpStatus < 500 && error.message) return error.message;
  }
  return "Não foi possível gravar agora. Tente de novo em instantes.";
}

/** "14:33" no relógio da empresa: o minuto em que já pode, arredondado para cima. */
export function releaseTime(iso: string, zone: InstantZone): string {
  return formatInstant(Math.ceil(Date.parse(iso) / 60_000) * 60_000, zone, "hora");
}
