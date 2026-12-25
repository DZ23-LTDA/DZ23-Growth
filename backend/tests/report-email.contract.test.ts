import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ResendCompatibleEmailChannel } from '../api/src/dunning/channels/email.channel.js';
import { composeReportEmail, createReportEmailResolver, reportDeliveryIdempotencyKey } from '../api/src/reports/schedules/report-email.js';
import { readReportsEmailEnv } from '../api/src/reports/schedules/schedule-env.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';

import type { MessageChannel } from '../api/src/dunning/channels/channel.port.js';
import type { MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';

/*
 * F6-E1 (REQ-F6-021): contrato do e-mail do envio agendado contra o SIMULADOR local de mensagens (loopback, o mesmo contrato
 * HTTP da Resend). Nenhum e-mail real. O provedor real só roda com as variáveis de sandbox; sem elas: aguardando credencial.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
const DELIVERY = '7b0c7a54-3f0e-4f43-9d53-0f4a2d1c9e11';
const EXPORT = '0d9e2d3a-1111-4222-8333-444455556666';
let simulator: MessagesSimulator;
beforeAll(async () => { simulator = await startMessagesSimulator(); });
afterAll(async () => { await simulator.close(); });

const message = () => composeReportEmail({
  name: 'Vendas SINTETICO', period: { from: '2026-12-01', to: '2026-12-21' }, exportId: EXPORT, publicBaseUrl: 'http://localhost:5173/',
});

async function channel(): Promise<MessageChannel> {
  const resolver = createReportEmailResolver({ env: readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulator.url }) });
  const resolved = await resolver.resolve(SCOPE);
  if (!resolved) throw new Error('canal ausente');
  return resolved;
}

describe('F6-E1: e-mail do relatório contra o simulador', () => {
  it('assunto, corpo só com nome, período e link; idempotency-key = report-delivery:<id da entrega>', async () => {
    const email = message();
    const sent = await (await channel()).send(SCOPE, { to: 'ana@empresa.test', subject: email.subject, body: email.body, idempotencyKey: reportDeliveryIdempotencyKey(DELIVERY) });
    const request = simulator.requests.at(-1)!;
    expect(request).toMatchObject({ method: 'POST', path: '/emails' });
    expect(request.headers['idempotency-key']).toBe(`report-delivery:${DELIVERY}`);
    const payload = request.json as Record<string, unknown>;
    // Sem anexo e sem HTML: só estes campos saem.
    expect(Object.keys(payload).sort()).toEqual(['from', 'subject', 'text', 'to']);
    expect(payload.subject).toBe('Relatório Vendas SINTETICO — 01/12/2026 a 21/12/2026');
    expect(payload.to).toEqual(['ana@empresa.test']);
    expect(payload.text).toContain(`http://localhost:5173/dashboard/relatorios?aba=exportacoes&id=${EXPORT}`);
    expect(payload.text).toContain('Vendas SINTETICO');
    expect(payload.text).not.toMatch(/R\$/u);
    expect(sent.providerMessageId).toBe(simulator.sent.email.at(-1)!.id);
  });

  it('a mesma chave não duplica no provedor', async () => {
    const before = simulator.sent.email.length;
    const email = message();
    const target = await channel();
    const input = { to: 'bia@empresa.test', subject: email.subject, body: email.body, idempotencyKey: reportDeliveryIdempotencyKey(EXPORT) };
    const first = await target.send(SCOPE, input);
    expect((await target.send(SCOPE, input)).providerMessageId).toBe(first.providerMessageId);
    expect(simulator.sent.email).toHaveLength(before + 1);
  });

  it('4xx → rejeitado; 5xx → incerto', async () => {
    const email = message();
    const input = { to: 'ana@empresa.test', subject: email.subject, body: email.body, idempotencyKey: 'report-delivery:erros' };
    simulator.failNext(422);
    await expect((await channel()).send(SCOPE, input)).rejects.toMatchObject({ kind: 'rejected' });
    simulator.failNext(500);
    await expect((await channel()).send(SCOPE, input)).rejects.toMatchObject({ kind: 'uncertain' });
  });

  it('o hash é o do corpo enviado; quebra de linha no nome não vira cabeçalho nem linha nova', () => {
    const email = composeReportEmail({ name: 'Vendas\r\nBcc: outro@fora.test', period: { from: '2026-12-01', to: '2026-12-01' }, exportId: EXPORT, publicBaseUrl: 'http://localhost:5173' });
    expect(email.subject).toBe('Relatório Vendas Bcc: outro@fora.test — 01/12/2026');
    expect(email.body.split('\n').some((line) => line.startsWith('Bcc:'))).toBe(false);
    expect(email.bodySha256).toBe(createHash('sha256').update(email.body).digest('hex'));
  });
});

describe('F6-E1: escolha do provedor', () => {
  const consumer = { sendResendEmail: async () => ({ id: 'x', accepted: true, provider: 'resend' as const }), sendSmtpEmail: async () => ({ id: 'y', accepted: true, provider: 'smtp' as const }) };
  const resolve = (provider: string, connected: string[]) => createReportEmailResolver({
    env: readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: provider }), emailConsumer: consumer,
    connections: { resolveRuntimeCredentialSet: async (_scope: unknown, id: string) => (connected.includes(id) ? { credentials: { host: 'smtp.exemplo.test' } } : undefined) },
  }).resolve(SCOPE);

  it('none ou empresa sem conexão → sem provedor; conexão da empresa: Resend antes de SMTP', async () => {
    expect(await resolve('none', ['resend', 'smtp'])).toBeNull();
    expect(await resolve('conexao', [])).toBeNull();
    expect((await resolve('conexao', ['smtp']))?.provider).toBe('smtp');
    expect((await resolve('conexao', ['resend', 'smtp']))?.provider).toBe('resend');
  });
});

const sandboxKey = process.env.REPORTS_EMAIL_SANDBOX_API_KEY;
const sandboxFrom = process.env.REPORTS_EMAIL_SANDBOX_FROM;
const sandboxTo = process.env.REPORTS_EMAIL_SANDBOX_TO;
describe.skipIf(!sandboxKey || !sandboxFrom || !sandboxTo)('F6-E1: contrato contra o provedor real (aguardando credencial: REPORTS_EMAIL_SANDBOX_API_KEY, _FROM e _TO)', () => {
  it('a caixa de testes do provedor aceita o e-mail e devolve o id', async () => {
    const real = new ResendCompatibleEmailChannel({ baseUrl: 'https://api.resend.com', apiKey: sandboxKey!, from: sandboxFrom!, provider: 'resend' });
    const email = message();
    const sent = await real.send(SCOPE, { to: sandboxTo!, subject: email.subject, body: email.body, idempotencyKey: reportDeliveryIdempotencyKey(DELIVERY) });
    expect(sent.providerMessageId).not.toBe('');
  });
});
