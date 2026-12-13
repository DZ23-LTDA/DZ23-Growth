import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_MODEL_INFO, hasEngine } from '../shared/src/fiscal-document-models.js';
import { DEFAULT_OPERATION_RULES } from '../api/src/fiscal/profile/index.js';
import { LIVE_FISCAL_STATUSES } from '../api/src/fiscal/issuance/state-machine.js';

import type { FiscalDocumentModel } from '../shared/src/fiscal-document-models.js';

/*
 * F4-FIX-DS-D: migração 20261210001240_f4_fix_guardas_banco.sql (teste estático; o efeito no banco fica em
 * f4-fix-guardas-banco.integration.test.ts, banco descartável dz23_f4_fixd).
 *   A2: `cancelada` só com o evento de cancelamento registrado (protocolo do modelo), conferido no FIM da transação.
 *   M16: veículo de terceiro exige o RNTRC do proprietário (CHECK novo, NOT VALID + validado se limpo).
 *   7: fiscal_documents.provider_connection_ref (identidade da conexão do envio).
 *   10: cobrança do ciclo com nota viva não é cancelada (SALE_LOCKED_BY_FISCAL_DOCUMENT).
 *   M2: regra padrão "Venda ao consumidor" (NFC-e) no CHECK e no backfill, igual ao TS.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001240_f4_fix_guardas_banco.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const strip = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = strip(sql);
const downCode = strip(down);

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe('F4-FIX-DS-D: migração das guardas do banco (estático)', () => {
  it('existe com o down/, vem depois da 001230, confere papel e dependências e devolve o search_path', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001230_f4_fix_vinculo_origem_nota.sql').toBe(true);
    expect(code).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/^\s*IF (?:NOT )?EXISTS \(SELECT 1 FROM (?:public|dz23_[a-z_]+)\./mu);
  });

  it('A2: a prova do cancelamento é por modelo, igual ao catálogo (protocolo do evento com os dígitos do modelo; NFS-e sem)', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_document_cancel_proof()', '$proof$;');
    const lines = new Map([...fn.matchAll(/WHEN '([a-z_]+)' THEN (NULL|'\^\[0-9\]\{(\d+)\}\$')/gu)].map((match) => [match[1]!, match[3] ? Number(match[3]) : null]));
    const models = (Object.keys(FISCAL_MODEL_INFO) as FiscalDocumentModel[]).filter((model) => hasEngine(model));
    expect([...lines.keys()].sort()).toEqual([...models].sort());
    for (const model of models) expect(lines.get(model), model).toBe(FISCAL_MODEL_INFO[model].protocolDigits);
    expect(fn).toContain("e.kind = 'cancelamento' AND e.result = ANY (ARRAY['sucesso', 'registrado']) AND e.status_after = 'cancelada'");
    expect(fn).toContain('NEW.cancelled_at IS NULL');
    expect(fn).toContain("HINT = 'DZ23_FISCAL_CANCEL_PROOF_MISSING'");
    expect(fn).not.toContain('SECURITY DEFINER');
    const trigger = block(code, 'CREATE CONSTRAINT TRIGGER trg_fiscal_documents_v2_cancel_proof', ';');
    expect(trigger).toContain('AFTER UPDATE OF canonical_status ON public.fiscal_documents');
    expect(trigger).toContain('DEFERRABLE INITIALLY DEFERRED');
    expect(trigger).toContain("WHEN (NEW.model_version = 2 AND NEW.canonical_status = 'cancelada' AND OLD.canonical_status IS DISTINCT FROM 'cancelada')");
  });

  it('M16: RNTRC do proprietário obrigatório no veículo de terceiro (NOT VALID, validado só se nenhuma linha fere)', () => {
    expect(code).toContain("ADD CONSTRAINT transport_vehicles_owner_rntrc_required_check CHECK ((ownership <> 'terceiro'::text) OR (owner_rntrc IS NOT NULL)) NOT VALID;");
    expect(code).toContain('VALIDATE CONSTRAINT transport_vehicles_owner_rntrc_required_check');
    expect(code).toContain("RAISE WARNING 'DZ23_F4_FIX_DS_D_VEICULOS_SEM_RNTRC:%'");
  });

  it('7: identidade da conexão do envio com formato fechado', () => {
    expect(code).toContain('ALTER TABLE public.fiscal_documents ADD COLUMN provider_connection_ref text;');
    expect(code).toContain("provider_connection_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}$'");
  });

  it('10: cobrança do ciclo com nota viva → SALE_LOCKED_BY_FISCAL_DOCUMENT; trava a venda antes de conferir', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_contract_billing_fiscal_lock()', '$lock$;');
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn.indexOf('FOR UPDATE')).toBeGreaterThan(-1);
    expect(fn.indexOf('FOR UPDATE')).toBeLessThan(fn.indexOf('public.fiscal_documents'));
    expect(fn).toContain("d.origin_kind = 'contrato_ciclo' AND d.origin_id = (OLD.contract_id::text || ':' || OLD.id::text)");
    expect([...block(fn, 'd.canonical_status = ANY (ARRAY[', '])').matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]).sort())
      .toEqual([...LIVE_FISCAL_STATUSES].sort());
    expect(fn).toContain("RAISE EXCEPTION 'SALE_LOCKED_BY_FISCAL_DOCUMENT' USING ERRCODE = '42501'");
    expect(code).toContain('ALTER FUNCTION dz23_private.f4_contract_billing_fiscal_lock() OWNER TO dz23_migrator;');
    expect(code).toContain('CREATE TRIGGER trg_sales_contract_billings_fiscal_lock BEFORE UPDATE ON public.sales_contract_billings');
    expect(code).toContain('p.proowner = v_migrator');
  });

  it('M2: chave padrão e backfill da "Venda ao consumidor" iguais ao TS (DEFAULT_OPERATION_RULES)', () => {
    const check = block(code, 'ADD CONSTRAINT fiscal_operation_rules_default_key_check CHECK', ';');
    expect([...check.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1])).toEqual(DEFAULT_OPERATION_RULES.map((rule) => rule.key));
    const rule = DEFAULT_OPERATION_RULES.find((entry) => entry.key === 'venda_consumidor')!;
    expect(rule).toMatchObject({ documentType: 'nfce', purpose: 'normal', cfopInternal: '5102', cfopInterstate: null, cfopExport: null, name: 'Venda ao consumidor' });
    const backfill = block(code, 'DO $fixdsd_rules$', '$fixdsd_rules$;');
    expect(backfill).toContain("dz23_private.deterministic_uuid('dz23:f4:operation-rule-default:v1', ARRAY[r.tenant_id, r.company_id, 'venda_consumidor'])");
    expect(backfill).toContain("'venda_consumidor', 'Venda ao consumidor', 'nfce', 'normal', '5102', NULL, NULL");
    const emptyTaxes = JSON.parse(block(backfill, "c_empty_taxes constant jsonb := '", "'::jsonb;").slice("c_empty_taxes constant jsonb := '".length, -"'::jsonb;".length));
    expect(emptyTaxes).toEqual(rule.taxes);
    expect(backfill).toContain('ON CONFLICT DO NOTHING');
  });

  it('down desfaz tudo e para (falha fechada) se a regra nova já foi usada por outro autor', () => {
    for (const statement of [
      'DROP TRIGGER trg_fiscal_documents_v2_cancel_proof ON public.fiscal_documents;',
      'DROP FUNCTION dz23_private.f4_fiscal_document_cancel_proof();',
      'DROP TRIGGER trg_sales_contract_billings_fiscal_lock ON public.sales_contract_billings;',
      'DROP FUNCTION dz23_private.f4_contract_billing_fiscal_lock();',
      'ALTER TABLE public.fiscal_documents DROP COLUMN provider_connection_ref;',
      'ALTER TABLE public.transport_vehicles DROP CONSTRAINT transport_vehicles_owner_rntrc_required_check;',
      "RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_DOWN_REGRAS_EM_USO:%'",
    ]) expect(downCode, statement).toContain(statement);
    const restored = block(downCode, 'ADD CONSTRAINT fiscal_operation_rules_default_key_check CHECK', ';');
    expect([...restored.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1])).not.toContain('venda_consumidor');
    expect(downCode.indexOf('DZ23_F4_FIX_DS_D_DOWN_REGRAS_EM_USO')).toBeLessThan(downCode.indexOf('DISABLE TRIGGER'));
  });
});
