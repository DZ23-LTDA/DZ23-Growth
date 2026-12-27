import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* F7-FILA-EXTERNA (estático): 20270101001870_f7_reconsulta_por_pagamento.sql e a volta. O comportamento no banco: f7-fila-cobranca.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const NAME = '20270101001870_f7_reconsulta_por_pagamento.sql';
const up = read(NAME);
const down = read(`down/${NAME}`);
const keyIn = (sql: string) => /ADD CONSTRAINT fin_charge_payment_rechecks_pkey PRIMARY KEY \(([^)]+)\)/u.exec(sql)![1]!.split(', ');

describe('F7-FILA-EXTERNA: migração 20270101001870 (reconsulta por pagamento)', () => {
  it('bloco padrão na ida e na volta', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_RECONSULTA_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('a ida põe o pagamento na chave, a volta o tira, e o programa grava pela mesma chave', () => {
    expect(keyIn(up)).toEqual(['tenant_id', 'company_id', 'charge_id', 'provider_charge_id']);
    expect(keyIn(down)).toEqual(['tenant_id', 'company_id', 'charge_id']);
    for (const path of ['webhooks/unapplied-payments.repository.ts', 'charges/charges.repository.ts']) {
      const code = readFileSync(new URL(`../api/src/payments/${path}`, import.meta.url), 'utf8');
      const targets = [...code.matchAll(/INSERT INTO public\.fin_charge_payment_rechecks[\s\S]*?ON CONFLICT \(([^)]+)\)/gu)].map((match) => match[1]);
      expect(targets, path).toEqual([keyIn(up).join(', ')]);
    }
  });

  it('a ida não mexe em linha, acesso nem política', () => {
    expect(up.replace(/--[^\n]*/gu, '').replace(/'[^']*'/gu, '')).not.toMatch(/\b(GRANT|REVOKE|CREATE|POLICY|DROP TABLE|DELETE|UPDATE|INSERT|TRUNCATE)\b/u);
  });

  it('a volta recusa fora de transação e com dois pagamentos à espera na mesma cobrança', () => {
    expect(down).toContain('DZ23_F7_RECONSULTA_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F7_RECONSULTA_DOWN_COM_DADOS');
  });
});
