/**
 * F4-G2: texto do e-mail do envio (português do Brasil, só texto). Vai o mínimo: quem emitiu, modelo, número, valor e os links.
 * Nenhum dado do cliente (nome, documento, endereço), nenhuma chave de acesso e nenhum anexo. Nota sem valor fiscal leva a faixa
 * "SIMULAÇÃO — sem valor fiscal" (ou "HOMOLOGAÇÃO — …") no assunto E na primeira linha do corpo.
 */
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type { FiscalDeliveryKind } from './delivery.types.js';

export interface DeliveryMessageInput {
  environment: FiscalEnvironment;
  modelLabel: string;
  number: string | null;
  series: string | null;
  issuerName: string;
  valueCents: number;
  links: { xml: string | null; pdf: string | null };
  expiresAt: Date;
  kind: FiscalDeliveryKind;
}

const BANNER: Readonly<Record<Exclude<FiscalEnvironment, 'producao'>, { title: string; text: string }>> = {
  simulacao: { title: 'SIMULAÇÃO — sem valor fiscal', text: 'Esta nota foi emitida em ambiente de simulação e não vale como documento fiscal.' },
  homologacao: { title: 'HOMOLOGAÇÃO — sem valor fiscal', text: 'Esta nota foi emitida em ambiente de homologação (teste) e não vale como documento fiscal.' },
};

/** `maria@dominio.com` → `m***@dominio.com` (o endereço em claro nunca vai para registro, trilha nem log). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

function money(cents: number): string {
  return `R$ ${new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)}`;
}

function brasiliaDateTime(date: Date): string {
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')}`;
}

export function buildDeliveryMessage(input: DeliveryMessageInput): { subject: string; body: string } {
  const banner = input.environment === 'producao' ? null : BANNER[input.environment];
  const numbered = input.number ? `${input.modelLabel} nº ${input.number}` : input.modelLabel;
  const subject = `${banner ? `${banner.title} — ` : ''}${numbered} — ${input.issuerName}`.replace(/[\r\n]+/gu, ' ').slice(0, 200);
  const series = input.series ? `, série ${input.series}` : '';
  const lines: string[] = [];
  if (banner) lines.push(`${banner.title}. ${banner.text}`, '');
  lines.push(input.kind === 'contador' ? 'Olá, segue cópia para a contabilidade.' : 'Olá,', '');
  lines.push(`${input.issuerName} emitiu a ${numbered}${series}, no valor de ${money(input.valueCents)}.`, '', 'Baixe os arquivos pelos links abaixo:');
  if (input.links.xml) lines.push(`XML: ${input.links.xml}`);
  if (input.links.pdf) lines.push(`PDF: ${input.links.pdf}`);
  lines.push('', `Os links valem até ${brasiliaDateTime(input.expiresAt)} (horário de Brasília). Depois disso, peça um novo envio à empresa.`, '',
    'Mensagem automática do DZ23. Não responda este e-mail.');
  return { subject, body: lines.join('\n') };
}
