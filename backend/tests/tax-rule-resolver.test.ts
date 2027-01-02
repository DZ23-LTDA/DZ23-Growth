import { describe, expect, it } from 'vitest';

import {
  InMemoryTaxCalculationRepository,
  taxCalculationId,
  taxInputSha256,
} from '../api/src/fiscal/tax-engine/calculation.repository.js';
import {
  createTaxRuleResolver,
  InMemoryTaxRuleRepository,
  instantKey,
  isVisibleAt,
  selectTaxRule,
  TaxRuleError,
} from '../api/src/fiscal/tax-rules/index.js';

import type { TaxCalculationSnapshotInput } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import type { TaxClock, TaxRule, TaxRuleQuery } from '../api/src/fiscal/tax-rules/index.js';

/*
 * F4-C1 (ADR-0004 §2.1, §2.3, §2.6 e §2.7): resolvedor bi-temporal das regras tributárias e snapshot do cálculo.
 * Todas as regras aqui são SINTETICO (configuração de teste, nunca lei): os números não são alíquota legal.
 */

const SCOPE = { tenantId: 'tenant-SINTETICO', companyId: 'company-SINTETICO-A', establishmentId: '0b7c2d1e-6f4a-4b3c-8d2e-1f0a9b8c7d6e' };
const OTHER_ESTABLISHMENT = '1c8d3e2f-7a5b-4c4d-9e3f-2a1b0c9d8e7f';
const OWNER = { tenantId: SCOPE.tenantId, companyId: SCOPE.companyId };
const at = (iso: string) => new Date(iso);
const fixedClock = (iso: string): TaxClock => ({ now: () => at(iso) });

const SOURCE_SINTETICO = {
  act: 'Configuração SINTETICO da empresa de teste (não é lei)',
  url: '',
  article: null,
  publishedOn: null,
  capturedOn: '2026-12-01',
  documentSha256: '',
  status: 'configurada_empresa' as const,
  validatedBy: null,
};
const SOURCE_PENDENTE = {
  act: 'Resolução SINTETICO prevista (ainda não publicada)',
  url: '',
  article: 'art. SINTETICO',
  publishedOn: null,
  capturedOn: '2026-12-01',
  documentSha256: '',
  status: 'pendente_fonte' as const,
  validatedBy: null,
};

function companyRule(overrides: Record<string, unknown> = {}) {
  return {
    taxKind: 'icms',
    scope: { kind: 'empresa', companyId: SCOPE.companyId },
    match: {},
    ratePpm: 170000,
    baseReductionPpm: 0,
    mvaPpm: null,
    cst: '00',
    csosn: null,
    cstIbsCbs: null,
    validFrom: '2026-01-01',
    validTo: null,
    source: SOURCE_SINTETICO,
    scenarios: ['SINTETICO-c1'],
    ...overrides,
  };
}

function catalogRule(overrides: Record<string, unknown> = {}) {
  return companyRule({ scope: { kind: 'uf', uf: 'SP' }, source: { ...SOURCE_PENDENTE }, ratePpm: null, ...overrides });
}

const query = (overrides: Partial<TaxRuleQuery> = {}): TaxRuleQuery => ({
  taxKind: 'icms',
  factDate: '2026-12-10',
  knownAt: at('2026-12-20T00:00:00Z'),
  match: { ufOrigin: 'SP', ufDestination: 'SP', ncmPrefix: '22030000', documentType: 'nfe' },
  ...overrides,
});

async function resolveWith(repository: InMemoryTaxRuleRepository, q: TaxRuleQuery, clock = fixedClock('2026-12-31T00:00:00Z')) {
  return createTaxRuleResolver({ repository, clock }).resolve(SCOPE, q);
}

describe('F4-C1: resolvedor bi-temporal das regras tributárias', () => {
  it('resolve pela vigência da data do fato', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('regra-a', companyRule({ ratePpm: 170000, validFrom: '2026-01-01', validTo: '2027-01-01' }), at('2026-12-01T12:00:00Z'), OWNER);
    repository.record('regra-b', companyRule({ ratePpm: 180000, validFrom: '2027-01-01', validTo: null }), at('2026-12-01T12:00:00Z'), OWNER);

    const dec31 = await resolveWith(repository, query({ factDate: '2026-12-31' }));
    expect(dec31).toMatchObject({ ok: true, rule: { id: 'regra-a', ratePpm: 170000 } });
    const jan01 = await resolveWith(repository, query({ factDate: '2027-01-01' }));
    expect(jan01).toMatchObject({ ok: true, rule: { id: 'regra-b', ratePpm: 180000 } });
  });

  it('knownAt antes da correção devolve a versão antiga', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('icms-xx', companyRule({ ratePpm: 170000 }), at('2026-12-01T12:00:00Z'), OWNER);
    const v2 = repository.record('icms-xx', companyRule({ ratePpm: 180000 }), at('2026-12-15T12:00:00Z'), OWNER);

    const before = await resolveWith(repository, query({ knownAt: at('2026-12-10T15:00:00Z') }));
    expect(before).toMatchObject({ ok: true, rule: { id: 'icms-xx', version: 1, ratePpm: 170000 } });
    const after = await resolveWith(repository, query({ knownAt: at('2026-12-16T09:00:00Z') }));
    expect(after).toMatchObject({ ok: true, rule: { id: 'icms-xx', version: 2, ratePpm: 180000 } });

    // A correção não esbarra na exclusão: v1 [T1, T) e v2 [T, ∞) com o MESMO instante T.
    const versions = repository.all().filter((rule) => rule.id === 'icms-xx');
    expect(versions.map((rule) => rule.version)).toEqual([1, 2]);
    expect(versions[0]!.supersededAt).toBe(v2.recordedAt);
    // No instante exato da correção já vale a v2 (intervalo semiaberto).
    const exact = await resolveWith(repository, query({ knownAt: at('2026-12-15T12:00:00Z') }));
    expect(exact).toMatchObject({ ok: true, rule: { version: 2 } });
  });

  it('estabelecimento vence empresa que vence UF', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('uf-sp', catalogRule({ source: { ...SOURCE_PENDENTE, status: 'pendente_fonte' } }), at('2026-12-01T00:00:00Z'));
    const withUfOnly = await resolveWith(repository, query());
    expect(withUfOnly).toMatchObject({ ok: false, code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE' });

    repository.record('empresa', companyRule({ ratePpm: 170000 }), at('2026-12-01T00:00:00Z'), OWNER);
    expect(await resolveWith(repository, query())).toMatchObject({ ok: true, rule: { id: 'empresa' } });

    repository.record('filial', companyRule({ ratePpm: 120000, scope: { kind: 'estabelecimento', establishmentId: SCOPE.establishmentId } }),
      at('2026-12-01T00:00:00Z'), OWNER);
    repository.record('outra-filial', companyRule({ ratePpm: 90000, scope: { kind: 'estabelecimento', establishmentId: OTHER_ESTABLISHMENT } }),
      at('2026-12-01T00:00:00Z'), OWNER);
    expect(await resolveWith(repository, query())).toMatchObject({ ok: true, rule: { id: 'filial', ratePpm: 120000 } });
  });

  it('NCM de 8 dígitos vence prefixo', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('capitulo', companyRule({ ratePpm: 100000, match: { ncmPrefix: '22' } }), at('2026-12-01T00:00:00Z'), OWNER);
    repository.record('posicao', companyRule({ ratePpm: 110000, match: { ncmPrefix: '2203' } }), at('2026-12-01T00:00:00Z'), OWNER);
    repository.record('ncm-inteira', companyRule({ ratePpm: 120000, match: { ncmPrefix: '22030000' } }), at('2026-12-01T00:00:00Z'), OWNER);

    expect(await resolveWith(repository, query())).toMatchObject({ ok: true, rule: { id: 'ncm-inteira' } });
    expect(await resolveWith(repository, query({ match: { ufOrigin: 'SP', ncmPrefix: '22039999' } }))).toMatchObject({ ok: true, rule: { id: 'posicao' } });
    expect(await resolveWith(repository, query({ match: { ufOrigin: 'SP', ncmPrefix: '22990000' } }))).toMatchObject({ ok: true, rule: { id: 'capitulo' } });
    // Critério que o item não tem não bate.
    expect(await resolveWith(repository, query({ match: { ufOrigin: 'SP' } }))).toMatchObject({ ok: false, code: 'TAX_RULE_NOT_FOUND' });
  });

  it('cClassTrib exato vence regra sem cClassTrib, e CFOP vence NCM (ordem fixa do vetor)', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('ncm', companyRule({ taxKind: 'cbs', ratePpm: 1000, match: { ncmPrefix: '22030000' } }), at('2026-12-01T00:00:00Z'), OWNER);
    repository.record('cfop', companyRule({ taxKind: 'cbs', ratePpm: 2000, match: { cfop: '5102' } }), at('2026-12-01T00:00:00Z'), OWNER);
    repository.record('cclass', companyRule({ taxKind: 'cbs', ratePpm: 3000, match: { cclasstrib: '000001' } }), at('2026-12-01T00:00:00Z'), OWNER);
    const item = { ufOrigin: 'SP', ncmPrefix: '22030000', cfop: '5102' } as const;
    expect(await resolveWith(repository, query({ taxKind: 'cbs', match: item }))).toMatchObject({ ok: true, rule: { id: 'cfop' } });
    expect(await resolveWith(repository, query({ taxKind: 'cbs', match: { ...item, cclasstrib: '000001' } }))).toMatchObject({ ok: true, rule: { id: 'cclass' } });
  });

  it('regra pendente_fonte recusa com TAX_RULE_PENDING_OFFICIAL_SOURCE e diz o que falta', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('cbs-ano-seguinte', catalogRule({ taxKind: 'cbs', scope: { kind: 'nacional' }, validFrom: '2027-01-01' }), at('2026-12-01T00:00:00Z'));
    const outcome = await resolveWith(repository, query({ taxKind: 'cbs', factDate: '2027-01-05' }));
    expect(outcome).toMatchObject({ ok: false, code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE', taxKind: 'cbs', ruleIds: ['cbs-ano-seguinte@v1'] });
    if (outcome.ok) throw new Error('esperado recusa');
    expect(outcome.missing).toContain('Resolução SINTETICO prevista');
    expect(outcome.missing).toContain('art. SINTETICO');
    expect(outcome.missing).toContain('ainda não foi publicada');
  });

  it('pendente_fonte não aceita alíquota (sem ato não há número)', () => {
    const repository = new InMemoryTaxRuleRepository();
    expect(() => repository.record('x', catalogRule({ ratePpm: 9000 }), at('2026-12-01T00:00:00Z')))
      .toThrow(expect.objectContaining({ code: 'TAX_RULE_INVALID' }));
  });

  it('sem regra → TAX_RULE_NOT_FOUND com o imposto e os critérios', async () => {
    const outcome = await resolveWith(new InMemoryTaxRuleRepository(), query({ taxKind: 'iss', match: { lc116: '0107', documentType: 'nfse' },
      jurisdiction: { cityIbge: '3550308' } }));
    expect(outcome).toMatchObject({ ok: false, code: 'TAX_RULE_NOT_FOUND', taxKind: 'iss' });
    if (outcome.ok) throw new Error('esperado recusa');
    expect(outcome.missing).toContain('ISS');
    expect(outcome.missing).toContain('10/12/2026');
    expect(outcome.missing).toContain('serviço 01.07 da LC 116');
    expect(outcome.missing).toContain('município 3550308');
  });

  it('a recusa fala com o dono da empresa: sem nome de campo e sem id interno', async () => {
    const outcome = await resolveWith(new InMemoryTaxRuleRepository(), query({ match: { operationId: '0c5a0000-0000-4000-8000-0000000000aa', regime: 'lucro_real', ufOrigin: 'MG',
      ufDestination: 'SP', ncmPrefix: '22030000', cfop: '6102', recipientIcmsTaxpayer: '9', finalConsumer: true, documentType: 'nfe', cclasstrib: '000001' } }));
    if (outcome.ok) throw new Error('esperado recusa');
    expect(outcome.missing).not.toMatch(/=|operationId|0c5a0000|lucro_real|ncmPrefix|true/u);
    expect(outcome.missing).toContain('NCM 22030000');
    expect(outcome.missing).toContain('saída de MG, destino SP');
    expect(outcome.missing).toContain('lucro real');
    expect(outcome.missing).toContain('cliente não contribuinte do ICMS');
  });

  it('tributo extinto não volta por regra da empresa: o motor recusa e diz desde quando ele acabou', async () => {
    const extinto = (match: Record<string, unknown>) => catalogRule({ taxKind: 'pis_retido', scope: { kind: 'nacional' }, match, validFrom: '2027-01-01', scenarios: ['efeito:tributo-extinto'],
      source: { ...SOURCE_PENDENTE, status: 'oficial', url: 'https://www.planalto.gov.br/SINTETICO', documentSha256: 'a'.repeat(64) } });
    const pergunta = (factDate: string) => query({ taxKind: 'pis_retido', factDate, match: { documentType: 'nfse', regime: 'lucro_real' } });
    for (const scope of [{ kind: 'empresa', companyId: SCOPE.companyId }, { kind: 'estabelecimento', establishmentId: SCOPE.establishmentId }]) {
      const repository = new InMemoryTaxRuleRepository();
      repository.record('pis-retido-extinto', extinto({ documentType: 'nfse' }), at('2026-12-01T00:00:00Z'));
      expect(await resolveWith(repository, pergunta('2027-01-01'))).toMatchObject({ ok: true, rule: { id: 'pis-retido-extinto', ratePpm: null } });
      repository.record('da-empresa', companyRule({ taxKind: 'pis_retido', ratePpm: 6_500, scope }), at('2026-12-02T00:00:00Z'), OWNER);
      expect(await resolveWith(repository, pergunta('2026-12-31'))).toMatchObject({ ok: true, rule: { id: 'da-empresa', ratePpm: 6_500 } });
      const outcome = await resolveWith(repository, pergunta('2027-01-01'));
      expect(outcome).toMatchObject({ ok: false, code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'pis_retido', ruleIds: ['da-empresa@v1'] });
      if (outcome.ok) throw new Error('esperado recusa');
      expect(outcome.missing).toMatch(/PIS retido acabou em 01\/01\/2027/u);
      expect(outcome.missing).not.toMatch(/[Cc]adastre/u);
    }
  });

  it('duas regras empatadas montadas em memória → TAX_RULE_AMBIGUOUS com os ids (nunca escolhe calado)', () => {
    const base: TaxRule = {
      id: 'a', version: 1, taxKind: 'icms', scope: { kind: 'empresa', companyId: SCOPE.companyId }, match: { ncmPrefix: '2203' }, ratePpm: 170000,
      baseReductionPpm: 0, mvaPpm: null, cst: '00', csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null,
      recordedAt: '2026-12-01T00:00:00.000000Z', supersededAt: null, source: SOURCE_SINTETICO, scenarios: [],
    };
    const outcome = selectTaxRule([base, { ...base, id: 'b', ratePpm: 180000 }], SCOPE, query());
    expect(outcome).toMatchObject({ ok: false, code: 'TAX_RULE_AMBIGUOUS', ruleIds: ['a@v1', 'b@v1'] });
  });

  it('o repositório em memória recusa sobreposição como a exclusão do banco', () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('a', companyRule(), at('2026-12-01T00:00:00Z'), OWNER);
    expect(() => repository.record('b', companyRule({ ratePpm: 180000 }), at('2026-12-02T00:00:00Z'), OWNER))
      .toThrow(expect.objectContaining({ code: 'TAX_RULE_INVALID' }));
    // Vigências que não se tocam convivem.
    repository.record('c', companyRule({ validFrom: '2025-01-01', validTo: '2026-01-01' }), at('2026-12-02T00:00:00Z'), OWNER);
  });

  it('knownAt no futuro do relógio injetado → TAX_KNOWN_AT_IN_FUTURE', async () => {
    const repository = new InMemoryTaxRuleRepository();
    await expect(resolveWith(repository, query({ knownAt: at('2026-12-10T15:00:00.001Z') }), fixedClock('2026-12-10T15:00:00Z')))
      .rejects.toMatchObject({ code: 'TAX_KNOWN_AT_IN_FUTURE', statusCode: 422 });
    // Igual ao relógio vale.
    await expect(resolveWith(repository, query({ knownAt: at('2026-12-10T15:00:00Z') }), fixedClock('2026-12-10T15:00:00Z')))
      .resolves.toMatchObject({ ok: false, code: 'TAX_RULE_NOT_FOUND' });
  });

  it('o resolvedor exige relógio injetado e data do fato válida', async () => {
    const repository = new InMemoryTaxRuleRepository();
    expect(() => createTaxRuleResolver({ repository } as unknown as Parameters<typeof createTaxRuleResolver>[0])).toThrow(TaxRuleError);
    await expect(resolveWith(repository, query({ factDate: '2026-02-30' }))).rejects.toMatchObject({ code: 'TAX_FACT_DATE_INVALID' });
    await expect(resolveWith(repository, query({ factDate: '10/12/2026' }))).rejects.toMatchObject({ code: 'TAX_FACT_DATE_INVALID' });
    await expect(resolveWith(repository, query({ match: { ncmPrefix: '22.03' } }))).rejects.toMatchObject({ code: 'TAX_RULE_QUERY_INVALID' });
  });

  it('visibilidade compara instantes com microssegundo do banco e milissegundo do JS', () => {
    const rule = { validFrom: '2026-01-01', validTo: null, recordedAt: '2026-12-15T12:00:00.000500Z', supersededAt: null };
    expect(isVisibleAt(rule, '2026-12-20', at('2026-12-15T12:00:00.000Z'))).toBe(false);
    expect(isVisibleAt(rule, '2026-12-20', at('2026-12-15T12:00:00.001Z'))).toBe(true);
    expect(instantKey(at('2026-12-15T12:00:00.123Z'))).toBe('2026-12-15T12:00:00.123000Z');
  });

  it('FIX-O2: isVisibleAt recusa data do fato fora de AAAA-MM-DD (nunca compara texto torto)', () => {
    const rule = { validFrom: '2026-01-01', validTo: null, recordedAt: '2026-12-01T00:00:00.000000Z', supersededAt: null };
    for (const factDate of ['31/12/2026', '2026-1-5', '', '2026-02-30']) {
      expect(() => isVisibleAt(rule, factDate, at('2026-12-20T00:00:00Z'))).toThrow(expect.objectContaining({ code: 'TAX_FACT_DATE_INVALID' }));
    }
  });

  it('FIX-O2: estabelecimento do escopo precisa ser um uuid; caixa e espaços não mudam a regra escolhida', async () => {
    const repository = new InMemoryTaxRuleRepository();
    repository.record('empresa', companyRule({ ratePpm: 170000 }), at('2026-12-01T00:00:00Z'), OWNER);
    repository.record('filial', companyRule({ ratePpm: 120000, scope: { kind: 'estabelecimento', establishmentId: SCOPE.establishmentId } }),
      at('2026-12-01T00:00:00Z'), OWNER);
    const resolver = createTaxRuleResolver({ repository, clock: fixedClock('2026-12-31T00:00:00Z') });
    await expect(resolver.resolve({ ...SCOPE, establishmentId: 'filial-1' }, query())).rejects.toMatchObject({ code: 'TAX_RULE_QUERY_INVALID' });
    const upper = await resolver.resolve({ ...SCOPE, establishmentId: ` ${SCOPE.establishmentId.toUpperCase()} ` }, query());
    expect(upper).toMatchObject({ ok: true, rule: { id: 'filial', ratePpm: 120000 } });
  });
});

describe('F4-C1: snapshot do cálculo', () => {
  const ruleRef = { id: 'icms-xx', version: 1 };
  const snapshot = (overrides: Partial<TaxCalculationSnapshotInput> = {}): TaxCalculationSnapshotInput => ({
    tenantId: SCOPE.tenantId,
    companyId: SCOPE.companyId,
    establishmentId: SCOPE.establishmentId,
    input: { SINTETICO: true, items: [{ itemId: 'i1', unitCents: 66670, quantity: '1.0000' }], knownAt: at('2026-12-10T15:00:00Z') },
    factDate: '2026-12-10',
    knownAt: at('2026-12-10T15:00:00Z'),
    engineVersion: 'fiscal-engine:v1',
    roundingRule: 'nbr5891-half-even-v1',
    rules: [ruleRef],
    result: {
      items: [{ itemId: 'i1', taxes: [{ taxKind: 'icms', cst: '00', baseCents: 66670, ratePpm: 170000, amountCents: 11334, ruleId: 'icms-xx',
        ruleVersion: 1, informative: false, withheld: false }] }],
      totals: { icms: { baseCents: 66670, amountCents: 11334 } },
    },
    totalCents: 11334,
    createdBy: 'teste:SINTETICO',
    ...overrides,
  });

  it('snapshot repetido com o mesmo insumo e knownAt é replay', async () => {
    const repository = new InMemoryTaxCalculationRepository();
    const first = await repository.insert(undefined, snapshot());
    const second = await repository.insert(undefined, snapshot({ createdBy: 'outra-pessoa' }));
    expect(first.replay).toBe(false);
    expect(second).toEqual({ id: first.id, replay: true });
    expect(repository.size()).toBe(1);
    // O id é o determinístico de (empresa, hash do insumo, knownAt).
    expect(first.id).toBe(taxCalculationId(SCOPE.companyId, taxInputSha256(snapshot().input), at('2026-12-10T15:00:00Z')));
    // Outro knownAt → outro snapshot.
    const later = await repository.insert(undefined, snapshot({ knownAt: at('2026-12-16T09:00:00Z') }));
    expect(later.replay).toBe(false);
    expect(later.id).not.toBe(first.id);
    // A empresa B não lê o snapshot da A.
    expect(await repository.get(undefined, { tenantId: SCOPE.tenantId, companyId: 'company-SINTETICO-B' }, first.id)).toBeNull();
    expect(await repository.get(undefined, OWNER, first.id)).toMatchObject({ totalCents: 11334, knownAt: '2026-12-10T15:00:00.000Z' });
  });

  it('mesmo insumo e knownAt com resultado diferente → TAX_CALCULATION_CONFLICT (nunca sobrescreve)', async () => {
    const repository = new InMemoryTaxCalculationRepository();
    await repository.insert(undefined, snapshot());
    const changed = snapshot();
    changed.result.items[0]!.taxes[0]!.amountCents = 11333;
    (changed.result.totals as Record<string, { amountCents: number }>).icms!.amountCents = 11333;
    await expect(repository.insert(undefined, { ...changed, totalCents: 11333 })).rejects.toMatchObject({ code: 'TAX_CALCULATION_CONFLICT' });
  });

  it('total diferente da soma dos itens é recusado', async () => {
    const repository = new InMemoryTaxCalculationRepository();
    await expect(repository.insert(undefined, snapshot({ totalCents: 11335 }))).rejects.toMatchObject({ code: 'TAX_CALCULATION_INVALID' });
    const wrongKind = snapshot();
    (wrongKind.result.totals as Record<string, { amountCents: number }>).icms!.amountCents = 1;
    await expect(repository.insert(undefined, wrongKind)).rejects.toMatchObject({ code: 'TAX_CALCULATION_INVALID' });
    await expect(repository.insert(undefined, snapshot({ rules: [] }))).rejects.toMatchObject({ code: 'TAX_CALCULATION_INVALID' });
  });

  it('FIX-O2: imposto com linhas nos itens e sem total em result.totals é recusado (prova completa)', async () => {
    const repository = new InMemoryTaxCalculationRepository();
    const missing = snapshot();
    missing.result.totals = { productsCents: 66670 };
    await expect(repository.insert(undefined, missing)).rejects.toMatchObject({ code: 'TAX_CALCULATION_INVALID' });
    const withoutAmount = snapshot();
    withoutAmount.result.totals = { icms: { baseCents: 66670 } };
    await expect(repository.insert(undefined, withoutAmount)).rejects.toMatchObject({ code: 'TAX_CALCULATION_INVALID' });
  });

  it('FIX-O2: linha informativa entra no total de conferência e no total do seu imposto (regra única do snapshot)', async () => {
    const repository = new InMemoryTaxCalculationRepository();
    const informative = snapshot({
      rules: [ruleRef, { id: 'cbs-teste', version: 1 }],
      result: {
        items: [{ itemId: 'i1', taxes: [
          { taxKind: 'icms', cst: '00', baseCents: 66670, ratePpm: 170000, amountCents: 11334, ruleId: 'icms-xx', ruleVersion: 1, informative: false, withheld: false },
          { taxKind: 'cbs', cst: '000', baseCents: 66670, ratePpm: 9000, amountCents: 600, ruleId: 'cbs-teste', ruleVersion: 1, informative: true, withheld: false },
        ] }],
        totals: { icms: { baseCents: 66670, amountCents: 11334 }, cbs: { baseCents: 66670, amountCents: 600 } },
      },
      totalCents: 11934,
    });
    await expect(repository.insert(undefined, informative)).resolves.toMatchObject({ replay: false });
  });

  it('o hash do insumo não depende da ordem das chaves', () => {
    expect(taxInputSha256({ a: 1, b: { c: [1, 2], d: 'x' } })).toBe(taxInputSha256({ b: { d: 'x', c: [1, 2] }, a: 1 }));
    expect(taxInputSha256({ a: 1 })).not.toBe(taxInputSha256({ a: 2 }));
  });
});
