import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CHARGE_SEND_KINDS } from '../api/src/outside-sends/outside-sends.js';

/* F7-FILA-EXTERNA (estático): 20270101001840_f7_envios_para_fora.sql e a volta. O comportamento no banco: f7-fila-cobranca.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const NAME = '20270101001840_f7_envios_para_fora.sql';
const up = read(NAME);
const down = read(`down/${NAME}`);
const FUNCTIONS = ['outside_send_claim(uuid, text[])', 'outside_send_finish(uuid, uuid, text, text, integer)', 'outside_send_purge(integer, integer)'];
const guardIn = (sql: string) => /CREATE OR REPLACE FUNCTION dz23_private\.connection_daily_usage_guard\(\)[\s\S]*?\$guard\$;/u.exec(sql)?.[0];

describe('F7-FILA-EXTERNA: migração 20270101001840 (envios para fora)', () => {
  it('bloco padrão na ida e na volta', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_ENVIOS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('isolamento forçado, e o app só insere e lê, sem o pedido nem a ficha da vez', () => {
    expect(up).toContain('ALTER TABLE public.outside_sends FORCE ROW LEVEL SECURITY;');
    expect(up).toContain('REVOKE ALL ON TABLE public.outside_sends FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    const grants = [...up.matchAll(/GRANT ([^;]*?) ON TABLE public\.outside_sends TO (\w+);/gu)].map(([, what, who]) => ({ what: what!.replace(/\s+/gu, ' ').trim(), who }));
    expect(grants.map(({ who }) => who)).toEqual(['dz23_app', 'dz23_app']);
    expect(grants[0]!.what).toBe('INSERT (id, tenant_id, company_id, kind, record_id, send_key, request, requested_by, operation_id)');
    expect(grants[1]!.what).toMatch(/^SELECT \(/u);
    expect(grants[1]!.what).not.toMatch(/\brequest\b|lease_token/u);
  });

  it('as três funções: do migrador, com search_path fixo, sem PUBLIC, e a empresa nunca é parâmetro', () => {
    for (const name of FUNCTIONS) {
      expect(up).toContain(`ALTER FUNCTION dz23_private.${name} OWNER TO dz23_migrator;`);
      expect(up).toContain(`REVOKE ALL ON FUNCTION dz23_private.${name} FROM PUBLIC, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(up).toContain(`GRANT EXECUTE ON FUNCTION dz23_private.${name} TO dz23_app;`);
      expect(name).not.toMatch(/tenant|company/u);
    }
    expect([...up.matchAll(/SECURITY DEFINER\n {4}SET search_path TO 'pg_catalog'/gu)]).toHaveLength(FUNCTIONS.length);
    expect(up).not.toMatch(/GRANT EXECUTE[^;]*TO (?!dz23_app;)/u);
  });

  it('os tipos de envio do banco são os do código', () => {
    const kinds = /outside_sends_kind_check CHECK \(kind = ANY \(ARRAY\[([^\]]+)\]/u.exec(up)![1]!.match(/'(\w+)'/gu)!.map((kind) => kind.slice(1, -1));
    expect(kinds).toEqual([...CHARGE_SEND_KINDS]);
  });

  it('a volta devolve a guarda do limite como estava, recusa com envio gravado e tira tudo o que entrou', () => {
    expect(guardIn(down)).toBe(guardIn(read('20270101001820_f7_origem_trilhas.sql')));
    expect(down).toContain('DZ23_F7_ENVIOS_DOWN_COM_DADOS');
    expect(down).toContain('DZ23_F7_ENVIOS_DOWN_NOT_IN_TRANSACTION');
    for (const name of [...FUNCTIONS, 'outside_operation_returned(text, text, uuid)']) expect(down).toContain(`DROP FUNCTION dz23_private.${name};`);
    expect(down).toContain('DROP TABLE public.outside_sends;');
  });
});

describe('F7-FILA-EXTERNA: migração 20270101001845 (a limpeza não apaga pendência)', () => {
  const FIX = '20270101001845_f7_envios_pendencias.sql';
  const fixUp = read(FIX);
  const fixDown = read(`down/${FIX}`);
  const purgeIn = (sql: string) => /FUNCTION dz23_private\.outside_send_purge\([\s\S]*?\$purge\$;/u.exec(sql)?.[0];

  it('bloco padrão na ida e na volta', () => {
    for (const sql of [fixUp, fixDown]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(GRANT|REVOKE|DROP|ALTER)\b/mu);
    }
  });

  it('só a limpeza muda: poupa o último pedido sem desfecho, e a volta devolve a definição da 001840', () => {
    expect(purgeIn(up)).toBeDefined();
    expect(purgeIn(fixDown)).toBe(purgeIn(up));
    const [added] = /\n +-- O último pedido[\s\S]*?'cobranca_consultar'\)\)/u.exec(purgeIn(fixUp)!)!;
    expect(purgeIn(fixUp)!.replace(added, '')).toBe(purgeIn(up));
  });
});
