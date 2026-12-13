import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_OPERATION_RULES,
  defaultOperationRuleId,
  FiscalProfileService,
  inMemoryFiscalProfileBackend,
  normalizeOperationRuleInput,
} from '../api/src/fiscal/profile/index.js';
import { cfopScope } from '../shared/src/fiscal-codes-ext.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FiscalProfileActorContext, FiscalProfileError, OperationRuleInput } from '../api/src/fiscal/profile/index.js';

/*
 * F4-C2: regras por operação (natureza de operação) — CFOP por abrangência, CST/CSOSN, cClassTrib, versão nova a cada
 * gravação (nunca UPDATE), regras padrão SEM alíquota (decisão 2 do plano: alíquota interna e ISS são do contador).
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO', companyId: 'company-A-SINTETICO' };

function fakeClock(start: string) {
  let current = new Date(start);
  return { now: () => new Date(current.getTime()), set: (value: string) => { current = new Date(value); } };
}

function setup() {
  const clock = fakeClock('2026-12-01T12:00:00.000Z');
  const backend = inMemoryFiscalProfileBackend({ clock });
  const service = new FiscalProfileService({ backend, clock });
  const events: AuditEvent[] = [];
  const ctx: FiscalProfileActorContext = { scope: SCOPE, actorId: 'contador-SINTETICO', audit: async (event) => { events.push(event); } };
  let seq = 0;
  const key = () => `chave-c2-regra-${++seq}-SINTETICO`;
  return { clock, service, ctx, key, events };
}

const rejection = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as FiscalProfileError);

const sale = (overrides: Partial<OperationRuleInput> = {}): OperationRuleInput => ({
  name: 'Venda SINTETICO', documentType: 'nfe', purpose: 'normal', cfopInternal: '5.102', cfopInterstate: '6102', cfopExport: null,
  icms: { csosn: '102' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' }, validFrom: '2026-01-01', ...overrides,
});

/** Tabela oficial de CFOP (IT 2023.002 v2.10, B2): código → abrangência. */
function officialCfops(): Map<string, string> {
  const text = gunzipSync(readFileSync(new URL('../data/tabelas-fiscais/cfop.csv.gz', import.meta.url))).toString('utf8');
  const table = new Map<string, string>();
  for (const line of text.split('\n').slice(1)) {
    const match = /^(\d{4});.*;"(\{.*\})"\r?$/u.exec(line);
    if (!match) continue;
    const parsed = JSON.parse(match[2]!.replace(/""/gu, '"')) as { abrangencia: string };
    table.set(match[1]!, parsed.abrangencia);
  }
  expect(table.size).toBeGreaterThan(500);
  return table;
}

describe('F4-C2: regras de operação padrão', () => {
  it('regra de operação padrão não traz alíquota inventada', () => {
    expect(DEFAULT_OPERATION_RULES.length).toBeGreaterThanOrEqual(8);
    for (const rule of DEFAULT_OPERATION_RULES) {
      expect(rule.taxes.icms.ratePpm, rule.key).toBeNull();
      expect(rule.taxes.iss.ratePpm, rule.key).toBeNull();
      expect(rule.taxes.icms.baseReductionPpm, rule.key).toBe(0);
      // CST/CSOSN dependem do regime e do produto: ficam para o contador.
      expect([rule.taxes.icms.cst, rule.taxes.icms.csosn, rule.taxes.ipi.cst, rule.taxes.pisCofins.cst, rule.taxes.ibsCbs.cstIbsCbs,
        rule.taxes.ibsCbs.cclasstrib, rule.taxes.icms.cBenef], rule.key).toEqual([null, null, null, null, null, null, null]);
      expect(rule.validatedBy, rule.key).toBeNull();
    }
    expect(DEFAULT_OPERATION_RULES.map((rule) => rule.name)).toEqual(expect.arrayContaining([
      'Venda de mercadoria', 'Venda de produção própria', 'Prestação de serviço', 'Devolução de venda', 'Remessa',
      'Prestação de serviço de transporte', 'Serviço de comunicação', 'Fornecimento de gás',
    ]));
  });

  it('CFOP das regras padrão existe na tabela oficial com a abrangência certa', () => {
    const table = officialCfops();
    for (const rule of DEFAULT_OPERATION_RULES) {
      for (const [field, scope] of [['cfopInternal', 'interna'], ['cfopInterstate', 'interestadual'], ['cfopExport', 'exterior']] as const) {
        const cfop = rule[field];
        if (cfop === null) continue;
        expect(table.get(cfop), `${rule.key}.${field} ${cfop}`).toBe(scope);
      }
    }
    expect(DEFAULT_OPERATION_RULES.find((rule) => rule.key === 'venda_mercadoria')).toMatchObject({ cfopInternal: '5102', cfopInterstate: '6102', cfopExport: '7102' });
    expect(DEFAULT_OPERATION_RULES.find((rule) => rule.key === 'prestacao_servico')).toMatchObject({ documentType: 'nfse', cfopInternal: null });
  });

  it('instalar as padrão é idempotente e o id é determinístico (o mesmo do backfill da migração)', async () => {
    const { service, ctx, events } = setup();
    const first = await service.installDefaultOperationRules(ctx);
    expect(first.created).toBe(DEFAULT_OPERATION_RULES.length);
    const again = await service.installDefaultOperationRules(ctx);
    expect(again.created).toBe(0);
    const list = await service.listOperationRules(SCOPE, '2026-12-10');
    expect(list.map((rule) => rule.id).sort()).toEqual(DEFAULT_OPERATION_RULES.map((rule) => defaultOperationRuleId(SCOPE, rule.key)).sort());
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.operation_rule.defaults']);
  });

  it('A-07: dois "instalar padrão" ao mesmo tempo → os dois terminam, as padrão saem uma vez só (sem 409)', async () => {
    const { service, ctx, events } = setup();
    const [first, second] = await Promise.all([service.installDefaultOperationRules(ctx), service.installDefaultOperationRules(ctx)]);
    expect(first.created + second.created).toBe(DEFAULT_OPERATION_RULES.length);
    expect(Math.min(first.created, second.created)).toBe(0);
    expect(await service.listOperationRules(SCOPE, '2026-12-10')).toHaveLength(DEFAULT_OPERATION_RULES.length);
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.operation_rule.defaults']);
  });
});

describe('F4-C2: gravar regra de operação', () => {
  it('salvar regra cria versão nova e mantém a anterior', async () => {
    const { clock, service, ctx, key, events } = setup();
    const v1 = await service.saveOperationRule(ctx, sale(), key());
    expect(v1).toMatchObject({ version: 1, cfopInternal: '5102', cfopInterstate: '6102', icms: { csosn: '102', ratePpm: null }, supersededAt: null });
    const beforeEdit = clock.now();

    clock.set('2026-12-02T08:00:00.000Z');
    const v2 = await service.saveOperationRule(ctx, sale({ ruleId: v1.id, expectedVersion: 1, name: 'Venda SINTETICO revisada', icms: { csosn: '101' } }), key());
    expect(v2).toMatchObject({ id: v1.id, version: 2, name: 'Venda SINTETICO revisada', icms: { csosn: '101' } });

    const old = await service.listOperationRules(SCOPE, '2026-12-10', beforeEdit);
    expect(old.map((rule) => [rule.id, rule.version, rule.name])).toEqual([[v1.id, 1, 'Venda SINTETICO']]);
    const now = await service.listOperationRules(SCOPE, '2026-12-10');
    expect(now.map((rule) => [rule.version, rule.name])).toEqual([[2, 'Venda SINTETICO revisada']]);
    const history = await service.operationRuleHistory(SCOPE, v1.id);
    expect(history.map((rule) => [rule.version, rule.supersededAt])).toEqual([[1, '2026-12-02T08:00:00.000Z'], [2, null]]);
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.operation_rule.create', 'fiscal_rule.operation_rule.version']);
  });

  it('versão desatualizada → 409; regra de outra empresa → 404; mesmo nome na vigência → 409', async () => {
    const { clock, service, ctx, key } = setup();
    const v1 = await service.saveOperationRule(ctx, sale(), key());
    clock.set('2026-12-02T00:00:00.000Z');
    await service.saveOperationRule(ctx, sale({ ruleId: v1.id, expectedVersion: 1, name: 'Venda SINTETICO 2' }), key());
    clock.set('2026-12-03T00:00:00.000Z');
    expect((await rejection(service.saveOperationRule(ctx, sale({ ruleId: v1.id, expectedVersion: 1 }), key())))?.code)
      .toBe('FISCAL_OPERATION_RULE_VERSION_CONFLICT');
    const foreign = { ...ctx, scope: { tenantId: 'tenant-SINTETICO', companyId: 'company-B-SINTETICO' } };
    expect((await rejection(service.saveOperationRule(foreign, sale({ ruleId: v1.id, expectedVersion: 2 }), key())))?.code)
      .toBe('FISCAL_OPERATION_RULE_NOT_FOUND');
    expect((await rejection(service.saveOperationRule(ctx, sale({ name: 'venda sintetico 2' }), key())))?.code)
      .toBe('FISCAL_OPERATION_RULE_NAME_TAKEN');
  });

  it('vigência: a regra só vale entre validFrom e validTo', async () => {
    const { service, ctx, key, clock } = setup();
    const rule = await service.saveOperationRule(ctx, sale({ validFrom: '2026-01-01', validTo: '2027-01-01' }), key());
    expect((await service.operationRuleAt(SCOPE, rule.id, '2026-12-31', clock.now())).id).toBe(rule.id);
    expect((await rejection(service.operationRuleAt(SCOPE, rule.id, '2027-01-01', clock.now())))?.code).toBe('FISCAL_OPERATION_RULE_NOT_FOUND');
  });

  it('mesma chave e mesmo pedido → a mesma versão; outro pedido → 409', async () => {
    const { service, ctx } = setup();
    const k = 'chave-c2-regra-repetida-SINTETICO';
    const first = await service.saveOperationRule(ctx, sale(), k);
    const again = await service.saveOperationRule(ctx, sale(), k);
    expect([again.id, again.version]).toEqual([first.id, first.version]);
    expect((await rejection(service.saveOperationRule(ctx, sale({ name: 'Outra SINTETICO' }), k)))?.code).toBe('FISCAL_OPERATION_RULE_IDEMPOTENCY_CONFLICT');
  });
});

describe('F4-C2: validação da regra de operação', () => {
  it.each([
    ['CFOP interno com abrangência interestadual', { cfopInternal: '6102' }],
    ['CFOP interestadual com abrangência interna', { cfopInterstate: '5102' }],
    ['CFOP de exportação interno', { cfopExport: '5102' }],
    ['CFOP sem forma', { cfopInternal: '4102' }],
    ['NFS-e com CFOP', { documentType: 'nfse' as const, cfopInternal: '5933' }],
    ['CST de ICMS com 3 dígitos', { icms: { cst: '000' } }],
    ['CSOSN com 2 dígitos', { icms: { csosn: '02' } }],
    ['alíquota em percentual quebrado', { icms: { ratePpm: 18.5 } }],
    ['alíquota acima de 100 %', { iss: { ratePpm: 1_000_001 } }],
    ['cClassTrib com 5 dígitos', { ibsCbs: { cclasstrib: '00001' } }],
    ['LC 116 sem forma', { iss: { lc116: '1.1' } }],
    ['vigência invertida', { validFrom: '2026-02-01', validTo: '2026-01-01' }],
    ['data impossível', { validFrom: '2026-02-30' }],
    ['modelo fora da lista', { documentType: 'mdfe' as unknown as OperationRuleInput['documentType'] }],
    ['nome vazio', { name: '  ' }],
  ])('%s → FISCAL_OPERATION_RULE_INVALID', (_label, overrides) => {
    let code: string | undefined;
    try {
      normalizeOperationRuleInput(sale(overrides as Partial<OperationRuleInput>));
    } catch (error) {
      code = (error as FiscalProfileError).code;
    }
    expect(code).toBe('FISCAL_OPERATION_RULE_INVALID');
  });

  it('normaliza máscara de CFOP e de LC 116; alíquota da empresa em ppm inteiro é aceita', () => {
    const content = normalizeOperationRuleInput(sale({ cfopInternal: '5.102', iss: { lc116: '01.07', ratePpm: 20_000, retained: true } }));
    expect(content.cfopInternal).toBe('5102');
    expect(cfopScope(content.cfopInternal!)).toBe('interna');
    expect(content.taxes.iss).toEqual({ lc116: '0107', ratePpm: 20_000, retained: true, municipalTaxCode: null });
  });
});
