/**
 * F6-F3 — envios agendados de relatórios no SERVIDOR (E1): lista, criação, edição, prévia e autorização vinculadas, pausa, retomada,
 * encerramento e entregas. Aqui só HTTP, conferência de formato e os textos das situações. Quem pode o quê vem do servidor em
 * `capabilities` (FIX-F6-RISCO). A autorização, as próximas datas, o fuso e o motivo da suspensão chegam prontos; nada é calculado no navegador.
 */
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { useAccess } from "@/features/access/useAccess";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { TeamApiClient } from "@/services/team.service";

import { exportFailureText } from "./api-exports";
import { formatDateBR } from "./format";
import { useReportsCompanyId } from "./hooks";

export type ScheduleStatus = "aguardando_autorizacao" | "ativo" | "pausado" | "suspenso" | "encerrado";
export const SCHEDULE_STATUSES: readonly ScheduleStatus[] = ["aguardando_autorizacao", "ativo", "pausado", "suspenso", "encerrado"];
export type ScheduleFrequency = "diaria" | "semanal" | "mensal";
export type ScheduleSource = { kind: "biblioteca"; reportKey: string } | { kind: "personalizado"; definitionId: string; definitionVersion: number };

/** O que a pessoa pode fazer com o envio agora, dito pelo servidor com as mesmas regras das rotas. A tela só mostra o que vier `true`. */
export interface ScheduleCapabilities { edit: boolean; authorize: boolean; pause: boolean; resume: boolean; close: boolean }

export interface ReportSchedule {
  id: string;
  capabilities: ScheduleCapabilities;
  name: string;
  ownerId: string;
  /** O envio é de quem está logado. */
  isMine: boolean;
  source: ScheduleSource;
  filters: Record<string, unknown>;
  format: string;
  frequency: ScheduleFrequency;
  /** 1 = segunda a 7 = domingo; só na frequência semanal. */
  weekday: number | null;
  /** 1 a 28; só na frequência mensal. */
  monthDay: number | null;
  /** HH:MM no fuso `timeZone`. */
  localTime: string;
  timeZone: string;
  status: ScheduleStatus;
  version: number;
  authorizedBy: string | null;
  authorizedAt: string | null;
  suspendedReason: string | null;
  /** Motivo da suspensão e o que fazer, já em português (vem do servidor). */
  suspendedMessage: string | null;
  nextOccurrenceAt: string | null;
  recipients: string[];
  createdAt: string;
  updatedAt: string;
}

/** `createBlocked`: a pessoa criaria envio, mas não tem nenhuma fonte de dados ao alcance. */
export interface ScheduleList { items: ReportSchedule[]; capabilities: { create: boolean }; createBlocked?: "sem_fonte" }

export type DeliveryStatus = "enviada" | "pulada" | "falhou" | "incerta";

export interface ScheduleDelivery {
  id: string;
  scheduleVersion: number;
  /** AAAA-MM-DDTHH:MM, a data e a hora da ocorrência no fuso do envio. */
  occurrenceKey: string;
  recipientUserId: string;
  status: DeliveryStatus;
  reason: string | null;
  exportId: string | null;
  provider: string | null;
  createdAt: string;
}

export interface DeliveryPage { items: ScheduleDelivery[]; page: number; pageSize: number; total: number }

export interface AuthorizationPreview {
  /** O que a autorização cobre: voltar com ele ao autorizar; se o envio mudou, o servidor recusa (409). */
  previewHash: string;
  resumo: {
    nome: string;
    versao: number;
    fonte: ScheduleSource & { titulo: string };
    filtros: Record<string, unknown>;
    formato: string;
    frequencia: { tipo: ScheduleFrequency; diaSemana: number | null; diaMes: number | null; hora: string; fuso: string };
    proximasOcorrencias: Array<{ key: string; at: string }>;
    /** `semAcesso`: com o acesso de agora, esta pessoa não receberia (o servidor confere; ausente = não conferiu). */
    destinatarios: Array<{ userId: string; name: string | null; temEmail: boolean; semAcesso?: boolean }>;
    /** Quantos não receberiam por falta de acesso e o que fazer; `null` = todos têm acesso. */
    semAcesso?: { quantidade: number; mensagem: string } | null;
    aviso: string;
  };
}

/** O que o formulário envia, fora a fonte (que não muda depois de criado). */
export interface ScheduleFields {
  name: string;
  format: string;
  filters: Record<string, string | string[]>;
  frequency: ScheduleFrequency;
  weekday?: number | undefined;
  monthDay?: number | undefined;
  localTime: string;
  recipients: string[];
}

/**
 * Um envio novo: a fonte é um relatório da biblioteca ("Novo envio", na aba Envios agendados) ou um relatório personalizado ("Agendar envio", no
 * relatório aberto em Meus relatórios). No personalizado, o servidor prende o envio à versão atual da definição.
 */
export type ScheduleInput = ScheduleFields & ({ reportKey: string; definitionId?: undefined } | { definitionId: string; reportKey?: undefined });

export const DELIVERIES_PAGE_SIZE = 20;
export const SCHEDULE_MAX_RECIPIENTS = 20;

/** Chaves do TanStack Query: a empresa sempre na 2ª posição. */
export const schedulesKeys = {
  list: (companyId: string) => ["reports", companyId, "schedules"] as const,
  deliveries: (companyId: string, scheduleId: string, page: number) => ["reports", companyId, "schedules", scheduleId, "deliveries", page] as const,
  /** Fora do ramo `schedules`: autorizar atualiza a lista, e a prévia do envio já ativo não é pedida de novo (o servidor responde 409). */
  preview: (companyId: string, scheduleId: string) => ["reports", companyId, "schedule-preview", scheduleId] as const,
  members: (companyId: string) => ["reports", companyId, "members"] as const,
};

const QUIET = { skipGlobalErrorHandler: true } as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const isNumberOrNull = (value: unknown): value is number | null => value === null || typeof value === "number";

function unwrap(raw: unknown): unknown {
  if (isRecord(raw) && "success" in raw && "data" in raw) return raw.data;
  return raw;
}

const parseError = (what: string): ApiError => new ApiError({ code: "parse", message: `Resposta inválida do servidor: ${what}. Tente de novo em instantes.` });

function isSource(value: unknown): value is ScheduleSource {
  if (!isRecord(value)) return false;
  if (value.kind === "biblioteca") return isText(value.reportKey);
  return value.kind === "personalizado" && isText(value.definitionId) && typeof value.definitionVersion === "number";
}

const CAPABILITIES = ["edit", "authorize", "pause", "resume", "close"] as const;
const isCapabilities = (value: unknown): value is ScheduleCapabilities => isRecord(value) && CAPABILITIES.every((action) => typeof value[action] === "boolean");

export function isSchedule(value: unknown): value is ReportSchedule {
  return isRecord(value) && isCapabilities(value.capabilities) && isText(value.id) && isText(value.name) && isText(value.ownerId) && typeof value.isMine === "boolean" && isSource(value.source)
    && isRecord(value.filters) && isText(value.format) && (value.frequency === "diaria" || value.frequency === "semanal" || value.frequency === "mensal")
    && isNumberOrNull(value.weekday) && isNumberOrNull(value.monthDay) && isText(value.localTime) && isText(value.timeZone)
    && isText(value.status) && (SCHEDULE_STATUSES as readonly string[]).includes(value.status) && typeof value.version === "number"
    && isTextOrNull(value.authorizedAt) && isTextOrNull(value.suspendedReason) && isTextOrNull(value.suspendedMessage) && isTextOrNull(value.nextOccurrenceAt)
    && Array.isArray(value.recipients) && value.recipients.every(isText) && isText(value.createdAt) && isText(value.updatedAt);
}

const DELIVERY_STATUSES: readonly string[] = ["enviada", "pulada", "falhou", "incerta"];

function isDelivery(value: unknown): value is ScheduleDelivery {
  return isRecord(value) && isText(value.id) && isText(value.occurrenceKey) && isText(value.recipientUserId) && isText(value.status) && DELIVERY_STATUSES.includes(value.status)
    && isTextOrNull(value.reason) && isTextOrNull(value.exportId) && isTextOrNull(value.provider) && isText(value.createdAt) && typeof value.scheduleVersion === "number";
}

function isPreview(value: unknown): value is AuthorizationPreview {
  if (!isRecord(value) || !isText(value.previewHash) || !isRecord(value.resumo)) return false;
  const resumo = value.resumo;
  return isText(resumo.nome) && isRecord(resumo.fonte) && isText(resumo.fonte.titulo) && isRecord(resumo.filtros) && isText(resumo.formato)
    && isRecord(resumo.frequencia) && isText(resumo.frequencia.tipo) && isText(resumo.frequencia.hora) && isText(resumo.frequencia.fuso)
    && Array.isArray(resumo.proximasOcorrencias) && resumo.proximasOcorrencias.every((item) => isRecord(item) && isText(item.key) && isText(item.at))
    && Array.isArray(resumo.destinatarios) && resumo.destinatarios.every((item) => isRecord(item) && isText(item.userId) && isTextOrNull(item.name) && typeof item.temEmail === "boolean"
      && (item.semAcesso === undefined || typeof item.semAcesso === "boolean"))
    && (resumo.semAcesso === undefined || resumo.semAcesso === null || (isRecord(resumo.semAcesso) && typeof resumo.semAcesso.quantidade === "number" && isText(resumo.semAcesso.mensagem)))
    && isText(resumo.aviso);
}

function scheduleOf(data: unknown): ReportSchedule {
  const schedule = isRecord(data) ? data.schedule : null;
  if (!isSchedule(schedule)) throw parseError("envio agendado");
  return schedule;
}

const withoutEmpty = (filters: ScheduleFields["filters"]): ScheduleFields["filters"] => Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== ""));

/** Só o dia que a frequência usa: semanal leva o dia da semana, mensal o dia do mês, diária nenhum. */
function timingOf(input: Pick<ScheduleFields, "frequency" | "weekday" | "monthDay">): { weekday?: number; monthDay?: number } {
  if (input.frequency === "semanal" && input.weekday !== undefined) return { weekday: input.weekday };
  if (input.frequency === "mensal" && input.monthDay !== undefined) return { monthDay: input.monthDay };
  return {};
}

export async function listSchedules(): Promise<ScheduleList> {
  const data = unwrap(await api.get("/api/reports/schedules", QUIET));
  const items = isRecord(data) ? data.items : null;
  const capabilities = isRecord(data) ? data.capabilities : null;
  if (!Array.isArray(items) || !items.every(isSchedule) || !isRecord(capabilities) || typeof capabilities.create !== "boolean") throw parseError("lista de envios agendados");
  return { items, capabilities: { create: capabilities.create }, ...(isRecord(data) && data.createBlocked === "sem_fonte" ? { createBlocked: "sem_fonte" as const } : {}) };
}

/** Cria o envio: nasce "Aguardando autorização" e nada é enviado antes dela. A chave de repetição evita envio duplicado. */
export async function createSchedule(input: ScheduleInput, idempotencyKey: string): Promise<{ schedule: ReportSchedule; replayed: boolean }> {
  const data = unwrap(await api.post("/api/reports/schedules", {
    name: input.name,
    source: input.definitionId === undefined ? { kind: "biblioteca", reportKey: input.reportKey } : { kind: "personalizado", definitionId: input.definitionId },
    format: input.format,
    filters: withoutEmpty(input.filters),
    frequency: input.frequency,
    ...timingOf(input),
    localTime: input.localTime,
    recipients: input.recipients,
    idempotencyKey,
  }, QUIET));
  return { schedule: scheduleOf(data), replayed: isRecord(data) && data.replayed === true };
}

/** Edita com a versão que a pessoa viu (outra pessoa mudou antes → 409). Qualquer edição volta o envio para "Aguardando autorização". */
export async function editSchedule(id: string, expectedVersion: number, changes: Partial<ScheduleFields>): Promise<ReportSchedule> {
  const data = unwrap(await api.patch(`/api/reports/schedules/${encodeURIComponent(id)}`, {
    expectedVersion,
    ...(changes.name === undefined ? {} : { name: changes.name }),
    ...(changes.format === undefined ? {} : { format: changes.format }),
    ...(changes.filters === undefined ? {} : { filters: withoutEmpty(changes.filters) }),
    ...(changes.frequency === undefined ? {} : { frequency: changes.frequency, ...timingOf({ frequency: changes.frequency, weekday: changes.weekday, monthDay: changes.monthDay }) }),
    ...(changes.frequency === undefined && changes.weekday !== undefined ? { weekday: changes.weekday } : {}),
    ...(changes.frequency === undefined && changes.monthDay !== undefined ? { monthDay: changes.monthDay } : {}),
    ...(changes.localTime === undefined ? {} : { localTime: changes.localTime }),
    ...(changes.recipients === undefined ? {} : { recipients: changes.recipients }),
  }, QUIET));
  return scheduleOf(data);
}

export async function previewAuthorization(id: string): Promise<AuthorizationPreview> {
  const data = unwrap(await api.post(`/api/reports/schedules/${encodeURIComponent(id)}/authorization/preview`, {}, QUIET));
  if (!isPreview(data)) throw parseError("prévia da autorização");
  return data;
}

export async function authorizeSchedule(id: string, previewHash: string): Promise<ReportSchedule> {
  return scheduleOf(unwrap(await api.post(`/api/reports/schedules/${encodeURIComponent(id)}/authorize`, { previewHash }, QUIET)));
}

export async function pauseSchedule(id: string): Promise<ReportSchedule> {
  return scheduleOf(unwrap(await api.post(`/api/reports/schedules/${encodeURIComponent(id)}/pause`, {}, QUIET)));
}

export async function resumeSchedule(id: string): Promise<ReportSchedule> {
  return scheduleOf(unwrap(await api.post(`/api/reports/schedules/${encodeURIComponent(id)}/resume`, {}, QUIET)));
}

export async function closeSchedule(id: string): Promise<ReportSchedule> {
  return scheduleOf(unwrap(await api.delete(`/api/reports/schedules/${encodeURIComponent(id)}`, QUIET)));
}

export async function listDeliveries(id: string, page: number): Promise<DeliveryPage> {
  const data = unwrap(await api.get(`/api/reports/schedules/${encodeURIComponent(id)}/deliveries`, { query: { page: String(page), pageSize: String(DELIVERIES_PAGE_SIZE) }, ...QUIET }));
  if (!isRecord(data) || !Array.isArray(data.items) || !data.items.every(isDelivery) || typeof data.page !== "number" || typeof data.pageSize !== "number" || typeof data.total !== "number") {
    throw parseError("entregas do envio");
  }
  return { items: data.items, page: data.page, pageSize: data.pageSize, total: data.total };
}

/** Quem vê relatórios abre as abas. O resto (criar, editar, autorizar, pausar, encerrar) o servidor diz em `capabilities`. */
export function useReportsPermissions(): { view: boolean } {
  const { can } = useAccess();
  return { view: can("reports", "view") };
}

/** Pessoas da empresa (a mesma lista da trilha de auditoria): escolher destinatários e escrever nomes no lugar de identificadores. */
export function useReportMembers(enabled = true) {
  const companyId = useReportsCompanyId();
  const query = useQuery({ queryKey: schedulesKeys.members(companyId), queryFn: () => TeamApiClient.list(), staleTime: 5 * 60_000, retry: false, enabled: enabled && companyId !== "" });
  const names = useMemo(() => new Map((query.data ?? []).map((member) => [member.id, member.name.trim()] as const)), [query.data]);
  const nameOf = useCallback((id: string): string | null => {
    const name = names.get(id);
    return name ? name : null;
  }, [names]);
  const active = useMemo(() => (query.data ?? []).filter((member) => member.status === "Ativo"), [query.data]);
  return { members: active, nameOf, failed: query.isError, ready: !query.isPending };
}

/* ------------------------------------------------------------------------------------------------
 * Textos
 * ---------------------------------------------------------------------------------------------- */

const WEEKDAYS: Readonly<Record<number, string>> = {
  1: "Toda segunda-feira", 2: "Toda terça-feira", 3: "Toda quarta-feira", 4: "Toda quinta-feira", 5: "Toda sexta-feira", 6: "Todo sábado", 7: "Todo domingo",
};
export const WEEKDAY_OPTIONS: ReadonlyArray<readonly [number, string]> = [
  [1, "Segunda-feira"], [2, "Terça-feira"], [3, "Quarta-feira"], [4, "Quinta-feira"], [5, "Sexta-feira"], [6, "Sábado"], [7, "Domingo"],
];
/** Dias do mês aceitos (1 a 28: o dia existe em todos os meses). */
export const MONTH_DAYS: readonly number[] = Array.from({ length: 28 }, (_, index) => index + 1);

/** "Toda segunda-feira às 08:00", "Todo dia 5 às 09:30", "Todos os dias às 07:00". */
export function frequencyText(schedule: Pick<ReportSchedule, "frequency" | "weekday" | "monthDay" | "localTime">): string {
  if (schedule.frequency === "semanal") return `${WEEKDAYS[schedule.weekday ?? 0] ?? "Toda semana"} às ${schedule.localTime}`;
  if (schedule.frequency === "mensal") return schedule.monthDay === null ? `Todo mês às ${schedule.localTime}` : `Todo dia ${schedule.monthDay} às ${schedule.localTime}`;
  return `Todos os dias às ${schedule.localTime}`;
}

const STATUS_TEXT: Readonly<Record<ScheduleStatus, string>> = {
  aguardando_autorizacao: "Aguardando autorização", ativo: "Ativo", pausado: "Pausado", suspenso: "Suspenso", encerrado: "Encerrado",
};
export const scheduleStatusText = (status: ScheduleStatus): string => STATUS_TEXT[status];

const SKIPPED_TEXT: Readonly<Record<string, string>> = {
  sem_acesso: "Pulada — sem acesso",
  sem_provedor: "Pulada — e-mail ainda não configurado",
  sem_contato: "Pulada — sem e-mail cadastrado",
  ocorrencia_perdida: "Pulada — ocorrência perdida",
};

export function deliveryStatusText(delivery: Pick<ScheduleDelivery, "status" | "reason">): string {
  if (delivery.status === "enviada") return "Enviada";
  if (delivery.status === "falhou") return "Falhou";
  if (delivery.status === "incerta") return "Incerta";
  return (delivery.reason !== null && SKIPPED_TEXT[delivery.reason]) || "Pulada";
}

export const NO_PROVIDER_NOTICE = "E-mail ainda não configurado — pronto, aguardando credencial.";

/** Falha do envio do e-mail (os códigos dos canais e da conexão), não da geração do arquivo. */
const EMAIL_FAILURE = /^(?:EMAIL|SMTP|RESEND|INTEGRATION|CHANNEL)_/u;

/** Explicação de uma linha da entrega, em linguagem simples, com o que fazer. `null` quando a entrega foi normal. */
export function deliveryHelp(delivery: Pick<ScheduleDelivery, "status" | "reason">): string | null {
  if (delivery.status === "incerta") {
    return "Não sabemos se o e-mail saiu. O sistema não vai mandar de novo sozinho, para ninguém receber duas vezes. Pergunte à pessoa se recebeu; se não, peça o relatório de novo na aba Exportações.";
  }
  if (delivery.status === "falhou" && delivery.reason !== null && EMAIL_FAILURE.test(delivery.reason)) {
    return "O e-mail não saiu: o serviço de e-mail recusou. O arquivo foi gerado e está na aba Exportações da pessoa por 7 dias. Confira o endereço dela e a conexão de e-mail da empresa; a próxima ocorrência tenta de novo.";
  }
  if (delivery.status === "falhou") return exportFailureText(delivery.reason);
  if (delivery.status !== "pulada") return null;
  switch (delivery.reason) {
    case "sem_provedor": return NO_PROVIDER_NOTICE;
    case "ocorrencia_perdida": return "O sistema estava parado nesse horário. Esta ocorrência não é enviada depois; a próxima sai no dia e na hora de sempre.";
    case "sem_acesso": return "A pessoa não tem acesso a este relatório, então o arquivo não foi gerado nem enviado para ela. Ajuste o acesso dela se precisar.";
    case "sem_contato": return "A pessoa não tem e-mail cadastrado. Cadastre o e-mail dela para receber os próximos envios.";
    default: return null;
  }
}

/** "2026-12-21T08:00" → "21/12/2026 08:00" (a data e a hora já são as da empresa; nada é convertido). */
export function occurrenceText(key: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/u.exec(key);
  return match ? `${formatDateBR(match[1] ?? "")} ${match[2] ?? ""}` : key;
}
