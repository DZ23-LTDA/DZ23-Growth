import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { fiscalTransitionPairs } from '../api/src/fiscal/issuance/state-machine.js';

/*
 * F4-E5: migração 20261210001320_f4_contingencia.sql (teste estático; o efeito no banco fica em
 * f4-contingencia.integration.test.ts, banco descartável dz23_f4_e5).
 *   1. fiscal_documents.provider_request: corpo exato da 1ª transmissão (objeto JSON até 1 MiB), imutável pelo gatilho;
 *   2. gatilho de guarda = texto VIGENTE (o da 001210) com duas mudanças: o par erro_envio > enviando e a saída do estado
 *      final só nesse par, com o corpo guardado e o "não tenho" / "a autoridade não recebeu" do emissor.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001320_f4_contingencia.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const strip = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = strip(sql);
const downCode = strip(down);
const current = strip(read(new URL('20261210001210_f4_fix_incerta_nao_localizada.sql', scriptsDir)));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

const pairsOf = (fn: string) => [...block(fn, 'v_transitions constant text[] := ARRAY[', ']').matchAll(/'([^']+)'/gu)].map((match) => match[1]!).sort();
const guardOf = (source: string) => block(source, 'CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_document_guard()', '$guard$;');

const FINAL_BEFORE = '  IF OLD.canonical_status = ANY (v_final) THEN';
const FINAL_AFTER = [
  '  IF OLD.canonical_status = ANY (v_final)',
  // COALESCE: sem ele, o `->>` nulo deixa a condição NULL e o IF não recusa (lógica de três valores do SQL).
  "     AND NOT COALESCE(OLD.canonical_status = 'erro_envio' AND NEW.canonical_status = 'enviando' AND OLD.provider_request IS NOT NULL",
  "              AND (OLD.provider_status = 'nao_localizada'",
  "                   OR (OLD.provider_response -> 'erro' ->> 'reenvio_mesma_referencia') = 'true'), false) THEN",
].join('\n');
const CLEAR_ONLY = [
  '  IF OLD.canonical_status = ANY (v_final) AND OLD.provider_request IS NOT NULL AND NEW.provider_request IS NULL',
  "     AND (to_jsonb(NEW) - ARRAY['provider_request', 'row_version', 'updated_at', 'search_text', 'tenant_key', 'company_key'])",
  "         IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['provider_request', 'row_version', 'updated_at', 'search_text', 'tenant_key', 'company_key']) THEN",
  '    NEW.updated_at := now();',
  '    RETURN NEW;',
  '  END IF;',
  '',
].join('\n');
const IMMUTABLE_BEFORE = '  IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN';
const IMMUTABLE_AFTER = [
  "  IF (to_jsonb(NEW) - v_mutable - 'provider_request') IS DISTINCT FROM (to_jsonb(OLD) - v_mutable - 'provider_request')",
  '     OR (NEW.provider_request IS NOT NULL AND NEW.provider_request IS DISTINCT FROM OLD.provider_request) THEN',
].join('\n');

describe('F4-E5: migração da contingência e da saída da situação incerta (estático)', () => {
  it('existe com o down/, vem depois das guardas do banco (001240) e do servidor das telas (001250), confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001250_f4_servidor_das_telas.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_CONTINGENCIA_MIGRATION_ROLE:%'");
    expect(code).toContain('DZ23_F4_CONTINGENCIA_DEPENDENCY_MISSING');
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(downCode.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('coluna provider_request: só o envelope cifrado (AES-256-GCM) até 2 MiB; retenção só enquanto o reenvio pode valer; o down tira tudo', () => {
    expect(code).toContain('ALTER TABLE public.fiscal_documents ADD COLUMN provider_request jsonb;');
    const check = block(code, 'ADD CONSTRAINT fiscal_documents_provider_request_check', ';');
    expect(check).toContain('(provider_request IS NULL)');
    expect(check).toContain("pg_catalog.jsonb_typeof(provider_request) = 'object'::text");
    expect(check).toContain("(provider_request ->> 'algorithm') = 'AES-256-GCM'::text");
    expect(check).toContain("provider_request ?& ARRAY['version'::text, 'keyId'::text, 'salt'::text, 'iv'::text, 'ciphertext'::text, 'authTag'::text]");
    expect(check).toContain('pg_catalog.octet_length(provider_request::text) <= 2097152');
    const retention = block(code, 'ADD CONSTRAINT fiscal_documents_provider_request_retention_check', ';');
    expect(retention).toContain("canonical_status = ANY (ARRAY['rascunho'::text, 'enviando'::text, 'processando'::text, 'situacao_incerta'::text, 'em_contingencia'::text])");
    expect(retention).toContain("(provider_status = 'nao_localizada'::text)");
    expect(retention).toContain("COALESCE((provider_response -> 'erro' ->> 'reenvio_mesma_referencia') = 'true'::text, false)");
    for (const absent of ['autorizada', 'cancelada', 'rejeitada', 'denegada']) expect(retention).not.toContain(`'${absent}'`);
    expect(downCode).toContain('ALTER TABLE public.fiscal_documents DROP CONSTRAINT fiscal_documents_provider_request_retention_check;');
    expect(downCode).toContain('ALTER TABLE public.fiscal_documents DROP CONSTRAINT fiscal_documents_provider_request_check;');
    expect(downCode).toContain('ALTER TABLE public.fiscal_documents DROP COLUMN provider_request;');
  });

  it('o gatilho novo tem exatamente os pares da máquina de estados do TS (com erro_envio > enviando)', () => {
    const guard = guardOf(code);
    // O par da 20270101001835 (F7-K4I) veio depois: f7-nota-reenvio-migration.test.ts.
    expect(pairsOf(guard)).toEqual(fiscalTransitionPairs().map((pair) => pair.join('>')).filter((pair) => pair !== 'erro_envio>situacao_incerta').sort());
    expect(pairsOf(guard)).toContain('erro_envio>enviando');
    expect(pairsOf(guard)).toContain('situacao_incerta>erro_envio');
  });

  it('fora as quatro mudanças, o gatilho é cópia fiel do vigente (001210); o down volta a ele exato', () => {
    const before = guardOf(current);
    const after = guardOf(code);
    for (const change of [FINAL_AFTER, CLEAR_ONLY, IMMUTABLE_AFTER]) expect(after).toContain(change);
    expect(after.replace(", 'erro_envio>enviando'];", '];').replace(CLEAR_ONLY, '').replace(FINAL_AFTER, FINAL_BEFORE).replace(IMMUTABLE_AFTER, IMMUTABLE_BEFORE))
      .toBe(before);
    expect(guardOf(downCode)).toBe(before);
    for (const text of [code, downCode]) {
      expect(text).toContain('ALTER FUNCTION dz23_private.f4_fiscal_document_guard() OWNER TO dz23_migrator;');
      expect(text).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_guard() FROM PUBLIC;');
    }
    for (const check of ['gatilho', 'funcao', 'funcao_publica', 'gatilho_ligado', 'restricao']) expect(code).toContain(`DZ23_F4_CONTINGENCIA_CHECK:${check}`);
  });

  it('provider_request não entra na lista do que muda: imutável depois da reserva (só pode ser apagado)', () => {
    const mutable = block(guardOf(code), 'v_mutable constant text[] := ARRAY[', ']');
    expect(mutable).not.toContain('provider_request');
  });
});
