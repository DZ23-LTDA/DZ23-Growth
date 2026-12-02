import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PAYMENT_METHODS } from '../shared/src/sales.js';
import {
  CONTRACT_PAYMENT_METHODS,
  CONTRACT_STATUSES,
  CONTRACT_TRANSITIONS,
  ContractError,
  InMemoryContractsRepository,
  assertContractTransition,
  contractTransitionAllowed,
} from '../api/src/recurring-contracts/index.js';

/*
 * F2-D3 (achado da auditoria): sales_contracts não tinha gatilho que conferisse a transição de estado
 * (como o sales_document_guard da C2). A migração 20261202001450_f2_contratos_guarda_de_estado.sql
 * acrescenta dz23_private.sales_contract_transition_allowed (a MESMA tabela de CONTRACT_TRANSITIONS)
 * e o gatilho BEFORE UPDATE trg_sales_contracts_guard. Teste estático; o efeito no banco real (dz23_app
 * não volta contrato encerrado para ativo nem ativo para rascunho) está em
 * recurring-contracts-endpoint.integration.test.ts, banco descartável dz23_f2_d3.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001450_f2_contratos_guarda_de_estado.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe('F2-D3: transições do contrato recorrente (TypeScript)', () => {
  it('a tabela é: ativar, suspender, retomar e encerrar (ativo ou suspenso); encerrado é final; nada volta a rascunho', () => {
    expect(CONTRACT_TRANSITIONS.map(([from, to]) => `${from}>${to}`)).toEqual([
      'rascunho>ativo', 'ativo>suspenso', 'suspenso>ativo', 'ativo>encerrado', 'suspenso>encerrado',
    ]);
    for (const from of CONTRACT_STATUSES) {
      expect(contractTransitionAllowed(from, 'rascunho'), `${from} → rascunho`).toBe(false);
      expect(contractTransitionAllowed('encerrado', from), `encerrado → ${from}`).toBe(false);
    }
    expect(contractTransitionAllowed('rascunho', 'encerrado')).toBe(false);
    expect(contractTransitionAllowed('rascunho', 'suspenso')).toBe(false);
  });

  it('assertContractTransition aceita o mesmo estado e recusa fora da tabela com CONTRACT_TRANSITION_INVALID', () => {
    expect(() => assertContractTransition('ativo', 'ativo')).not.toThrow();
    expect(() => assertContractTransition('rascunho', 'ativo')).not.toThrow();
    let caught: unknown;
    try {
      assertContractTransition('encerrado', 'ativo');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContractError);
    expect((caught as ContractError).code).toBe('CONTRACT_TRANSITION_INVALID');
  });

  it('o repositório em memória recusa igual ao banco: encerrado não volta a ativo, ativo não volta a rascunho', async () => {
    const repository = new InMemoryContractsRepository();
    const scope = { tenantId: 't', companyId: 'c' };
    const created = await repository.transaction((tx) => repository.create(tx, scope, {
      number: 1, partyId: '00000000-0000-4000-8000-000000000001', ownerId: 'u', status: 'ativo',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-01', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 },
    }, 'u'));
    const code = async (status: 'rascunho' | 'ativo' | 'encerrado') => repository.transaction((tx) => repository.update(tx, scope, created.id, { status }, 'u'))
      .then(() => 'ok', (error: unknown) => (error as ContractError).code);
    expect(await code('rascunho')).toBe('CONTRACT_TRANSITION_INVALID');
    expect(await code('encerrado')).toBe('ok');
    expect(await code('ativo')).toBe('CONTRACT_TRANSITION_INVALID');
    expect((await repository.get(scope, created.id))?.status).toBe('encerrado');
  });

  it('forma de pagamento do contrato é o PaymentMethod de vendas (C2), não uma lista própria', () => {
    expect(CONTRACT_PAYMENT_METHODS).toBe(PAYMENT_METHODS);
  });
});

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_DEPENDENCY_MISSING:%'");
    expect(sql).toContain("pg_catalog.to_regclass('public.sales_contracts')");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('não cria tabela, não apaga dado e não mexe em privilégio de tabela', () => {
    const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    expect(code).not.toMatch(/CREATE TABLE|DROP TABLE|DELETE FROM|TRUNCATE|ALTER TABLE|GRANT /u);
  });

  it('a função de transição tem exatamente a tabela de CONTRACT_TRANSITIONS e não é pública', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.sales_contract_transition_allowed(from_status text, to_status text) RETURNS boolean', '$$;');
    expect(fn).toContain('LANGUAGE sql IMMUTABLE PARALLEL SAFE');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    const pairs = [...fn.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(pairs).toEqual(CONTRACT_TRANSITIONS.map(([from, to]) => [from, to]));
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_contract_transition_allowed(text, text) FROM PUBLIC;');
  });

  it('o gatilho BEFORE UPDATE recusa mudar a chave (42501) e transição fora da tabela (23514), com códigos que a API traduz', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.sales_contract_guard() RETURNS trigger', '$guard$;');
    expect(guard).toContain('LANGUAGE plpgsql SECURITY DEFINER');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    for (const column of ['id', 'tenant_id', 'company_id', 'number', 'created_at', 'created_by']) {
      expect(guard).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    expect(guard).toContain("RAISE EXCEPTION 'CONTRACT_KEY_IMMUTABLE' USING ERRCODE = '42501'");
    expect(guard).toContain('NEW.status IS DISTINCT FROM OLD.status');
    expect(guard).toContain('NOT dz23_private.sales_contract_transition_allowed(OLD.status, NEW.status)');
    expect(guard).toContain("RAISE EXCEPTION 'CONTRACT_TRANSITION_INVALID' USING ERRCODE = '23514'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.sales_contract_guard() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_sales_contracts_guard BEFORE UPDATE ON public.sales_contracts FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_contract_guard();');
  });

  it('checagem final falha fechada: gatilho ligado e funções sem EXECUTE público', () => {
    const check = block(sql, 'DO $f2_contratos_guarda_check$', '$f2_contratos_guarda_check$;');
    expect(check).toContain("'trg_sales_contracts_guard'");
    expect(check).toContain("t.tgenabled <> 'D'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_TRIGGER_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_FUNCTION_PUBLIC:%'");
  });

  it('down/ tira o gatilho e as duas funções, como migrador', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TRIGGER trg_sales_contracts_guard ON public.sales_contracts;');
    expect(down).toContain('DROP FUNCTION dz23_private.sales_contract_guard();');
    expect(down).toContain('DROP FUNCTION dz23_private.sales_contract_transition_allowed(text, text);');
    expect(down.indexOf('DROP TRIGGER')).toBeLessThan(down.indexOf('DROP FUNCTION dz23_private.sales_contract_guard()'));
  });
});
