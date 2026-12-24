/**
 * F1-D2: CSV da exportação da trilha de auditoria (abre direto no Excel/LibreOffice em pt-BR).
 *
 * - UTF-8 com BOM, separador `;`, fim de linha CRLF.
 * - Célula com `;`, aspas, CR ou LF vai entre aspas, com as aspas internas dobradas.
 * - Injeção de fórmula (CSV injection): célula que começa com `=`, `+`, `-`, `@`, tabulação ou CR
 *   ganha uma aspa simples na frente, e a planilha passa a tratar o conteúdo como texto.
 *   Vale para TODAS as colunas: usuário, registro e requisição também podem vir de fora.
 */
export const AUDIT_CSV_BOM = '﻿';
export const AUDIT_CSV_COLUMNS = [
  'data_hora',
  'usuario',
  'tipo_ator',
  'acao',
  'recurso',
  'registro',
  'resumo',
  'ip_hash',
  'requisicao',
  // F7-FIX-SEG-K3: colunas novas só no fim, para não deslocar as de quem já lê o arquivo. Vazias = a própria pessoa.
  'feito_pela_ia',
  'conexao',
] as const;
export const AUDIT_CSV_HEADER = AUDIT_CSV_COLUMNS.join(';');
export const AUDIT_CSV_LINE_END = '\r\n';

const formulaStart = /^[=+\-@\t\r]/u;
const needsQuotes = /[;"\r\n]/u;

export function auditCsvCell(value: string | null | undefined): string {
  let text = value ?? '';
  if (formulaStart.test(text)) text = `'${text}`;
  if (needsQuotes.test(text)) text = `"${text.replace(/"/gu, '""')}"`;
  return text;
}

/** Campos de um evento na ordem das colunas. `occurredAt` já vem em ISO UTC. */
export type AuditCsvEvent = {
  occurredAt: string;
  actorId: string;
  actorKind: string;
  action: string;
  resource: string;
  recordId: string | null;
  summary: string;
  ipHash: string | null;
  requestId: string | null;
  via?: { clientName: string; connectionId: string };
};

/** Uma linha do CSV, sem o fim de linha. */
export function auditCsvLine(event: AuditCsvEvent): string {
  return [
    event.occurredAt,
    event.actorId,
    event.actorKind,
    event.action,
    event.resource,
    event.recordId,
    event.summary,
    event.ipHash,
    event.requestId,
    event.via?.clientName,
    event.via?.connectionId,
  ].map(auditCsvCell).join(';');
}
