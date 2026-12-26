/**
 * F7-FIX-K4F: o pedido de uma IA que ficou sem resultado, e a pessoa que confere por fora e responde.
 *   GET  /api/connection-operations?situacao=duvida|historico&limit=&depois=   → { itens, haMais, proxima }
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
  /** O DZ23 já gravou a ação, e quando. No pedido sem resultado, só "aconteceu" é aceito. */
  efeitoGravadoEm: string | null;
  conferencia: { quando: string; quem: string; aconteceu: boolean } | null;
  pedidoEmDuvida?: string;
}

/** `proxima`: o que mandar para receber a página seguinte. Vazio: acabou. */
export interface AiRequestList { itens: AiRequest[]; haMais: boolean; proxima: string | null }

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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const isInstant = (value: unknown): boolean => value === null || (isText(value) && !Number.isNaN(Date.parse(value)));

/**
 * O que a tela usa para decidir está inteiro? Campo que falta não vira "pode responder", nem "nada para conferir": vira erro, com "Tentar de novo".
 */
const isRequest = (value: unknown): value is AiRequest => isRecord(value) && isText(value.pedido) && value.pedido !== "" && isText(value.situacao) && Object.hasOwn(SITUATION_LABELS, value.situacao)
    && [value.titulo, value.resumo, value.mensagem, value.conexao].every(isText) && isTexts(value.efeitos) && isTexts(value.destinatarios)
    && (value.valorCents === null || Number.isSafeInteger(value.valorCents)) && [value.quando, value.naoAconteceuApos, value.efeitoGravadoEm].every(isInstant)
    && (value.conferir === null || (isRecord(value.conferir) && [value.conferir.deFora, value.conferir.tela].every((item) => item === null || isText(item))))
    && (value.conferencia === null || (isRecord(value.conferencia) && isText(value.conferencia.quando) && isInstant(value.conferencia.quando) && isText(value.conferencia.quem) && typeof value.conferencia.aconteceu === "boolean"));

function readRequest(value: unknown): AiRequest {
  if (!isRequest(value)) throw new Error("Resposta do servidor com o pedido incompleto.");
  return value;
}

export async function listAiRequests(situacao: AiRequestView, limit: number, depois?: string): Promise<AiRequestList> {
  const data = (await api.get<{ data?: { itens?: unknown; proxima?: unknown } }>(BASE, { query: { situacao, limit, ...(depois === undefined ? {} : { depois }) }, ...QUIET }))?.data;
  // O que não é lista é resposta quebrada, nunca "nada para conferir".
  if (!Array.isArray(data?.itens)) throw new Error("Resposta do servidor sem a lista de pedidos.");
  const proxima = isText(data.proxima) && data.proxima !== "" ? data.proxima : null;
  return { itens: data.itens.map(readRequest), haMais: proxima !== null, proxima };
}

export async function getAiRequest(id: string): Promise<AiRequest> {
  return readRequest((await api.get<{ data?: unknown }>(`${BASE}/${encodeURIComponent(id)}`, QUIET))?.data);
}

export async function resolveAiRequest(id: string, answer: { aconteceu: boolean; motivo: string }): Promise<AiRequest> {
  return readRequest((await api.post<{ data?: unknown }>(`${BASE}/${encodeURIComponent(id)}/resolve`, answer, QUIET))?.data);
}

/** Alguém disse que não aconteceu, e a ação terminou depois. */
export const finishedAfterAnswer = ({ conferencia, efeitoGravadoEm }: Pick<AiRequest, "conferencia" | "efeitoGravadoEm">): boolean => conferencia?.aconteceu === false && efeitoGravadoEm !== null;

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
