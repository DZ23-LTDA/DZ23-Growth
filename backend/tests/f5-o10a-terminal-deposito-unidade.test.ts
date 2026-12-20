import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { TerminalError, TerminalService, inMemoryTerminalBackend, translateTerminalError } from '../api/src/pos/terminals/index.js';

import type { TerminalActorContext } from '../api/src/pos/terminals/index.js';

/*
 * FIX-O10A (M-01 da revisão independente da F5-J3): o depósito padrão do terminal do PDV é o depósito de onde a venda do
 * caixa baixa o estoque (venda online, offline e baixa de pendência usam `terminal.defaultLocationId`). Antes só se conferia
 * a MESMA EMPRESA (FK composta): o terminal "Caixa Loja A" (unidade A) aceitava o depósito da unidade B, e a venda da unidade
 * A baixava o saldo da B (contra a decisão 20 do plano F5: o depósito sai do padrão DA UNIDADE). Agora o serviço recusa
 * (422 POS_TERMINAL_LOCATION_INVALID, mensagem em português com a próxima ação) depósito de outra unidade (terminal sem
 * unidade: só depósito sem unidade), depósito inexistente e depósito desativado; o banco recusa de novo
 * (20261213001400_f5_terminal_deposito_da_unidade.sql, provado em f5-o10a-terminal-deposito-unidade.integration.test.ts).
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-o10a', companyId: 'company-o10a' };
const UNIT_A = '11111111-1111-4111-8111-111111111111';
const UNIT_B = '22222222-2222-4222-8222-222222222222';
const LOC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LOC_A_OFF = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
const LOC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOC_NONE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UNKNOWN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

let seq = 0;
const key = () => `chave-o10a-terminal-${++seq}-sintetico`;

function fixture() {
  const backend = inMemoryTerminalBackend({ now: () => new Date('2026-12-20T12:00:00.000Z') });
  backend.memory.addBusinessUnit(SCOPE, UNIT_A);
  backend.memory.addBusinessUnit(SCOPE, UNIT_B);
  backend.memory.addLocation(SCOPE, LOC_A, { businessUnitId: UNIT_A, active: true });
  backend.memory.addLocation(SCOPE, LOC_A_OFF, { businessUnitId: UNIT_A, active: false });
  backend.memory.addLocation(SCOPE, LOC_B, { businessUnitId: UNIT_B, active: true });
  backend.memory.addLocation(SCOPE, LOC_NONE, { businessUnitId: null, active: true });
  const ctx: TerminalActorContext = { scope: SCOPE, actorId: 'gerente-1', audit: async () => undefined };
  return { backend, service: new TerminalService(backend), ctx };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; status: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TerminalError) return { code: error.code, status: error.statusCode, message: error.message };
    return { code: `outro:${String(error)}`, status: 0, message: '' };
  }
  return { code: 'sem-erro', status: 0, message: '' };
}

describe('FIX-O10A (M-01): depósito padrão do terminal só da MESMA unidade', () => {
  it('terminal da unidade A recusa depósito padrão da unidade B (422 POS_TERMINAL_LOCATION_INVALID), na criação e na alteração', async () => {
    const { service, ctx } = fixture();
    const created = await refusal(service.create(ctx, { name: 'Caixa Loja A', code: 'CX-A', businessUnitId: UNIT_A, defaultLocationId: LOC_B }, key()));
    expect(created).toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID', status: 422 });
    expect(created.message).toMatch(/mesma unidade do terminal/u);
    expect(created.message).toMatch(/Estoque → Depósitos/u);

    const terminal = (await service.create(ctx, { name: 'Caixa Loja A', code: 'CX-A2', businessUnitId: UNIT_A, defaultLocationId: LOC_A }, key())).terminal;
    expect(terminal.defaultLocationId).toBe(LOC_A);
    const patched = await refusal(service.update(ctx, terminal.id, { defaultLocationId: LOC_B }));
    expect(patched).toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID', status: 422 });
    expect((await service.get(SCOPE, terminal.id)).defaultLocationId).toBe(LOC_A);
  });

  it('terminal sem unidade só aceita depósito sem unidade; terminal com unidade não aceita depósito sem unidade', async () => {
    const { service, ctx } = fixture();
    expect((await refusal(service.create(ctx, { name: 'Balcão', code: 'BALCAO-1', defaultLocationId: LOC_A }, key()))).code).toBe('POS_TERMINAL_LOCATION_INVALID');
    expect((await refusal(service.create(ctx, { name: 'Caixa A', code: 'CX-A3', businessUnitId: UNIT_A, defaultLocationId: LOC_NONE }, key()))).code)
      .toBe('POS_TERMINAL_LOCATION_INVALID');
    const balcao = await service.create(ctx, { name: 'Balcão', code: 'BALCAO-2', defaultLocationId: LOC_NONE }, key());
    expect(balcao.terminal).toMatchObject({ businessUnitId: null, defaultLocationId: LOC_NONE });
  });

  it('depósito inexistente e depósito desativado são recusados; tirar o depósito (null) e mudar só o nome continuam valendo', async () => {
    const { service, ctx } = fixture();
    expect((await refusal(service.create(ctx, { name: 'Caixa A', code: 'CX-A4', businessUnitId: UNIT_A, defaultLocationId: UNKNOWN }, key()))).code)
      .toBe('POS_TERMINAL_LOCATION_INVALID');
    const off = await refusal(service.create(ctx, { name: 'Caixa A', code: 'CX-A5', businessUnitId: UNIT_A, defaultLocationId: LOC_A_OFF }, key()));
    expect(off.code).toBe('POS_TERMINAL_LOCATION_INVALID');
    expect(off.message).toMatch(/desativado/u);

    const terminal = (await service.create(ctx, { name: 'Caixa A', code: 'CX-A6', businessUnitId: UNIT_A, defaultLocationId: LOC_A }, key())).terminal;
    expect((await service.update(ctx, terminal.id, { name: 'Caixa A (frente)' })).defaultLocationId).toBe(LOC_A);
    expect((await service.update(ctx, terminal.id, { defaultLocationId: null })).defaultLocationId).toBeNull();
  });

  it('a recusa do banco (gatilho da 001400) vira o mesmo erro do domínio, em português', () => {
    const translated = translateTerminalError({ code: '23514', hint: 'DZ23_POS_TERMINAL_LOCATION_OTHER_UNIT', message: 'POS_TERMINAL_LOCATION_OTHER_UNIT' });
    expect(translated).toBeInstanceOf(TerminalError);
    expect(translated).toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID', statusCode: 422 });
    expect((translated as TerminalError).message).toMatch(/mesma unidade do terminal/u);
    const inactive = translateTerminalError({ code: '23514', hint: 'DZ23_POS_TERMINAL_LOCATION_INACTIVE', message: 'POS_TERMINAL_LOCATION_INACTIVE' });
    expect((inactive as TerminalError).message).toMatch(/desativado/u);
  });
});

/*
 * JUNCAO-O11 (triagem O10, T1): a 001400 era a única migração F5 sem o bloco de papel. Agora, logo depois dos dois SET LOCAL
 * e antes de travar ou ler qualquer tabela, papel diferente de dz23_migrator (e não superusuário) para com mensagem clara.
 */
describe('FIX-O10A: migração 20261213001400 (estática)', () => {
  const sql = readFileSync(new URL('../api/src/database/migration/scripts/20261213001400_f5_terminal_deposito_da_unidade.sql', import.meta.url), 'utf8');
  it('confere o papel (dz23_migrator ou superusuário) antes de travar as tabelas, como as outras migrações F5', () => {
    const role = sql.indexOf("RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_DA_UNIDADE_MIGRATION_ROLE:%', CURRENT_USER");
    expect(role).toBeGreaterThan(sql.indexOf("SET LOCAL client_min_messages = warning;"));
    expect(role).toBeLessThan(sql.indexOf('LOCK TABLE public.pos_terminals'));
    expect(sql).toMatch(/IF CURRENT_USER <> 'dz23_migrator'\s+AND NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_roles WHERE rolname = CURRENT_USER AND rolsuper\) THEN/u);
  });
});
