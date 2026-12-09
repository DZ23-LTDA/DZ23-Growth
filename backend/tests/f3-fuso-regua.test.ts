import { describe, expect, it } from 'vitest';

import { isInsideWindow, nextWindowStart } from '../api/src/dunning/dunning.service.js';
import { buildDunningService, DUNNING_SCOPE, PARCELA_1, PARTY_MARIA } from './helpers/dunning-fixtures.js';

/*
 * F3-FUSO: a janela da régua (8h–20h, segunda a sábado) e o "hoje" do planejamento valem no relógio da EMPRESA.
 * Segunda 07/12/2026: 11h30 UTC = 08h30 em São Paulo = 07h30 em Manaus (UTC−4); 23h30 UTC = 20h30 em SP = 19h30 em Manaus.
 */
const WINDOW = { quietStart: '08:00', quietEnd: '20:00', allowSunday: false };
const MON_1130Z = new Date('2026-12-07T11:30:00.000Z');
const MON_2330Z = new Date('2026-12-07T23:30:00.000Z');

function seedOpen(built: ReturnType<typeof buildDunningService>, dueDate: string) {
  built.repository.seedInstallment(DUNNING_SCOPE, {
    id: PARCELA_1, partyId: PARTY_MARIA, dueDate, amountCents: 12_345, number: 1, installmentsCount: 1, description: 'Venda nº 10', ownerId: 'user-vendedor',
  });
}

async function cycle(built: ReturnType<typeof buildDunningService>, now: Date) {
  const planned = await built.repository.atomically(() => built.service.plan(undefined, DUNNING_SCOPE, now));
  const result = await built.service.send(DUNNING_SCOPE, now);
  return { planned, ...result };
}

describe('F3-FUSO: janela da régua 8h–20h no horário local de Manaus', () => {
  it('funções da janela recebem o fuso: 07h30 de Manaus está fora (SP 08h30 dentro); 19h30 de Manaus dentro (SP 20h30 fora)', () => {
    expect(isInsideWindow(MON_1130Z, WINDOW)).toBe(true);
    expect(isInsideWindow(MON_1130Z, WINDOW, 'America/Manaus')).toBe(false);
    expect(nextWindowStart(MON_1130Z, WINDOW, 'America/Manaus').toISOString()).toBe('2026-12-07T12:00:00.000Z');
    expect(isInsideWindow(MON_2330Z, WINDOW)).toBe(false);
    expect(isInsideWindow(MON_2330Z, WINDOW, 'America/Manaus')).toBe(true);
    // Domingo pela régua de Manaus: sábado 05/12 21h de Manaus (01h UTC de domingo) → segunda 8h de Manaus.
    expect(nextWindowStart(new Date('2026-12-06T01:00:00.000Z'), WINDOW, 'America/Manaus').toISOString()).toBe('2026-12-07T12:00:00.000Z');
  });

  it('empresa de Manaus às 07h30 locais: agenda para 08h00 de Manaus (12h00 UTC) e não envia; às 08h00 de Manaus envia', async () => {
    const built = buildDunningService({ now: () => MON_1130Z });
    built.repository.setBusinessTimeZone(DUNNING_SCOPE, 'America/Manaus');
    seedOpen(built, '2026-12-10');
    expect(await cycle(built, MON_1130Z)).toMatchObject({ planned: 1, sent: 0 });
    expect(built.channels.email.sent).toHaveLength(0);
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'agendada', scheduledFor: '2026-12-07T12:00:00.000Z' });
    expect(await cycle(built, new Date('2026-12-07T12:00:00.000Z'))).toMatchObject({ sent: 1 });
  });

  it('mesmo instante numa empresa de São Paulo (padrão): 08h30 → envia', async () => {
    const built = buildDunningService({ now: () => MON_1130Z });
    seedOpen(built, '2026-12-10');
    expect(await cycle(built, MON_1130Z)).toMatchObject({ planned: 1, sent: 1 });
  });

  it('empresa de Manaus às 19h30 locais (20h30 em SP) ainda envia; a de São Paulo reagenda para terça 8h', async () => {
    const manaus = buildDunningService({ now: () => MON_2330Z });
    manaus.repository.setBusinessTimeZone(DUNNING_SCOPE, 'America/Manaus');
    seedOpen(manaus, '2026-12-10');
    expect(await cycle(manaus, MON_2330Z)).toMatchObject({ planned: 1, sent: 1 });
    const sp = buildDunningService({ now: () => MON_2330Z });
    seedOpen(sp, '2026-12-10');
    expect(await cycle(sp, MON_2330Z)).toMatchObject({ planned: 1, sent: 0 });
    expect(sp.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ scheduledFor: '2026-12-08T11:00:00.000Z' });
  });

  it('"hoje" do planejamento: 11/12 04h30 UTC é dia 10 em Rio Branco — o lembrete de −3 dias da parcela de 14/12 ainda não nasce lá', async () => {
    const at = new Date('2026-12-11T04:30:00.000Z');
    const rio = buildDunningService({ now: () => at });
    rio.repository.setBusinessTimeZone(DUNNING_SCOPE, 'America/Rio_Branco');
    seedOpen(rio, '2026-12-14');
    expect(await rio.repository.atomically(() => rio.service.plan(undefined, DUNNING_SCOPE, at))).toBe(0);
    const sp = buildDunningService({ now: () => at });
    seedOpen(sp, '2026-12-14');
    expect(await sp.repository.atomically(() => sp.service.plan(undefined, DUNNING_SCOPE, at))).toBe(1);
    // Agendado para 08h00 de São Paulo do dia 11.
    expect(sp.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ scheduledFor: '2026-12-11T11:00:00.000Z' });
  });
});
