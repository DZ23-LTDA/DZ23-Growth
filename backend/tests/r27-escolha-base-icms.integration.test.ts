import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { businessToday } from '../shared/src/business-date.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresCompanyStates } from '../api/src/fiscal/readiness/icms-base-guide.js';
import { CompanyTaxRulesService, PostgresTaxRuleRepository, createTaxRuleResolver, postgresCompanyTaxRulesBackend } from '../api/src/fiscal/tax-rules/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { IcmsBaseChoiceInput } from '../api/src/fiscal/tax-rules/index.js';

/*
 * PEND-257 no Postgres real: a troca encerra a escolha antiga e abre a nova na mesma transação, sem as duas valendo no mesmo dia; falha da trilha
 * desfaz tudo; duas pessoas ao mesmo tempo não gravam duas respostas; outra empresa não vê. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const REASON = 'Orientação SINTETICA do contador.';
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

describeWithDatabase('PEND-257: escolha por estado no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  let database: DatabaseService;
  let service: CompanyTaxRulesService<never>;

  async function company(timeZone = 'America/Sao_Paulo') {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, timezone) VALUES ($1, $2, $3, 'Empresa SINTETICO PEND-257', 'active', $4)", [companyId, tenantId, `pend257-${companyId}`, timeZone]);
    const { rows } = await admin.query<{ id: string }>(`INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, uf, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'SP', 'America/Sao_Paulo', 'teste:pend257') RETURNING id::text AS id`, [tenantId, companyId]);
    return { tenantId, companyId, establishmentId: rows[0]!.id };
  }
  type Scope = Awaited<ReturnType<typeof company>>;
  const choose = (scope: Scope, over: Partial<IcmsBaseChoiceInput> & { validFrom: string }, audit: () => Promise<void> = async () => undefined) =>
    service.chooseIcmsBase({ scope, actorId: 'dono-SINTETICO', audit }, { uf: 'SP', answer: 'fora', reason: REASON, accountantConfirmed: false, seen: [], ...over });
  const seenOf = async (scope: Scope) => (await service.icmsBase(scope)).choices.map((choice) => `${choice.id}@v${choice.version}`);
  const rowsOf = async (scope: Scope) => (await admin.query<{ from: string; to: string | null; open: boolean }>(
    `SELECT valid_from::text AS "from", valid_to::text AS "to", superseded_at IS NULL AS open FROM fiscal_company_tax_rules WHERE company_id = $1 ORDER BY recorded_at, valid_from`, [scope.companyId])).rows;
  const answerAt = async (scope: Scope, factDate: string) => {
    const found = await createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(database), clock: { now: () => new Date(Date.now() + 1000) } })
      .resolve(scope, { taxKind: 'icms', factDate, knownAt: new Date(), match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, jurisdiction: { uf: 'SP' } });
    return found.ok ? found.rule.scenarios[0] : found.code;
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl })));
    service = new CompanyTaxRulesService(postgresCompanyTaxRulesBackend(database, { now: () => new Date() })) as unknown as CompanyTaxRulesService<never>;
  });
  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('grava, troca de um dia em diante e o cálculo responde por data; outra empresa não vê', async () => {
    const scope = await company();
    const { today } = await service.icmsBase(scope);
    expect(today).toBe(businessToday(new Date(), 'America/Sao_Paulo'));
    await choose(scope, { validFrom: today });
    const change = addDays(today, 30);
    const { choices } = await choose(scope, { validFrom: change, answer: 'dentro', seen: await seenOf(scope) });
    expect(choices.map((choice) => [choice.validFrom, choice.validTo, choice.answer])).toEqual([[today, change, 'fora'], [change, null, 'dentro']]);
    expect(await answerAt(scope, addDays(change, -1))).toBe('efeito:cbs-ibs-fora-da-base-do-icms');
    expect(await answerAt(scope, change)).toBe('efeito:cbs-ibs-na-base-do-icms');
    expect(await rowsOf(scope)).toHaveLength(3); // a versão antiga continua guardada
    expect((await choose(scope, { validFrom: change, answer: 'dentro' })).replayed).toBe(true);
    expect((await service.icmsBase(await company())).choices).toEqual([]);
  });

  it('nova escolha antes de uma troca já marcada: passa pela trava de sobreposição do banco e responde em todos os dias', async () => {
    const scope = await company();
    const { today } = await service.icmsBase(scope);
    await choose(scope, { validFrom: today });
    await choose(scope, { validFrom: addDays(today, 60), answer: 'dentro', seen: await seenOf(scope) });
    await choose(scope, { validFrom: addDays(today, 30), reason: 'Nova orientação SINTETICA.', seen: await seenOf(scope) });
    for (const days of [0, 29, 30, 59, 60, 400]) expect(await answerAt(scope, addDays(today, days)), `dia ${days}`).toBe('efeito:cbs-ibs-fora-da-base-do-icms');
  });

  it('trilha fora do ar desfaz tudo; dia passado é recusado', async () => {
    const scope = await company();
    const { today } = await service.icmsBase(scope);
    await choose(scope, { validFrom: today });
    const before = await rowsOf(scope);
    await expect(choose(scope, { validFrom: addDays(today, 5), answer: 'dentro', seen: await seenOf(scope) }, async () => { throw new Error('trilha SINTETICA fora do ar'); })).rejects.toThrow(/trilha/u);
    await expect(choose(scope, { validFrom: addDays(today, -1), answer: 'dentro', seen: await seenOf(scope) })).rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    expect(await rowsOf(scope)).toEqual(before);
  });

  it('duas respostas diferentes ao mesmo tempo: uma grava, a outra é avisada', async () => {
    const scope = await company();
    const { today } = await service.icmsBase(scope);
    const results = await Promise.allSettled([choose(scope, { validFrom: today }), choose(scope, { validFrom: today, answer: 'dentro' })]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'TAX_RULE_VERSION_CONFLICT' });
    expect((await rowsOf(scope)).filter((row) => row.open)).toHaveLength(1);
  });

  it('o dia é o do fuso da empresa e os estados são os dos estabelecimentos ativos', async () => {
    const scope = await company('America/Rio_Branco');
    expect((await service.icmsBase(scope)).today).toBe(businessToday(new Date(), 'America/Rio_Branco'));
    expect(await postgresCompanyStates(database)(scope)).toEqual(['SP']);
  });
});