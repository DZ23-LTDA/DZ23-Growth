import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import * as fiscalFocus from '../api/src/fiscal-focus/index.js';
import * as legacyPlugin from '../api/src/plugins/public-fiscal-focus.js';
import { modelsWithEngine } from '../shared/src/fiscal-document-models.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { accessTestMemberData, accessTestToken, ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

/*
 * F4-L1 (REQ-F4-031, REQ-F4-050, REQ-F4-070, REQ-F4-120; adendo DEC-69 §5): corte do caminho antigo.
 *   - A escrita antiga (`POST /api/fiscal/documents` com payload cru montado no navegador, inclusive CT-e e MDF-e,
 *     `POST /api/fiscal/documents/:id/cancel` e `POST /api/fiscal/certificate`) responde 410 RESOURCE_MOVED com o caminho
 *     novo em `details.next`, depois do perfil e antes de ler o corpo; nada chega à Focus.
 *   - A leitura antiga continua apontando para os mesmos documentos (lista, detalhe, XML/DANFE); FIX-O16 (I-2): só os do
 *     sistema anterior (`model_version = 1`), e reconsultar/conciliar também respondem 410.
 *   - O que ficou sem uso no fiscal-focus saiu (emitir, cancelar, certificado e a gravação de nota nova no repositório).
 *   - Migração 20261210001430: gatilho que recusa nota nova sem origem/cálculo (regra por modelo) e o relatório das antigas.
 * CT-e e MDF-e NÃO são cortados no caminho novo (DEC-69): só a escrita antiga deles sai.
 */
const owner = 'dono-1';

async function appWithFiscal() {
  return buildTestApp({}, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['fiscal'])),
    ...accessTestMemberData(),
  });
}

async function post(actor: string, url: string, payload: unknown) {
  const context = await appWithFiscal();
  try {
    return await context.app.inject({
      method: 'POST', url,
      headers: { authorization: `Bearer ${await accessTestToken(actor)}`, 'idempotency-key': `l1-${randomUUID()}` },
      payload: payload as Record<string, unknown>,
    });
  } finally {
    await context.app.close();
  }
}

function moved(body: string): { code?: string; next?: string } {
  const parsed = JSON.parse(body) as { error?: { code?: string; details?: { next?: string } } };
  return { code: parsed.error?.code, next: parsed.error?.details?.next };
}

describe('F4-L1: escrita antiga → 410 RESOURCE_MOVED com o caminho novo', () => {
  it('POST /api/fiscal/documents (payload cru de NF-e) → 410 com /api/fiscal/v2/documents', async () => {
    const response = await post(owner, '/api/fiscal/documents', { type: 'nfe', reference: 'REF0001', payload: { natureza_operacao: 'Venda' } });
    expect(response.statusCode).toBe(410);
    expect(moved(response.body)).toEqual({ code: 'RESOURCE_MOVED', next: '/api/fiscal/v2/documents' });
  });

  it('CT-e e MDF-e pela rota antiga → 410 com o caminho v2', async () => {
    for (const type of ['cte', 'mdfe']) {
      const response = await post(owner, '/api/fiscal/documents', { type, reference: `REF${type}1`, payload: { modal_rodoviario: {} } });
      expect(response.statusCode, type).toBe(410);
      expect(moved(response.body), type).toEqual({ code: 'RESOURCE_MOVED', next: '/api/fiscal/v2/documents' });
    }
  });

  it('não lê o corpo: corpo vazio ou inválido também recebe 410 (nada de 400 de validação do payload cru)', async () => {
    const response = await post(owner, '/api/fiscal/documents', {});
    expect(response.statusCode).toBe(410);
    expect(errorCode(response.body)).toBe('RESOURCE_MOVED');
  });

  it('POST /api/fiscal/documents/:id/cancel → 410 com o cancelamento v2 da mesma nota', async () => {
    const id = randomUUID();
    const response = await post(owner, `/api/fiscal/documents/${id}/cancel`, { justification: 'Cancelamento de teste da L1' });
    expect(response.statusCode).toBe(410);
    expect(moved(response.body)).toEqual({ code: 'RESOURCE_MOVED', next: `/api/fiscal/v2/documents/${id}/cancel` });
  });

  it('POST /api/fiscal/certificate → 410 com /api/fiscal/v2/certificates', async () => {
    const response = await post(owner, '/api/fiscal/certificate', { filename: 'empresa.pfx', certificateBase64: 'MII', password: 'senha-de-teste' });
    expect(response.statusCode).toBe(410);
    expect(moved(response.body)).toEqual({ code: 'RESOURCE_MOVED', next: '/api/fiscal/v2/certificates' });
  });

  it('o perfil continua decidindo antes: quem não tem a ação recebe 403 do perfil, não o 410', async () => {
    const response = await post('leitura-1', '/api/fiscal/documents', { type: 'nfe', reference: 'REF0002', payload: {} });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).not.toBe('RESOURCE_MOVED');
  });
});

describe('F4-L1: leitura antiga continua apontando para os mesmos documentos', () => {
  it('GET /api/fiscal/documents e /readiness continuam respondendo (as notas antigas são lidas como estão)', async () => {
    const context = await appWithFiscal();
    try {
      const headers = { authorization: `Bearer ${await accessTestToken(owner)}` };
      const list = await context.app.inject({ method: 'GET', url: '/api/fiscal/documents', headers });
      expect(list.statusCode).toBe(200);
      expect(JSON.parse(list.body)).toMatchObject({ success: true, data: [] });
      const readiness = await context.app.inject({ method: 'GET', url: '/api/fiscal/readiness', headers });
      expect(readiness.statusCode).toBe(200);
    } finally {
      await context.app.close();
    }
  });
});

describe('F4-L1: o que ficou sem uso no fiscal-focus saiu', () => {
  it('o serviço antigo não emite, não cancela, não envia certificado nem reconsulta (FIX-O16); só lê e baixa', () => {
    const methods = Object.getOwnPropertyNames(fiscalFocus.FiscalFocusService.prototype);
    for (const removed of ['issue', 'cancel', 'uploadCertificate', 'consult', 'reconcileInvoices']) expect(methods, removed).not.toContain(removed);
    for (const kept of ['readiness', 'list', 'listLegacyPage', 'get', 'downloadArtifact']) expect(methods, kept).toContain(kept);
  });

  it('o repositório antigo não grava nota (nem nova, nem a antiga: FIX-O16) nem reserva cancelamento', () => {
    const methods = Object.getOwnPropertyNames(fiscalFocus.DrizzleFiscalDocumentRepository.prototype);
    for (const removed of ['insert', 'update', 'claimCancellation', 'deleteSubmittingReservation', 'findByReference', 'findByIssueIdempotencyKey']) {
      expect(methods, removed).not.toContain(removed);
    }
  });

  it('o plugin antigo não valida mais payload cru (o esquema do corpo de emissão saiu)', () => {
    expect(Object.keys(legacyPlugin)).not.toContain('fiscalIssueBodySchema');
  });
});

const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001430_f4_corte_fiscal_legado.sql';
const read = (file: string) => readFileSync(new URL(file, scripts), 'utf8').replace(/\r\n/gu, '\n');

describe(`F4-L1: migração ${name}`, () => {
  it('existe com a reversão em down/', () => {
    expect(existsSync(new URL(name, scripts))).toBe(true);
    expect(existsSync(new URL(`down/${name}`, scripts))).toBe(true);
  });

  it('gatilho BEFORE INSERT próprio, sem tocar no gatilho de guarda vigente (f4_fiscal_document_guard)', () => {
    const sql = read(name);
    expect(sql).toMatch(/CREATE TRIGGER trg_fiscal_documents_l1_cut BEFORE INSERT ON public\.fiscal_documents/u);
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.f4_fiscal_document_l1_cut\(\) RETURNS trigger/u);
    expect(sql).not.toMatch(/FUNCTION dz23_private\.f4_fiscal_document_guard\(\)\s+RETURNS/u);
    expect(sql).not.toMatch(/DROP TRIGGER\s+(IF EXISTS\s+)?trg_fiscal_documents_v2_guard/u);
    const fn = sql.slice(sql.indexOf('CREATE FUNCTION dz23_private.f4_fiscal_document_l1_cut()'), sql.indexOf('$cut$;'));
    expect(fn).toMatch(/SET search_path TO 'pg_catalog'/u);
    expect(fn).not.toMatch(/SECURITY DEFINER/u);
    expect(sql).toMatch(/'FISCAL_LEGACY_WRITE_CLOSED'/u);
    expect(sql).toMatch(/'FISCAL_DOCUMENT_ORIGIN_REQUIRED'/u);
    expect(sql).toMatch(/'FISCAL_DOCUMENT_ORIGIN_MISMATCH'/u);
  });

  it('regra explícita por modelo: uma linha WHEN para cada um dos 11 modelos com motor, com as origens aceitas', () => {
    const sql = read(name);
    const whens = [...sql.matchAll(/WHEN '([a-z_]+)' THEN ARRAY\[([^\]]+)\]/gu)].map((match) => [match[1], match[2]!.replace(/'/gu, '').split(/,\s*/u)]);
    expect(new Map(whens)).toEqual(new Map([
      ['nfe', ['venda', 'contrato_ciclo', 'pdv', 'manual', 'devolucao', 'complementar']],
      ['nfce', ['venda', 'contrato_ciclo', 'pdv', 'manual']],
      ['nfse', ['venda', 'contrato_ciclo', 'pdv', 'manual']],
      ['nfse_nacional', ['venda', 'contrato_ciclo', 'pdv', 'manual']],
      ['cte', ['prestacao_transporte']],
      ['cteos', ['prestacao_transporte']],
      ['cte_simplificado', ['prestacao_transporte']],
      ['mdfe', ['manifesto']],
      ['dce', ['declaracao_conteudo']],
      ['nfcom', ['contrato_ciclo']],
      ['nfgas', ['contrato_ciclo']],
    ]));
    expect(whens.map(([model]) => model).sort()).toEqual([...modelsWithEngine()].sort());
  });

  it('relatório das notas antigas em legacy_migration_reports e conferência final que falha fechada', () => {
    const sql = read(name);
    expect(sql).toMatch(/INSERT INTO public\.legacy_migration_reports[\s\S]+'20261210001430'/u);
    expect(sql).toMatch(/model_version = 1/u);
    expect(sql).toMatch(/DZ23_F4_CORTE_FISCAL_LEGADO_CHECK/u);
  });

  it('a reversão tira só o gatilho, a função e o relatório desta migração', () => {
    const down = read(`down/${name}`);
    expect(down).toMatch(/DROP TRIGGER trg_fiscal_documents_l1_cut ON public\.fiscal_documents/u);
    expect(down).toMatch(/DROP FUNCTION dz23_private\.f4_fiscal_document_l1_cut\(\)/u);
    expect(down).toMatch(/DELETE FROM public\.legacy_migration_reports[\s\S]+'20261210001430'/u);
    expect(down).not.toMatch(/f4_fiscal_document_guard/u);
  });
});
