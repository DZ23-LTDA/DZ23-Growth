import { describe, expect, it } from 'vitest';

import { ANONYMIZATION_ERASED_ITEMS as SHARED_ERASED_ITEMS, CRM_LOST_REASON_REMOVED, CRM_STANDARD_LOST_REASONS } from '../shared/src/privacy-anonymization.js';
import {
  ANONYMIZATION_ERASED_ITEMS,
  ANONYMIZATION_LEGAL_BASIS,
  anonymizedLostReason,
  anonymizedSalesDocumentText,
  erasedContractTerms,
  redactPartyTraces,
  PrivacySubjectError,
  anonymizedPartyName,
  buildPartyPersonalDataExport,
  formatSubjectProtocol,
  isOpenReceivableStatus,
  planPartyAnonymization,
  subjectRequestDueAt,
} from '../api/src/privacy/subject-requests/index.js';
import { retentionUntil } from '../api/src/privacy/retention/retention-policy.js';

import type { AnonymizationInput, PartyPersonalDataSource, RetentionPlanItem } from '../api/src/privacy/subject-requests/index.js';

/*
 * F2-H3: regras puras da LGPD do titular — protocolo e prazo, plano de anonimização (o que apaga, o
 * que a lei manda guardar e até quando) e montagem da exportação. O banco real fica em
 * privacy-subjects.integration.test.ts; a API em privacy-subjects-endpoint.test.ts.
 */
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DOC = { kind: 'cpf' as const, value: '52998224725' };

/**
 * F3-GUARDA: o item de guarda ganhou a classe, a versão e a base legal da classe (conferidas à parte, em
 * f3-guarda-anonymizer.test.ts); aqui fica o que este teste já conferia.
 */
const withoutPolicy = (item: RetentionPlanItem) => ({
  source: item.source, sourceId: item.sourceId, retainedName: item.retainedName, retainedDocument: item.retainedDocument, retentionUntil: item.retentionUntil,
});

function input(overrides: Partial<AnonymizationInput> = {}): AnonymizationInput {
  return {
    party: { id: 'p-1', name: 'Maria da Silva', document: DOC, anonymizedAt: null },
    protocol: 'LGPD-2026-000123',
    sales: [],
    receivables: [],
    contracts: [],
    now: NOW,
    ...overrides,
  };
}

describe('protocolo e prazo do pedido', () => {
  it('protocolo LGPD-AAAA-000123 com 6 dígitos', () => {
    expect(formatSubjectProtocol(2026, 123)).toBe('LGPD-2026-000123');
    expect(formatSubjectProtocol(2027, 1)).toBe('LGPD-2027-000001');
    expect(() => formatSubjectProtocol(2026, 0)).toThrow();
    expect(() => formatSubjectProtocol(2026, 1_000_000)).toThrow();
  });

  it('prazo = abertura + 15 dias corridos (LGPD art. 19, II)', () => {
    expect(subjectRequestDueAt(new Date('2026-12-01T10:00:00.000Z')).toISOString()).toBe('2026-12-16T10:00:00.000Z');
  });
});

describe('guarda fiscal e contábil', () => {
  // F3-GUARDA (Plano §18.8): o "5 anos para tudo" (fiscalRetentionUntil) saiu; o título (classe 1 da matriz) mantém
  // 31/12 do 5º ano como mínimo legal. As outras classes estão em f3-guarda-retention-policy.test.ts.
  it('título (classe 1): 5 anos contados do primeiro dia do exercício seguinte, até 31/12 do 5º ano', () => {
    expect(retentionUntil('titulo', { factDate: '2026-03-10' }).until).toBe('2031-12-31');
    expect(retentionUntil('titulo', { factDate: '2026-12-31' }).until).toBe('2031-12-31');
    expect(retentionUntil('titulo', { factDate: '2027-01-01' }).until).toBe('2032-12-31');
  });

  it('título em aberto: tudo que não é pago nem cancelado (situação vazia ou desconhecida conta como aberto — falha fechada)', () => {
    expect(isOpenReceivableStatus('aberta')).toBe(true);
    expect(isOpenReceivableStatus('vencida')).toBe(true);
    expect(isOpenReceivableStatus('')).toBe(true);
    expect(isOpenReceivableStatus('parcial')).toBe(true);
    expect(isOpenReceivableStatus(' Paga ')).toBe(false);
    expect(isOpenReceivableStatus('cancelada')).toBe(false);
  });
});

describe('planPartyAnonymization', () => {
  it('troca o nome por "Titular anonimizado <protocolo>" e lista o que apaga', () => {
    const plan = planPartyAnonymization(input());
    expect(anonymizedPartyName('LGPD-2026-000123')).toBe('Titular anonimizado LGPD-2026-000123');
    expect(plan.anonymizedName).toBe('Titular anonimizado LGPD-2026-000123');
    for (const item of ['endereços', 'contatos', 'e-mail', 'telefones', 'data de nascimento', 'observações', 'tags', 'documento no cadastro', 'consultas de crédito', 'linhas brutas de planilha importada']) {
      expect(plan.erased).toContain(item);
    }
    // F2-FIX11: a lista é a mesma do front (backend/shared) e cobre funil, contratos e a cópia antiga.
    expect(plan.erased).toEqual([...SHARED_ERASED_ITEMS]);
    expect(ANONYMIZATION_ERASED_ITEMS).toBe(SHARED_ERASED_ITEMS);
    expect(plan.erased.join(' | ')).toMatch(/motivo de perda/u);
    expect(plan.erased.join(' | ')).toMatch(/contratos sem cobrança/u);
    expect(plan.erased.join(' | ')).toMatch(/contratos com cobrança/u);
    expect(plan.erased.join(' | ')).toMatch(/cópia antiga/u);
    expect(plan.legalBasis).toBe(ANONYMIZATION_LEGAL_BASIS);
    expect(plan.legalBasis).toMatch(/art\. 16, I/u);
  });

  it('sem venda nem título: nada guardado e sem data de retenção', () => {
    const plan = planPartyAnonymization(input({ sales: [{ id: 'o-1', kind: 'orcamento', status: 'rascunho', issueDate: '2026-01-05' }] }));
    expect(plan.retention).toEqual([]);
    expect(plan.partyRetentionUntil).toBeNull();
    expect(plan.retained).toEqual([]);
  });

  it('guarda nome e documento por venda/pedido e por título (não por orçamento), com retenção de cada um; a pessoa fica com a maior', () => {
    const plan = planPartyAnonymization(input({
      sales: [
        { id: 'v-1', kind: 'venda', status: 'confirmada', issueDate: '2025-06-01' },
        { id: 'v-2', kind: 'venda', status: 'cancelada', issueDate: '2026-02-01' },
        { id: 'pd-1', kind: 'pedido', status: 'faturado', issueDate: '2024-11-30' },
        { id: 'o-1', kind: 'orcamento', status: 'convertido', issueDate: '2024-01-01' },
      ],
      receivables: [
        { id: 't-1', status: 'paga', dueDate: '2027-01-15', createdAt: '2026-02-01T10:00:00.000Z' },
        { id: 't-2', status: 'cancelada', dueDate: null, createdAt: '2026-02-01T10:00:00.000Z' },
        { id: 't-3', status: 'paga', dueDate: null, createdAt: null },
      ],
    }));
    expect(plan.retention.map(withoutPolicy)).toEqual([
      { source: 'sales_document', sourceId: 'v-1', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2030-12-31' },
      { source: 'sales_document', sourceId: 'v-2', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
      { source: 'sales_document', sourceId: 'pd-1', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2029-12-31' },
      { source: 'receivable', sourceId: 't-1', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2032-12-31' },
      { source: 'receivable', sourceId: 't-2', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
      // Sem data no título: conta do dia de negócio da anonimização (falha para o lado de guardar mais).
      { source: 'receivable', sourceId: 't-3', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
    ]);
    expect(plan.partyRetentionUntil).toBe('2032-12-31');
    expect(plan.retained.join(' ')).toMatch(/nome e documento/u);
    // F3-GUARDA: venda/pedido e título antigo são da classe 1 (título).
    expect(new Set(plan.retention.map((item) => item.policyClass))).toEqual(new Set(['titulo']));
  });

  it('pessoa sem documento: guarda só o nome', () => {
    const plan = planPartyAnonymization(input({ party: { id: 'p-1', name: 'Sem Doc', document: null, anonymizedAt: null }, sales: [{ id: 'v-1', kind: 'venda', status: 'confirmada', issueDate: '2026-01-01' }] }));
    expect(plan.retention[0]).toMatchObject({ retainedName: 'Sem Doc', retainedDocument: null });
  });

  it('com título em aberto: 409 PARTY_HAS_OPEN_RECEIVABLES (nada é planejado)', () => {
    const attempt = () => planPartyAnonymization(input({ receivables: [
      { id: 't-1', status: 'paga', dueDate: '2026-01-01', createdAt: null },
      { id: 't-2', status: 'vencida', dueDate: '2026-01-01', createdAt: null },
    ] }));
    expect(attempt).toThrow(PrivacySubjectError);
    try {
      attempt();
    } catch (error) {
      expect(error).toMatchObject({ statusCode: 409, code: 'PARTY_HAS_OPEN_RECEIVABLES', details: { openReceivables: 1 } });
      expect((error as Error).message).toMatch(/Há valores em aberto/u);
    }
  });

  it('pessoa já anonimizada: 409 PARTY_ALREADY_ANONYMIZED', () => {
    expect(() => planPartyAnonymization(input({ party: { id: 'p-1', name: 'Titular anonimizado LGPD-2026-000001', document: null, anonymizedAt: '2026-12-01T00:00:00.000Z' } })))
      .toThrow(expect.objectContaining({ statusCode: 409, code: 'PARTY_ALREADY_ANONYMIZED' }));
  });
});

describe('F2-FIX12: contrato recorrente ativo ou suspenso bloqueia a anonimização', () => {
  it('ativo ou suspenso (não removido): 409 PARTY_HAS_ACTIVE_CONTRACTS com os números, em português; nada é planejado', () => {
    const attempt = () => planPartyAnonymization(input({ contracts: [
      { id: 'c-1', number: 12, status: 'ativo', deleted: false, billings: 2, lastBillingDate: '2026-11-05' },
      { id: 'c-2', number: 15, status: 'suspenso', deleted: false, billings: 0, lastBillingDate: null },
      { id: 'c-3', number: 16, status: 'encerrado', deleted: false, billings: 4, lastBillingDate: '2026-01-05' },
      { id: 'c-4', number: 17, status: 'ativo', deleted: true, billings: 1, lastBillingDate: '2026-02-05' },
      { id: 'c-5', number: 18, status: 'rascunho', deleted: false, billings: 0, lastBillingDate: null },
    ] }));
    expect(attempt).toThrow(PrivacySubjectError);
    try {
      attempt();
    } catch (error) {
      expect(error).toMatchObject({ statusCode: 409, code: 'PARTY_HAS_ACTIVE_CONTRACTS', details: { contracts: [12, 15] } });
      expect((error as Error).message).toBe('Há contratos recorrentes ativos deste cliente. Encerre os contratos antes de anonimizar.');
    }
  });

  it('encerrado, rascunho e removido não bloqueiam', () => {
    expect(() => planPartyAnonymization(input({ contracts: [
      { id: 'c-3', number: 16, status: 'encerrado', deleted: false, billings: 4, lastBillingDate: '2026-01-05' },
      { id: 'c-4', number: 17, status: 'suspenso', deleted: true, billings: 1, lastBillingDate: '2026-02-05' },
      { id: 'c-5', number: 18, status: 'rascunho', deleted: false, billings: 0, lastBillingDate: null },
    ] }))).not.toThrow();
  });

  it('título em aberto continua sendo conferido primeiro (mesma resposta de antes)', () => {
    expect(() => planPartyAnonymization(input({
      receivables: [{ id: 't-1', status: 'aberta', dueDate: '2026-01-01', createdAt: null }],
      contracts: [{ id: 'c-1', number: 12, status: 'ativo', deleted: false, billings: 0, lastBillingDate: null }],
    }))).toThrow(expect.objectContaining({ code: 'PARTY_HAS_OPEN_RECEIVABLES' }));
  });
});

describe('F2-FIX11: contratos recorrentes na anonimização', () => {
  it('contrato com cobrança gerada entra na guarda (nome e documento) até 31/12 do 5º ano da última cobrança; sem cobrança não guarda e é limpo', () => {
    const plan = planPartyAnonymization(input({
      contracts: [
        // F2-FIX12: ativo/suspenso bloqueia — aqui só os que não bloqueiam (encerrado, rascunho e removidos).
        { id: 'c-ativo', number: 1, status: 'ativo', deleted: true, billings: 3, lastBillingDate: '2026-11-05' },
        { id: 'c-encerrado', number: 2, status: 'encerrado', deleted: false, billings: 12, lastBillingDate: '2024-03-05' },
        { id: 'c-rascunho', number: 3, status: 'rascunho', deleted: false, billings: 0, lastBillingDate: null },
        { id: 'c-removido', number: 4, status: 'rascunho', deleted: true, billings: 0, lastBillingDate: null },
        // Contador marca cobrança mas a lista não tem data: guarda contando do dia (a mais, nunca a menos).
        { id: 'c-sem-data', number: 5, status: 'encerrado', deleted: false, billings: 1, lastBillingDate: null },
      ],
    }));
    expect(plan.retention.map(withoutPolicy)).toEqual([
      { source: 'sales_contract', sourceId: 'c-ativo', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
      { source: 'sales_contract', sourceId: 'c-encerrado', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2029-12-31' },
      { source: 'sales_contract', sourceId: 'c-sem-data', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
    ]);
    expect(plan.contracts).toEqual({ retainedIds: ['c-ativo', 'c-encerrado', 'c-sem-data'], erasedIds: ['c-rascunho', 'c-removido'] });
    // F3-GUARDA: contrato com cobrança é da classe 6 (contrato).
    expect(new Set(plan.retention.map((item) => item.policyClass))).toEqual(new Set(['contrato']));
    expect(plan.partyRetentionUntil).toBe('2031-12-31');
    expect(plan.retained.join(' ')).toMatch(/3 contrato\(s\) com cobrança/u);
  });

  it('sem contrato: nada muda no plano', () => {
    expect(planPartyAnonymization(input()).contracts).toEqual({ retainedIds: [], erasedIds: [] });
  });

  it('termos do contrato SEM guarda: fica só o que não identifica a pessoa (sem nome, seções, versões, eventos nem envelope); título vira genérico', () => {
    const terms = {
      origem: 'workspace:contracts', titulo: 'Contrato Joaquim', valor: 500, statusAntigo: 'ativo', assinadoEm: '2026-01-02',
      clienteNome: 'Joaquim da Silva', dealId: 'd-1', invoiceId: 'i-1', envelopeId: 'env-9',
      secoes: [{ title: 'Partes', content: 'Joaquim da Silva, CPF 529.982.247-25' }], versoes: [{ v: 1 }], eventos: [{ message: 'Joaquim assinou' }],
    };
    expect(erasedContractTerms(terms)).toEqual({
      origem: 'workspace:contracts', titulo: 'Contrato de titular anonimizado', valor: 500, statusAntigo: 'ativo', assinadoEm: '2026-01-02', dealId: 'd-1', invoiceId: 'i-1',
    });
    expect(erasedContractTerms(null)).toBeNull();
    expect(erasedContractTerms({ clausulas: 'Joaquim paga todo dia 5' })).toBeNull();
    expect(erasedContractTerms(['Joaquim'])).toBeNull();
  });

  it('texto do contrato COM guarda: nome (inteiro e partes) e documento (com e sem máscara) trocados, em qualquer profundidade; o resto fica', () => {
    const traces = { name: 'Joaquim da Silva', document: { kind: 'cpf' as const, value: '52998224725' } };
    const replacement = 'Titular anonimizado LGPD-2026-000123';
    const terms = {
      clienteNome: 'Joaquim da Silva', titulo: 'Contrato JOAQUIM', valor: 500,
      secoes: [{ title: 'Partes', content: 'Joaquim da Silva, CPF 529.982.247-25, e a Empresa' }, { content: 'O Sr. Silva paga 52998224725 todo dia 5.' }],
    };
    const redacted = redactPartyTraces(terms, traces, replacement) as typeof terms;
    expect(JSON.stringify(redacted)).not.toMatch(/joaquim|silva|52998224725|529\.982\.247-25/iu);
    expect(redacted.clienteNome).toBe(replacement);
    expect(redacted.valor).toBe(500);
    expect(redacted.secoes[0]!.content).toBe(`${replacement}, CPF documento guardado no registro de guarda, e a Empresa`);
    // "da" (conector) e palavras que só contêm a parte do nome não são trocadas.
    expect(redactPartyTraces('Silvana da Costa', traces, replacement)).toBe('Silvana da Costa');
    // Uma passada só: parte do nome igual a uma palavra do genérico ("Titular") não troca o genérico de novo.
    const titular = { name: 'Maria Titular Souza', document: null };
    expect(redactPartyTraces({ clienteNome: 'Maria Titular Souza', nota: 'Titular Souza ligou' }, titular, replacement))
      .toEqual({ clienteNome: replacement, nota: `${replacement} ${replacement} ligou` });
    expect(redactPartyTraces(null, traces, replacement)).toBeNull();
    expect(redactPartyTraces(7, traces, replacement)).toBe(7);
  });
});

describe('F2-FIX11: motivo de perda da oportunidade', () => {
  it('motivo padrão da tela (LoseDialog) fica; texto livre vira "Motivo removido (LGPD)"; vazio fica vazio', () => {
    expect(CRM_STANDARD_LOST_REASONS).toEqual(['Preço', 'Prazo de entrega', 'Escolheu o concorrente', 'Sem resposta do cliente', 'Desistiu da compra']);
    expect(CRM_LOST_REASON_REMOVED).toBe('Motivo removido (LGPD)');
    for (const reason of CRM_STANDARD_LOST_REASONS) expect(anonymizedLostReason(reason)).toBe(reason);
    expect(anonymizedLostReason('  preço ')).toBe('  preço ');
    expect(anonymizedLostReason('Motivo não informado no funil antigo')).toBe('Motivo não informado no funil antigo');
    expect(anonymizedLostReason('Preço — a Maria achou caro')).toBe('Motivo removido (LGPD)');
    expect(anonymizedLostReason('Joaquim desistiu')).toBe('Motivo removido (LGPD)');
    expect(anonymizedLostReason('Motivo removido (LGPD)')).toBe('Motivo removido (LGPD)');
    expect(anonymizedLostReason(null)).toBeNull();
  });
});

describe('buildPartyPersonalDataExport', () => {
  const source: PartyPersonalDataSource = {
    party: {
      id: 'p-1', kind: 'pf', roles: ['customer'], name: 'Maria da Silva', tradeName: null, document: DOC,
      stateRegistration: null, stateRegistrationUf: null, municipalRegistration: null, email: 'maria@exemplo.test',
      phone: '1133334444', mobile: null, birthDate: '1990-05-01', notes: 'cliente desde 2020', tags: ['vip'],
      active: true, deleted: false, anonymizedAt: null, retentionUntil: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    },
    addresses: [{ kind: 'principal', postalCode: '01001000', street: 'Praça da Sé', number: '1', complement: null, district: 'Sé', city: 'São Paulo', cityIbge: '3550308', state: 'SP', country: 'BR' }],
    contacts: [{ name: 'João (filho)', role: 'contato', email: null, phone: '11999990000', isBilling: false }],
    sales: [{ id: 'v-1', kind: 'venda', number: 7, status: 'confirmada', issueDate: '2026-02-01', totalCents: 12_345 }],
    receivables: [{ id: 't-1', description: 'Venda nº 7 · parcela 1/1', amountCents: 12_345, dueDate: '2026-03-01', status: 'paga' }],
    contracts: [{ id: 'c-1', number: 3, status: 'ativo', startDate: '2026-01-01' }],
    opportunities: [{ id: 'op-1', title: 'Renovação', status: 'aberta', contactName: 'João', createdAt: '2026-01-05T00:00:00.000Z' }],
    creditChecks: [{ checkedAt: '2026-01-10T00:00:00.000Z', provider: 'simulador', riskBand: 'baixo', score: 830, recommendation: 'aprovar', legalBasis: 'protecao_credito_lgpd_art7_x' }],
    importRows: 2,
    privacyRequests: [{ protocol: 'LGPD-2026-000001', type: 'acesso', status: 'aberto', openedAt: '2026-12-01T00:00:00.000Z' }],
    auditEvents: 5,
  };

  it('traz cadastro, endereços, contatos, resumo de vendas e títulos, consultas (resumo) e a contagem da trilha', () => {
    const exported = buildPartyPersonalDataExport(source, NOW);
    expect(exported.format).toBe('dz23.lgpd.titular.v1');
    expect(exported.exportedAt).toBe(NOW.toISOString());
    expect(exported.subject).toMatchObject({ name: 'Maria da Silva', document: DOC, email: 'maria@exemplo.test', birthDate: '1990-05-01' });
    expect(exported.addresses).toHaveLength(1);
    expect(exported.addresses[0]).toMatchObject({ street: 'Praça da Sé', city: 'São Paulo' });
    expect(exported.contacts[0]).toMatchObject({ name: 'João (filho)' });
    expect(exported.sales).toEqual({ count: 1, totalCents: 12_345, documents: source.sales });
    expect(exported.receivables).toEqual({ count: 1, openCount: 0, items: source.receivables });
    expect(exported.creditChecks).toEqual({ count: 1, items: source.creditChecks });
    expect(exported.auditEvents).toEqual({ count: 5 });
    expect(exported.importRows).toEqual({ count: 2 });
    // Resumo de crédito: só o resumo (nada de protocolo do provedor nem relatório bruto).
    expect(JSON.stringify(exported.creditChecks)).not.toMatch(/protocol|raw/u);
    expect(exported.legalNotice).toMatch(/LGPD/u);
  });

  it('venda cancelada não soma no total; título em aberto conta', () => {
    const exported = buildPartyPersonalDataExport({
      ...source,
      sales: [...source.sales, { id: 'v-2', kind: 'venda', number: 8, status: 'cancelada', issueDate: '2026-02-02', totalCents: 1_000 }],
      receivables: [...source.receivables, { id: 't-2', description: 'Venda nº 8', amountCents: 1_000, dueDate: '2026-04-01', status: 'aberta' }],
    }, NOW);
    expect(exported.sales.totalCents).toBe(12_345);
    expect(exported.sales.count).toBe(2);
    expect(exported.receivables.openCount).toBe(1);
  });
});

describe('F2-FIX13: e-mail, telefone e endereço também saem do texto guardado; observações das vendas', () => {
  const replacement = 'Titular anonimizado LGPD-2026-000123';
  const traces = {
    name: 'Maria Titular Souza',
    document: { kind: 'cpf' as const, value: '52998224725' },
    emails: ['titular@exemplo.test', 'Financeiro@Maria.test'],
    phones: ['1133334444', '11999990000'],
    addresses: [{ street: 'Rua das Flores', number: '10', postalCode: '13010-000' }],
  };

  it('redactPartyTraces troca e-mail (o da pessoa e qualquer outro), telefone (com e sem máscara, com e sem DDD) e endereço (rua com número e CEP)', () => {
    const text = 'Maria (titular@exemplo.test, FINANCEIRO@maria.test, outro@empresa.test) liga no (11) 3333-4444, 3333-4444 ou +55 11 99999-0000; '
      + 'entrega na Rua das Flores, 10 — CEP 13010-000 (13010000). Pedido 1234567890 fica.';
    const redacted = redactPartyTraces(text, traces, replacement) as string;
    expect(redacted).not.toMatch(/maria|souza|@|3333|4444|99999|flores|13010/iu);
    expect(redacted).toContain('e-mail removido');
    expect(redacted).toContain('telefone removido');
    expect(redacted).toContain('endereço removido');
    // Número que não é dado da pessoa fica.
    expect(redacted).toContain('Pedido 1234567890 fica.');
    expect(redactPartyTraces({ secoes: [{ content: 'Contato: titular@exemplo.test' }] }, traces, replacement))
      .toEqual({ secoes: [{ content: 'Contato: e-mail removido' }] });
    // Sem os campos novos, continua como antes (nome e documento).
    expect(redactPartyTraces('Maria ligou', { name: 'Maria Titular Souza', document: null }, replacement)).toBe(`${replacement} ligou`);
  });

  it('F2-FIX17: endereço completo — complemento, bairro, cidade (com a UF junto) e código IBGE também saem', () => {
    const full = {
      ...traces,
      addresses: [{
        street: 'Rua das Flores', number: '10', postalCode: '13010-000',
        complement: 'Apto 42 Bloco B', district: 'Jardim Botânico', city: 'Campinas', state: 'SP', cityIbge: '3509502',
      }],
    };
    const text = 'Entregar no Apto 42 Bloco B, Jardim Botânico, Campinas/SP (IBGE 3509502). Ou em Campinas - SP, '
      + 'jardim botânico. São Paulo fica; SP solto fica; bloco C fica.';
    const redacted = redactPartyTraces(text, full, replacement) as string;
    expect(redacted).not.toMatch(/apto 42|bloco b|jardim|bot[âa]nico|campinas|3509502/iu);
    expect(redacted).toContain('endereço removido');
    // O que não é do endereço da pessoa fica (outra cidade, UF sozinha, outro bloco).
    expect(redacted).toContain('São Paulo fica; SP solto fica; bloco C fica.');
    // Campo curto demais (1 caractere) não vira padrão (não apaga toda letra "A" do texto).
    expect(redactPartyTraces('Casa A da esquina', { ...traces, addresses: [{ complement: 'A' }] }, replacement)).toBe('Casa A da esquina');
  });

  it('orçamento (não fiscal, sem guarda): observações, internas e fiscais zeradas; a marca do PDV fica só com vendedor e venda, o nome digitado vira o genérico', () => {
    const marker = JSON.stringify({ pdvQuote: { vendor: 'Carla', clientName: 'Maria Souza', convertedSaleId: 'venda-1', note: 'Maria pediu desconto' } });
    expect(anonymizedSalesDocumentText({ kind: 'orcamento', notes: 'Maria volta sexta', internalNotes: marker, fiscalNotes: 'CPF 529.982.247-25' }, traces, replacement))
      .toEqual({ notes: null, internalNotes: JSON.stringify({ pdvQuote: { vendor: 'Carla', clientName: replacement, convertedSaleId: 'venda-1' } }), fiscalNotes: null });
    expect(anonymizedSalesDocumentText({ kind: 'orcamento', notes: null, internalNotes: 'Orçamento da Maria (texto livre)', fiscalNotes: null }, traces, replacement))
      .toEqual({ notes: null, internalNotes: null, fiscalNotes: null });
  });

  it('venda e pedido (guardados): o texto fica, com nome, documento, e-mail, telefone e endereço trocados', () => {
    for (const kind of ['venda', 'pedido'] as const) {
      const result = anonymizedSalesDocumentText({
        kind, notes: 'Entregar para Maria na Rua das Flores, 10', internalNotes: JSON.stringify({ pdvSaleId: 'abc' }), fiscalNotes: 'CPF 529.982.247-25 — titular@exemplo.test',
      }, traces, replacement);
      expect(JSON.stringify(result)).not.toMatch(/maria|flores|52998224725|529\.982|titular@/iu);
      expect(result.notes).toBe(`Entregar para ${replacement} na endereço removido`);
      expect(result.internalNotes).toBe(JSON.stringify({ pdvSaleId: 'abc' }));
      expect(result.fiscalNotes).toBe('CPF documento guardado no registro de guarda — e-mail removido');
    }
  });

  it('motivo de perda em branco fica como está (não vira "Motivo removido")', () => {
    expect(anonymizedLostReason('')).toBe('');
    expect(anonymizedLostReason('   ')).toBe('   ');
  });
});
