import { describe, expect, it } from 'vitest';

import {
  RETENTION_HOLD_REASONS,
  RETENTION_POLICIES,
  RETENTION_POLICY_CLASSES,
  RETENTION_POLICY_VERSION,
  RETENTION_SOURCE_CLASS,
  isRetentionExpired,
  retentionClassOfSource,
  retentionPolicy,
  retentionUntil,
  retentionUntilOf,
} from '../api/src/privacy/retention/retention-policy.js';

/** A v1 da classe 19 (histórico; a vigente é a v2, FIX-GUARDA-19). */
const ORDEM_SERVICO_V1 = RETENTION_POLICIES.find((policy) => policy.policyClass === 'ordem_servico' && policy.version === 1)!;

/*
 * F3-GUARDA: a matriz de guarda por classe documental (docs/security/matriz-de-guarda.md §3, classes 1–9) no TypeScript.
 * Prazos técnicos (PEND-07): todos `aValidar`, com a origem do valor marcada. O espelho SQL e a prova de igualdade
 * estão em f3-guarda-migration.test.ts (texto) e f3-guarda.integration.test.ts (Postgres).
 */
describe('F3-GUARDA: catálogo da matriz (classes 1–9; 19 desde a junção F5 onda 1; 19 v2 e 20 desde a FIX-GUARDA-19)', () => {
  it('as nove classes da F3, a 19 (ordem de serviço, v1 e v2) e a 20 (exportação), na ordem da matriz, todas a validar e com a base legal da classe', () => {
    // FIX-GUARDA-19: a maior versão da matriz (a classe 19 tem a v2); as outras classes seguem na v1.
    expect(RETENTION_POLICY_VERSION).toBe(2);
    expect(RETENTION_POLICIES.map((policy) => [policy.classNumber, policy.policyClass, policy.version])).toEqual([
      [1, 'titulo', 1], [2, 'razao', 1], [3, 'extrato', 1], [4, 'aviso_provedor', 1], [5, 'nota_fiscal', 1], [6, 'contrato', 1], [7, 'cadastro', 1], [8, 'auditoria', 1],
      [9, 'log_tecnico', 1], [19, 'ordem_servico', 1], [19, 'ordem_servico', 2], [20, 'exportacao_relatorio', 1], [21, 'registro_excluido', 1], [22, 'aceite_termos', 1],
    ]);
    expect(RETENTION_POLICY_CLASSES).toEqual([...new Set(RETENTION_POLICIES.map((policy) => policy.policyClass))]);
    for (const policy of RETENTION_POLICIES) {
      expect(policy.version, policy.policyClass).toBeLessThanOrEqual(RETENTION_POLICY_VERSION);
      expect(policy.aValidar, policy.policyClass).toBe(true);
      expect(policy.legalBasis.length, policy.policyClass).toBeGreaterThan(20);
      // O CHECK de privacy_retention_records.legal_basis aceita até 300.
      expect(policy.legalBasis.length, policy.policyClass).toBeLessThanOrEqual(300);
      expect(Object.isFrozen(policy), policy.policyClass).toBe(true);
    }
    expect(Object.isFrozen(RETENTION_POLICIES)).toBe(true);
  });

  it('valores da matriz: mínimo legal onde diz "a validar", 180 dias técnico no aviso, 6 meses no log, vínculo no cadastro e na auditoria', () => {
    const table = Object.fromEntries(RETENTION_POLICIES.map((policy) => [policy.version === 1 ? policy.policyClass : `${policy.policyClass} v${policy.version}`,
      [policy.rule, policy.amount, policy.followsLinked, policy.extendedHold, policy.afterPeriod, policy.valueOrigin]]));
    expect(table).toEqual({
      titulo: ['fim_do_ano', 5, false, true, 'anonimizar', 'minimo_legal'],
      razao: ['fim_do_ano', 5, true, true, 'nao_apagar', 'minimo_legal'],
      extrato: ['fim_do_ano', 5, true, true, 'eliminar_arquivo', 'minimo_legal'],
      aviso_provedor: ['dias', 180, false, false, 'eliminar_corpo', 'proposta_tecnica'],
      nota_fiscal: ['fim_do_ano', 5, false, true, 'a_definir', 'minimo_legal'],
      contrato: ['fim_do_ano', 5, false, true, 'anonimizar', 'minimo_legal'],
      cadastro: ['maior_ligado', null, true, true, 'anonimizar', 'vinculo'],
      auditoria: ['maior_ligado', null, true, true, 'nao_apagar', 'vinculo'],
      log_tecnico: ['meses', 6, false, false, 'eliminar', 'minimo_legal'],
      // Junção F5 onda 1 (PEND-85): prazo a validar com contador e advogado — a v1 não vence (histórico).
      ordem_servico: ['indeterminado', null, false, true, 'a_definir', 'proposta_tecnica'],
      // FIX-GUARDA-19: a v2 (5 anos) e a classe 20 (7 dias).
      'ordem_servico v2': ['meses', 60, false, true, 'eliminar_arquivo', 'proposta_tecnica'],
      exportacao_relatorio: ['dias', 7, false, false, 'eliminar_arquivo', 'proposta_tecnica'],
      registro_excluido: ['dias', 90, false, true, 'eliminar', 'proposta_tecnica'],
      aceite_termos: ['fim_do_ano', 5, false, false, 'eliminar', 'proposta_tecnica'],
    });
    expect(retentionPolicy('titulo').legalBasis).toMatch(/CTN arts\. 173, 174 e 195/u);
    expect(retentionPolicy('aviso_provedor').legalBasis).toMatch(/proposta técnica, a validar/u);
    expect(retentionPolicy('log_tecnico').legalBasis).toMatch(/Marco Civil/u);
  });

  it('cada fonte de registro de guarda tem a sua classe (título, extrato, contrato)', () => {
    expect(RETENTION_SOURCE_CLASS).toEqual({
      sales_document: 'titulo', receivable: 'titulo', sales_contract: 'contrato', fin_document: 'titulo',
      fin_bank_transaction: 'extrato', fin_pix_mandate: 'contrato', fin_dda_boleto: 'titulo',
    });
    expect(retentionClassOfSource('fin_bank_transaction')).toBe('extrato');
    expect(() => retentionClassOfSource('outra' as never)).toThrow('PRIVACY_RETENTION_CLASS_UNKNOWN');
    expect(RETENTION_HOLD_REASONS).toEqual(['titulo_aberto', 'cobranca_viva', 'parcelamento_aberto', 'pagamento_sem_titulo', 'contrato_vivo', 'processo']);
  });
});

describe('F3-GUARDA: prazo por classe', () => {
  it('título com a última baixa em 2020 → 31/12/2025; bordas 31/12 × 01/01', () => {
    expect(retentionUntil('titulo', { factDate: '2020-06-15' }).until).toBe('2025-12-31');
    expect(retentionUntil('titulo', { factDate: '2020-12-31' }).until).toBe('2025-12-31');
    expect(retentionUntil('titulo', { factDate: '2021-01-01' }).until).toBe('2026-12-31');
    // ISO completo: vale o dia (AAAA-MM-DD do começo).
    expect(retentionUntil('titulo', { factDate: '2024-02-29T23:00:00.000Z' }).until).toBe('2029-12-31');
  });

  it('título em aberto (ou com cobrança, parcelamento, pagamento sem título ou processo) não expira', () => {
    for (const hold of ['titulo_aberto', 'cobranca_viva', 'parcelamento_aberto', 'pagamento_sem_titulo', 'processo'] as const) {
      const decision = retentionUntil('titulo', { factDate: '2015-01-10', holds: [hold] });
      expect(decision, hold).toMatchObject({ until: null, held: true, holds: [hold] });
      expect(isRetentionExpired(decision, '2099-01-01'), hold).toBe(false);
    }
    expect(isRetentionExpired(retentionUntil('titulo', { factDate: '2015-01-10' }), '2021-01-01')).toBe(true);
    expect(isRetentionExpired(retentionUntil('titulo', { factDate: '2015-01-10' }), '2020-12-31')).toBe(false);
  });

  it('extrato conciliado segue o título (o maior); título ligado em guarda estendida trava o extrato', () => {
    expect(retentionUntil('extrato', { factDate: '2020-03-02' }).until).toBe('2025-12-31');
    expect(retentionUntil('extrato', { factDate: '2020-03-02', linkedUntil: ['2027-12-31'] }).until).toBe('2027-12-31');
    // Ligado mais curto não encurta.
    expect(retentionUntil('extrato', { factDate: '2020-03-02', linkedUntil: ['2024-12-31'] }).until).toBe('2025-12-31');
    expect(retentionUntil('extrato', { factDate: '2020-03-02', linkedUntil: ['2027-12-31', null] })).toMatchObject({ until: null, held: true });
    // O razão também segue o título ligado.
    expect(retentionUntil('razao', { factDate: '2021-05-05', linkedUntil: ['2030-12-31'] }).until).toBe('2030-12-31');
  });

  it('aviso do provedor: 180 dias corridos; log técnico: 6 meses (mês curto prende no último dia); a trava não muda essas classes', () => {
    expect(retentionUntil('aviso_provedor', { factDate: '2026-01-01' }).until).toBe('2026-06-30');
    expect(retentionUntil('aviso_provedor', { factDate: '2024-09-01' }).until).toBe('2025-02-28');
    expect(retentionUntil('aviso_provedor', { factDate: '2026-01-01', holds: ['processo'] })).toMatchObject({ until: '2026-06-30', held: false, holds: [] });
    expect(retentionUntil('log_tecnico', { factDate: '2026-08-31' }).until).toBe('2027-02-28');
    expect(retentionUntil('log_tecnico', { factDate: '2027-08-31' }).until).toBe('2028-02-29');
  });

  it('contrato e nota fiscal: 31/12 do 5º ano; cadastro e auditoria: o maior prazo ligado (sem ligado: não vence — F3-FIX9 item 13)', () => {
    expect(retentionUntil('contrato', { factDate: '2026-11-30' }).until).toBe('2031-12-31');
    expect(retentionUntil('nota_fiscal', { factDate: '2027-01-01' }).until).toBe('2032-12-31');
    expect(retentionUntil('cadastro', { factDate: '2026-12-10', linkedUntil: ['2030-12-31', '2032-12-31'] }).until).toBe('2032-12-31');
    expect(retentionUntil('cadastro', { factDate: '2026-12-10' }).until).toBeNull();
    expect(retentionUntil('auditoria', { factDate: '2026-12-10', linkedUntil: [null] })).toMatchObject({ until: null, held: true });
  });

  it('junção F5 onda 1: ordem de serviço (classe 19) v1, a validar, não vence — sem ligado, com ligado e com trava (PEND-85)', () => {
    for (const input of [
      { factDate: '2015-01-10' },
      { factDate: '2015-01-10', linkedUntil: ['2016-12-31'] },
      { factDate: '2015-01-10', holds: ['processo' as const] },
    ]) {
      const decision = retentionUntilOf(ORDEM_SERVICO_V1, input);
      expect(decision, JSON.stringify(input)).toMatchObject({ policyClass: 'ordem_servico', policyVersion: 1, until: null, held: true });
      expect(isRetentionExpired(decision, '2099-12-31'), JSON.stringify(input)).toBe(false);
    }
    expect(ORDEM_SERVICO_V1.legalBasis).toMatch(/a validar com contador e advogado \(PEND-85\); enquanto a validar, não expira/u);
  });

  it('FIX-F5-O1: a regra indeterminado (v1 da OS) decide ANTES da data do fato; as regras com prazo — a v2 da OS também — exigem a data', () => {
    for (const factDate of ['', '1800-01-01', 'sem-data']) {
      expect(retentionUntilOf(ORDEM_SERVICO_V1, { factDate }), factDate).toMatchObject({ policyClass: 'ordem_servico', until: null, held: true });
      // FIX-GUARDA-19: com prazo, só se pergunta de OS fechada (a rotina só olha as que têm fechamento registrado).
      expect(() => retentionUntil('ordem_servico', { factDate }), factDate).toThrow('PRIVACY_RETENTION_DATE_INVALID');
      expect(() => retentionUntil('titulo', { factDate }), factDate).toThrow('PRIVACY_RETENTION_DATE_INVALID');
    }
  });

  it('a decisão leva a classe, a versão e a base legal da classe (é o que vai para o registro de guarda)', () => {
    expect(retentionUntil('extrato', { factDate: '2026-01-05' })).toEqual({
      policyClass: 'extrato', policyVersion: 1, legalBasis: retentionPolicy('extrato').legalBasis, until: '2031-12-31', held: false, holds: [],
    });
  });

  it('data inválida ou classe desconhecida: erro com código (falha fechada)', () => {
    for (const bad of ['', '2026-02-30', '26-01-01', '1899-12-31', 'abc']) {
      expect(() => retentionUntil('titulo', { factDate: bad }), bad).toThrow('PRIVACY_RETENTION_DATE_INVALID');
    }
    expect(() => retentionUntil('inexistente' as never, { factDate: '2026-01-01' })).toThrow('PRIVACY_RETENTION_CLASS_UNKNOWN');
    expect(() => retentionUntil('extrato', { factDate: '2026-01-01', linkedUntil: ['2026-13-01'] })).toThrow('PRIVACY_RETENTION_DATE_INVALID');
  });
});
