/**
 * F4-A6 (ADR-0004 §2.1): data do fato gerador por modelo de documento, no fuso do ESTABELECIMENTO.
 *
 * - NF-e / NFC-e: data de negócio de `exitAt ?? issuedAt` (saída; sem saída informada, a emissão).
 * - NFS-e: a competência informada (`serviceCompetenceDate`, data da prestação). Nunca o dia do servidor; ausente →
 *   `FISCAL_COMPETENCE_REQUIRED` (a prévia sugere a data da emissão e a pessoa confirma antes de chegar aqui).
 *
 * Não existe fuso padrão: o do estabelecimento é obrigatório (fuso inválido → `BusinessDateError`). Instante → dia
 * pela função única do DZ23 (`businessDateOf`, `business-date.ts`). Nenhuma leitura de relógio aqui.
 * Qual evento é o fato gerador de cada tributo é matéria de lei (K1, ADR-0004 §2.1); se mudar, o caso entra aqui.
 */

import { BusinessDateError, businessDateOf, isBusinessTimeZone } from './business-date.js';

export type FiscalFactKind = 'nfe' | 'nfce' | 'nfse';

export type FiscalDateErrorCode = 'FISCAL_FACT_KIND_INVALID' | 'FISCAL_COMPETENCE_REQUIRED' | 'FISCAL_COMPETENCE_INVALID';

const MESSAGES: Readonly<Record<FiscalDateErrorCode, string>> = {
  FISCAL_FACT_KIND_INVALID: 'Modelo de documento desconhecido para a data do fato gerador (use nfe, nfce ou nfse).',
  FISCAL_COMPETENCE_REQUIRED: 'Informe a competência (data da prestação do serviço) da NFS-e.',
  FISCAL_COMPETENCE_INVALID: 'Competência inválida: use uma data real no formato AAAA-MM-DD.',
};

export class FiscalDateError extends Error {
  constructor(readonly code: FiscalDateErrorCode) {
    super(`${code}: ${MESSAGES[code]}`);
    this.name = 'FiscalDateError';
  }
}

const KINDS: readonly FiscalFactKind[] = ['nfe', 'nfce', 'nfse'];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

function isCalendarDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= lastDay;
}

function assertInstant(value: unknown): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new BusinessDateError('BUSINESS_DATE_INVALID');
  return value;
}

/** `AAAA-MM-DD` do fato gerador no fuso do estabelecimento. */
export function fiscalFactDate(input: {
  kind: FiscalFactKind;
  issuedAt: Date;
  exitAt?: Date | null;
  serviceCompetenceDate?: string | null;
  timeZone: string;
}): string {
  if (!(KINDS as readonly string[]).includes(input.kind)) throw new FiscalDateError('FISCAL_FACT_KIND_INVALID');
  if (!isBusinessTimeZone(input.timeZone)) throw new BusinessDateError('BUSINESS_TIME_ZONE_INVALID');
  const issuedAt = assertInstant(input.issuedAt);
  if (input.kind === 'nfse') {
    const competence = input.serviceCompetenceDate;
    if (competence === undefined || competence === null || competence === '') {
      throw new FiscalDateError('FISCAL_COMPETENCE_REQUIRED');
    }
    if (typeof competence !== 'string' || !isCalendarDate(competence)) throw new FiscalDateError('FISCAL_COMPETENCE_INVALID');
    return competence;
  }
  const exitAt = input.exitAt === undefined || input.exitAt === null ? null : assertInstant(input.exitAt);
  return businessDateOf(exitAt ?? issuedAt, input.timeZone);
}
