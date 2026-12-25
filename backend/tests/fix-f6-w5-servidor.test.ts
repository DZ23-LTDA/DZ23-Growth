import { describe, expect, it } from 'vitest';

import { businessToday, instantOfLocalText } from '../shared/src/business-date.js';
import { DashboardService } from '../api/src/dashboard/index.js';
import { DEFAULT_HEALTH_SETTINGS, HEALTH_SOURCES, customerHealth } from '../api/src/reports/indicators/customer-health.service.js';
import { MessageChannelError, channelErrorCode } from '../api/src/dunning/channels/channel.port.js';
import { ConnectionEmailChannel } from '../api/src/dunning/channels/email.channel.js';
import { IntegrationConnectionError } from '../api/src/integration-connections/integration-connection.errors.js';

import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { CustomerHealthReader } from '../api/src/reports/indicators/customer-health.reader.js';
import type { HealthSource } from '../api/src/reports/indicators/customer-health.service.js';

/*
 * FIX-F6-W5: o prazo de resposta da conversa lido no fuso da EMPRESA (nunca no do servidor), deslocamento de fuso impossível e o
 * envio duvidoso por SMTP. Os casos de fuso falham com a máquina em qualquer fuso (Manaus e Tóquio ficam dos dois lados).
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');

async function atendimento(slaDueAt: unknown, timeZone: string, now = NOW, status = 'Aberta'): Promise<number> {
  const reader: CustomerHealthReader = {
    customers: async () => [{ id: 'c1', name: 'Cliente SINTETICO', createdAtMs: null }],
    deals: async () => [], receivables: async () => [], tasks: async () => [], settings: async () => null,
    conversations: async () => [{ id: 'v1', customerId: 'c1', status, updatedAtMs: now.getTime(), slaDueAt }],
  };
  const at = now.toISOString();
  const result = await customerHealth({
    ctx: {
      tx: {} as DatabaseTransaction, tenantId: 't', companyId: 'c', actorId: 'dono', businessUnitIds: null, timeZone, today: businessToday(now, timeZone), generatedAt: at, dataAsOf: at,
      access: { profileId: 'preset:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } },
    },
    query: { page: 1, pageSize: 50 }, enabledSources: new Set<HealthSource>(HEALTH_SOURCES), reader,
  });
  return result.items[0]!.factors.find((factor) => factor.key === 'atendimento')!.value;
}

describe('FIX-F6-W5: prazo de resposta sem fuso vale no fuso da empresa', () => {
  it('Manaus (agora 11:00): 11:30 ainda não venceu; 10:30 venceu', async () => {
    expect(DEFAULT_HEALTH_SETTINGS.weights.atendimento).toBe(20);
    expect([await atendimento('2026-12-21T11:30', 'America/Manaus'), await atendimento('2026-12-21T10:30', 'America/Manaus')]).toEqual([85, 55]);
  });

  it('Tóquio (agora 00:00 de 22/12): 23:30 de 21/12 já venceu; 00:30 de 22/12 ainda não', async () => {
    expect([await atendimento('2026-12-21T23:30', 'Asia/Tokyo'), await atendimento('2026-12-22T00:30', 'Asia/Tokyo')]).toEqual([55, 85]);
  });

  it('só o dia: vence quando o dia da empresa acaba; com fuso escrito vale o instante; texto inválido nunca vence', async () => {
    expect([await atendimento('2026-12-21', 'America/Manaus'), await atendimento('2026-12-20', 'America/Manaus')]).toEqual([85, 55]);
    expect([await atendimento('2026-12-21T14:59:00Z', 'America/Manaus'), await atendimento('2026-12-21T15:01:00Z', 'America/Manaus')]).toEqual([55, 85]);
    for (const invalido of ['ontem', '2026-02-30T10:00', '01/12/2026', undefined, null, 5]) expect(await atendimento(invalido, 'America/Manaus'), String(invalido)).toBe(85);
  });
});

describe('FIX-F6-W5: a saúde do cliente e o Início leem a conversa do mesmo jeito', () => {
  it('conversa "Fechada" ou "Resolvida" não está aberta: prazo antigo dela não desconta', async () => {
    for (const status of ['Fechada', 'fechado', 'Resolvida', 'closed']) expect(await atendimento('2026-12-01T10:00', 'America/Manaus', NOW, status), status).toBe(85);
  });

  it('Início: prazo de resposta sem fuso vale no fuso da empresa e só o dia vence quando ele acaba', async () => {
    const conversa = (id: string, slaDueAt: string) => ({ id, tenantId: 't-SINTETICO', companyId: 'c-SINTETICO', recordType: 'inbox_thread', status: 'in_progress', channel: 'whatsapp', assignedTo: 'x',
      customerName: `${id} SINTETICO`, slaDueAt, createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z', messages: [] });
    const conversas = [conversa('a-1130', '2026-12-21T11:30'), conversa('b-1030', '2026-12-21T10:30'), conversa('c-hoje', '2026-12-21'), conversa('d-ontem', '2026-12-20'), conversa('e-invalida', 'amanhã')];
    const service = new DashboardService({ listAll: async (input: { resource: string }) => (input.resource === 'whatsapp' ? conversas : []) }, () => NOW, undefined, undefined, async () => 'America/Manaus');
    const { serviceOverview } = await service.summary({ tenantId: 't-SINTETICO', companyId: 'c-SINTETICO', from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2026-12-31T23:59:59.999Z'),
      timezone: 'UTC', page: 1, pageSize: 5 }, new Set(['whatsapp'] as const));
    expect(serviceOverview.aboveSla).toBe(2);
    expect(serviceOverview.priorities.map((item) => [item.id, item.slaDueAt])).toEqual([['b-1030', '2026-12-21T14:30:00.000Z'], ['d-ontem', '2026-12-20T00:00:00.000Z']]);
  });
});

describe('FIX-F6-W5: deslocamento de fuso impossível', () => {
  it('+99:99, +01:99 e +24:00 → undefined; os que existem continuam valendo', () => {
    for (const fora of ['+99:99', '-99:99', '+01:99', '+0160', '+24:00']) expect(instantOfLocalText(`2026-12-21T10:00${fora}`), fora).toBeUndefined();
    expect(instantOfLocalText('2026-12-21T10:00+14:00')).toBe(Date.parse('2026-12-20T20:00:00Z'));
    expect(instantOfLocalText('2026-12-21T10:00-0330')).toBe(Date.parse('2026-12-21T13:30:00Z'));
    expect(instantOfLocalText('2026-12-21T10:00+05:45')).toBe(Date.parse('2026-12-21T04:15:00Z'));
  });
});

describe('FIX-F6-W5: envio duvidoso por SMTP', () => {
  const canal = (error: Error) => new ConnectionEmailChannel({ providerId: 'smtp', actorId: 'sistema:teste', consumer: { sendResendEmail: async () => { throw error; }, sendSmtpEmail: async () => { throw error; } } });
  const mandar = (error: Error) => canal(error).send({ tenantId: 't', companyId: 'c' }, { to: 'ana@empresa.test', subject: 'Assunto', body: 'Corpo', idempotencyKey: 'report-delivery:0001' }).catch((caught: unknown) => caught);

  it('a conexão caiu sem resposta → incerta, com o código próprio; recusa do servidor → falhou', async () => {
    const duvida = await mandar(new IntegrationConnectionError('SMTP_DELIVERY_UNCERTAIN', 'x', 504));
    expect(duvida).toBeInstanceOf(MessageChannelError);
    expect(channelErrorCode(duvida)).toEqual({ code: 'SMTP_DELIVERY_UNCERTAIN', kind: 'uncertain' });
    expect(channelErrorCode(await mandar(new IntegrationConnectionError('SMTP_REQUEST_REJECTED', 'x', 400)))).toEqual({ code: 'SMTP_REQUEST_REJECTED', kind: 'rejected' });
  });
});
