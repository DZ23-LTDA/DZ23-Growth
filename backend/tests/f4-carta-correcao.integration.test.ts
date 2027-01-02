import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalCorrectionLetterService, postgresCorrectionLetterBackend } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { SIMULATOR_MARK, MemoryArchiveStorage, bytes } from './helpers/fiscal-archive-fakes.js';
import { cceFakeProvider, cceProtocol, cceRejected, cceWithoutProtocol } from './helpers/fiscal-correction-letter-fakes.js';
import { SINTETICO_CNPJ, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, rejectedOutcome, syntheticOriginKind } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CorrectionLetterBackend } from '../api/src/fiscal/events/index.js';
import type { FiscalActorContext, FiscalDocumentType, FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-E2 no Postgres real (banco descartável dz23_f4_e2, todas as migrações da pasta, inclusive a 20261210000660):
 *   - o fluxo grava a carta (texto, hashes, sequência), a linha `cce` da linha do tempo só-inserção (sequência = nSeqEvento) e o
 *     XML do evento pela G1 (`FiscalArchiveService.store`, kind xml_evento, ligado ao evento);
 *   - idempotência pelo banco (mesma chave = mesma carta; clique duplo = uma carta e um evento) e RLS (empresa B não corrige a nota da A);
 *   - o gatilho confere nota autorizada de NF-e/CT-e/CT-e OS, transições, evento `cce` registrado de mesmo protocolo e sequência,
 *     imutabilidade do texto e DELETE/TRUNCATE recusados;
 *   - recusa e "sem prova" não gastam número; a sequência 1–20 é única por nota enquanto pendente ou registrada.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const TEXT = 'Corrigir o endereço de entrega: Rua SINTETICA, 100, bairro Centro';
const letterText = (n: number) => `Correção SINTETICA número ${n} do endereço de entrega, sem mudar valor nem data.`;
type Scope = { tenantId: string; companyId: string; establishmentId: string };

/** XML do evento CC-e no leiaute da NF-e (procEventoNFe) com a marca do simulador, como o `open_notas_br` entrega em simulação. */
function cceEventXml(input: { key: string; protocol: string; sequence: number; cnpj?: string }): string {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<procEventoNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00">'
    + `<evento versao="1.00"><infEvento Id="ID110110${input.key}${String(input.sequence).padStart(2, '0')}"><tpAmb>2</tpAmb><CNPJ>${input.cnpj ?? SINTETICO_CNPJ}</CNPJ><chNFe>${input.key}</chNFe>`
    + `<tpEvento>110110</tpEvento><nSeqEvento>${input.sequence}</nSeqEvento><detEvento versao="1.00"><descEvento>Carta de Correção</descEvento>`
    + `<xCorrecao>${SIMULATOR_MARK} Correcao SINTETICA</xCorrecao><xCondUso>A Carta de Correcao e disciplinada pelo paragrafo 1o-A do art. 7o do Convenio S/N</xCondUso></detEvento></infEvento></evento>`
    + `<retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb><cStat>135</cStat><xMotivo>Evento registrado e vinculado a NF-e</xMotivo><chNFe>${input.key}</chNFe>`
    + `<tpEvento>110110</tpEvento><nSeqEvento>${input.sequence}</nSeqEvento><nProt>${input.protocol}</nProt></infEvento></retEvento></procEventoNFe>`;
}

describeWithDatabase('F4-E2: carta de correção no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message, hint: failure.hint }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-E2', 'active')",
      [companyId, tenantId, `company-f4e2-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-e2') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  let keySeq = 0;
  function setup(scope: Scope, wrapLetters: (backend: CorrectionLetterBackend<DatabaseTransaction>) => CorrectionLetterBackend<DatabaseTransaction> = (backend) => backend) {
    const clock = { now: () => new Date() };
    const provider = cceFakeProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++keySeq);
    const composer = fakeComposer();
    const documents = postgresFiscalIssuanceBackend(database);
    const providers = fakeResolver(provider);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: documents, origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers, quota: fakeQuota(), clock,
    });
    const storage = new MemoryArchiveStorage(clock);
    const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock, providers });
    const service = new FiscalCorrectionLetterService({ backend: wrapLetters(postgresCorrectionLetterBackend(database)), providers, clock, archive });
    const actor = (actorId = 'financeiro-1'): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    let seq = 0;
    const issue = async (type: FiscalDocumentType = 'nfe'): Promise<FiscalDocumentV2> => (await issuance.issue(actor(), {
      origin: { kind: syntheticOriginKind(type), id: randomUUID() }, type, establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
      idempotencyKey: `chave-e2-integracao-${randomUUID()}-${++seq}`,
    })).document;
    const correct = async (documentId: string, overrides: { text?: string; idempotencyKey?: string; changes?: Array<{ group: string; field: string; value: string }>; who?: FiscalActorContext } = {}) => {
      const who = overrides.who ?? actor();
      const text = overrides.text ?? TEXT;
      const preview = await service.preview(who, documentId, { text, ...(overrides.changes ? { changes: overrides.changes } : {}) });
      return service.correct(who, documentId, {
        text, ...(overrides.changes ? { changes: overrides.changes } : {}), previewHash: preview.previewHash, idempotencyKey: overrides.idempotencyKey ?? `chave-e2-carta-${randomUUID()}`,
      });
    };
    return { provider, issuance, service, issue, correct, actor, storage };
  }

  const letters = async (documentId: string) => (await admin.query(
    `SELECT sequence, provider_sequence, state, protocol, event_id::text AS event_id, correction_text, changes, rejection_code FROM fiscal_correction_letters WHERE document_id = $1 ORDER BY sequence, created_at`,
    [documentId])).rows;
  const cceEvents = async (documentId: string) => (await admin.query(
    "SELECT id::text AS id, sequence, result, protocol, status_before, status_after FROM fiscal_document_events WHERE document_id = $1 AND kind = 'cce' ORDER BY sequence", [documentId])).rows;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-E2', 'active')", [tenantId, `tenant-f4e2-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    const tables = ['fiscal_correction_letters', 'fiscal_document_files', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('3 cartas: carta + linha `cce` da linha do tempo (sequência = nSeqEvento) + XML do evento guardado pela G1 e ligado ao evento', async () => {
    const env = setup(companyA);
    const document = await env.issue('nfe');
    env.provider.xmlScript = (_reference, event) => bytes(cceEventXml({ key: document.accessKey!, protocol: cceProtocol('nfe', event?.sequence ?? 1), sequence: event?.sequence ?? 1 }));
    const results = [];
    for (let number = 1; number <= 3; number += 1) results.push(await env.correct(document.id, { text: letterText(number) }));
    expect(results.map((result) => [result.letter.sequence, result.letter.state, result.archived])).toEqual([[1, 'registrada', true], [2, 'registrada', true], [3, 'registrada', true]]);
    const rows = await letters(document.id);
    expect(rows.map((row) => [row.sequence, row.provider_sequence, row.state, row.protocol])).toEqual([
      [1, 1, 'registrada', cceProtocol('nfe', 1)], [2, 2, 'registrada', cceProtocol('nfe', 2)], [3, 3, 'registrada', cceProtocol('nfe', 3)],
    ]);
    const events = await cceEvents(document.id);
    expect(events.map((event) => [event.sequence, event.result, event.protocol, event.status_before, event.status_after])).toEqual([
      [1, 'registrado', cceProtocol('nfe', 1), 'autorizada', 'autorizada'], [2, 'registrado', cceProtocol('nfe', 2), 'autorizada', 'autorizada'], [3, 'registrado', cceProtocol('nfe', 3), 'autorizada', 'autorizada'],
    ]);
    expect(rows.map((row) => row.event_id)).toEqual(events.map((event) => event.id));
    // G1: um xml_evento por carta, ligado ao evento da linha do tempo.
    const files = (await admin.query("SELECT event_id::text AS event_id, kind, content_type FROM fiscal_document_files WHERE document_id = $1 AND kind = 'xml_evento' ORDER BY created_at", [document.id])).rows;
    expect(files.map((file) => file.event_id)).toEqual(events.map((event) => event.id));
    expect(files.every((file) => file.content_type === 'application/xml')).toBe(true);
    expect(env.provider.xmlCalls.map((call) => call.event)).toEqual([{ kind: 'carta_correcao', sequence: 1 }, { kind: 'carta_correcao', sequence: 2 }, { kind: 'carta_correcao', sequence: 3 }]);
    expect(env.provider.authorityLetters.get(document.reference)).toHaveLength(3);
  });

  it('mesma chave = mesma carta (uma linha, um evento); clique duplo concorrente também', async () => {
    const env = setup(companyA);
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: `chave-e2-repetida-${randomUUID()}` };
    const first = await env.service.correct(env.actor(), document.id, input);
    expect((await env.service.correct(env.actor(), document.id, input)).letter).toEqual(first.letter);
    expect(await letters(document.id)).toHaveLength(1);
    expect(await cceEvents(document.id)).toHaveLength(1);
    const other = await env.issue('nfe');
    const otherPreview = await env.service.preview(env.actor(), other.id, { text: TEXT });
    const double = { text: TEXT, previewHash: otherPreview.previewHash, idempotencyKey: `chave-e2-duplo-${randomUUID()}` };
    const [a, b] = await Promise.all([env.service.correct(env.actor(), other.id, double), env.service.correct(env.actor(), other.id, double)]);
    expect(a.letter.id).toBe(b.letter.id);
    expect(await letters(other.id)).toHaveLength(1);
    expect(await cceEvents(other.id)).toHaveLength(1);
    // Chave de uma nota usada em outra: conflito.
    const reused = await env.service.correct(env.actor(), other.id, { ...input, previewHash: otherPreview.previewHash }).then(() => null, (error: { code?: string }) => error.code);
    expect(reused).toBe('FISCAL_CCE_IDEMPOTENCY_CONFLICT');
  });

  /*
   * Causa do intermitente do clique duplo: a 2ª chamada lia a chave (ainda livre) e, ANTES de listar as cartas da nota, a 1ª
   * gravava a carta. A 2ª então via a carta da própria chave como "outra carta pendente" (409 FISCAL_CCE_PENDING) ou, se a 1ª já
   * tinha concluído, como "carta repetida" (409 FISCAL_CCE_DUPLICATE). Aqui a janela é forçada: a 2ª para logo depois de ler a
   * chave (na consulta da carta de chave perdida) e só segue quando a 1ª terminou.
   */
  it.each([
    { name: 'a 1ª ainda pendente (sem prova)', pending: true },
    { name: 'a 1ª já registrada', pending: false },
  ])('clique duplo com a 1ª gravando entre a leitura da chave e a lista de cartas da 2ª: mesma carta ($name)', async ({ pending }) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let paused!: () => void;
    const pausedAtKey = new Promise<void>((resolve) => { paused = resolve; });
    let armed = false;
    // Empresa própria: a carta que fica pendente aqui não entra na rotina de pendentes dos outros testes.
    const env = setup(await company(pending ? '11444777000161' : '45997418000153'), (backend) => ({
      documents: backend.documents,
      transaction: (scope, work) => backend.transaction(scope, work),
      letters: new Proxy(backend.letters, {
        get(target, property, receiver) {
          if (property !== 'list') return Reflect.get(target, property, receiver);
          return async (...args: Parameters<typeof target.list>) => {
            const found = await target.list(...args);
            // 1ª lista da 2ª chamada (a da "chave perdida", logo depois de ler a chave): ainda sem carta nenhuma.
            if (armed && found.length === 0) {
              armed = false;
              paused();
              await released;
            }
            return found;
          };
        },
      }),
    }));
    if (pending) env.provider.cceScript = () => cceWithoutProtocol();
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: `chave-e2-janela-${randomUUID()}` };
    armed = true;
    const second = env.service.correct(env.actor(), document.id, input);
    await pausedAtKey;
    const first = await env.service.correct(env.actor(), document.id, input);
    release();
    const late = await second;
    expect(late.letter.id).toBe(first.letter.id);
    expect(late.letter.state).toBe(pending ? 'pendente' : 'registrada');
    expect(await letters(document.id)).toHaveLength(1);
    expect(await cceEvents(document.id)).toHaveLength(pending ? 0 : 1);
  });

  it('sem prova = pendente (sem evento, sem número gasto); a mesma chave conclui; recusa devolve o número', async () => {
    const env = setup(companyA);
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceWithoutProtocol();
    const key = `chave-e2-pendente-${randomUUID()}`;
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: key };
    expect((await env.service.correct(env.actor(), document.id, input)).letter.state).toBe('pendente');
    expect(await cceEvents(document.id)).toEqual([]);
    expect((await letters(document.id)).map((row) => [row.sequence, row.state, row.protocol])).toEqual([[1, 'pendente', null]]);
    env.provider.cceScript = () => undefined;
    expect((await env.service.correct(env.actor(), document.id, input)).letter).toMatchObject({ sequence: 1, state: 'registrada' });
    // Recusa da autoridade: o número 2 volta a ficar livre e a carta seguinte o usa.
    env.provider.cceScript = () => cceRejected();
    const refused = await env.correct(document.id, { text: letterText(2) }).then(() => null, (error: { code?: string }) => error.code);
    expect(refused).toBe('FISCAL_CCE_REJECTED');
    env.provider.cceScript = () => undefined;
    expect((await env.correct(document.id, { text: letterText(3) })).letter.sequence).toBe(2);
    expect((await letters(document.id)).map((row) => [row.sequence, row.state])).toEqual([[1, 'registrada'], [2, 'rejeitada'], [2, 'registrada']]);
    expect((await cceEvents(document.id)).map((event) => event.sequence)).toEqual([1, 2]);
  });

  it('FIX-DS-B (item 4, PEND-75): rotina carta-correcao-pendente no PostgreSQL — pendente parada é reconsultada pelo XML do evento, registrada sem reenviar e o XML guardado', async () => {
    const env = setup(companyA);
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceWithoutProtocol();
    expect((await env.correct(document.id)).letter.state).toBe('pendente');
    env.provider.xmlScript = (_reference, event) => bytes(cceEventXml({ key: document.accessKey!, protocol: cceProtocol('nfe', event?.sequence ?? 1), sequence: event?.sequence ?? 1 }));
    const scope = { tenantId: companyA.tenantId, companyId: companyA.companyId };
    const audits: string[] = [];
    const audit = async (_scope: unknown, event: { action: string }) => { audits.push(event.action); };
    const later = new FiscalCorrectionLetterService({
      backend: postgresCorrectionLetterBackend(database), providers: fakeResolver(env.provider), clock: { now: () => new Date(Date.now() + 5 * 60_000) },
      archive: new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage: env.storage, clock: { now: () => new Date() }, providers: fakeResolver(env.provider) }),
    });
    expect(await env.service.reconcilePending(scope, { audit })).toMatchObject({ processed: 0 });
    expect(await later.reconcilePending(scope, { audit })).toMatchObject({ processed: 1, concluded: 1, failed: 0 });
    expect((await letters(document.id)).map((row) => [row.sequence, row.state, row.protocol])).toEqual([[1, 'registrada', cceProtocol('nfe', 1)]]);
    expect((await cceEvents(document.id)).map((event) => [event.sequence, event.result])).toEqual([[1, 'registrado']]);
    expect(env.provider.cceCalls).toHaveLength(1);
    expect(audits).toEqual(['fiscal.cce.result', 'fiscal.file.stored']);
    const files = (await admin.query("SELECT kind FROM fiscal_document_files WHERE document_id = $1 AND kind = 'xml_evento'", [document.id])).rows;
    expect(files).toHaveLength(1);
  });

  it('CT-e: as correções (grupo, campo, valor) ficam em jsonb; o emissor recebe o registerEvent', async () => {
    const env = setup(companyA);
    const document = await env.issue('cte');
    const changes = [{ group: 'infCarga', field: 'proPred', value: 'Produto SINTETICO corrigido' }];
    const result = await env.correct(document.id, { text: 'Correção SINTETICA do produto predominante da carga', changes });
    expect(result.letter).toMatchObject({ sequence: 1, state: 'registrada', protocol: cceProtocol('cte', 1) });
    const [row] = await letters(document.id);
    expect(row.changes).toEqual(changes);
    expect(env.provider.cceCalls[0]).toMatchObject({ via: 'registerEvent', kind: 'carta_correcao' });
  });

  it('empresa B não vê nem corrige a nota da A; a RLS esconde as cartas', async () => {
    const envA = setup(companyA);
    const envB = setup(companyB);
    const document = await envA.issue('nfe');
    await envA.correct(document.id);
    const error = await envB.correct(document.id).then(() => null, (failure: { code?: string }) => failure.code);
    expect(error).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(envB.provider.cceCalls).toHaveLength(0);
    const seenByB = await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS total FROM public.fiscal_correction_letters')).rows[0].total);
    expect(seenByB).toBe(0);
    const seenByA = await asApp(companyA, async () => (await app.query('SELECT count(*)::int AS total FROM public.fiscal_correction_letters WHERE document_id = $1', [document.id])).rows[0].total);
    expect(seenByA).toBe(1);
    // INSERT de B com a nota da A: a FK composta e a política recusam.
    const insert = await pgFailure(asApp(companyB, async () => app.query(
      `INSERT INTO fiscal_correction_letters (tenant_id, company_id, document_id, sequence, correction_text, idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, 1, $4, $5, $5, 'pendente', 'teste')`, [companyB.tenantId, companyB.companyId, document.id, TEXT, 'a'.repeat(64)])));
    expect(insert).not.toBeNull();
  });

  it('gatilho do banco: só nota autorizada de NF-e/CT-e/CT-e OS; transições; prova do evento; texto imutável; DELETE e TRUNCATE recusados', async () => {
    const env = setup(companyA);
    const nfe = await env.issue('nfe');
    const nfce = await env.issue('nfce');
    env.provider.issueScript = () => rejectedOutcome();
    const rejected = (await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: companyA.establishmentId, previewHash: fakeComposer().previewHash(), idempotencyKey: `chave-e2-rejeitada-${randomUUID()}`,
    })).document;
    expect(rejected.status).toBe('rejeitada');
    const insert = (documentId: string, sequence = 1, state = 'pendente', suffix = randomUUID().replace(/-/gu, '')) => asApp(companyA, () => app.query(
      `INSERT INTO fiscal_correction_letters (tenant_id, company_id, document_id, sequence, correction_text, idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 'teste') RETURNING id::text AS id`,
      [companyA.tenantId, companyA.companyId, documentId, sequence, TEXT, (suffix + suffix).slice(0, 64), state]));
    const hint = async (promise: Promise<unknown>) => (await pgFailure(promise))?.hint;
    expect(await hint(insert(nfce.id))).toBe('DZ23_CCE_LETTER_MODEL_NOT_ALLOWED');
    expect(await hint(insert(rejected.id))).toBe('DZ23_CCE_LETTER_DOCUMENT_NOT_AUTHORIZED');
    expect((await pgFailure(insert(nfe.id, 21)))?.constraint).toBe('fiscal_correction_letters_sequence_check');
    expect((await pgFailure(insert(nfe.id, 1, 'registrada')))?.hint).toBe('DZ23_CCE_LETTER_STATE_INVALID');

    // Carta pendente de verdade (gravada e confirmada) para testar UPDATE/DELETE.
    const id = (await asApp(companyA, () => app.query(
      `INSERT INTO fiscal_correction_letters (tenant_id, company_id, document_id, sequence, correction_text, idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, 1, $4, $5, $5, 'pendente', 'teste') RETURNING id::text AS id`, [companyA.tenantId, companyA.companyId, nfe.id, TEXT, 'b'.repeat(64)]), true)).rows[0].id as string;
    const update = (sets: string, values: unknown[] = []) => asApp(companyA, () => app.query(`UPDATE fiscal_correction_letters SET ${sets} WHERE id = '${id}'`, values));
    expect((await pgFailure(update("correction_text = 'Outro texto SINTETICO qualquer'")))?.hint).toBe('DZ23_CCE_LETTER_KEY_IMMUTABLE');
    expect((await pgFailure(update("idempotency_key_hash = '" + 'c'.repeat(64) + "'")))?.hint).toBe('DZ23_CCE_LETTER_KEY_IMMUTABLE');
    // "Registrada" sem o evento `cce` na linha do tempo (ou com um evento que não existe): o gatilho recusa.
    expect((await pgFailure(update("state = 'registrada', protocol = '812345678901234', provider_sequence = 1, concluded_at = now()")))?.hint)
      .toBe('DZ23_CCE_LETTER_PROOF_MISSING');
    expect((await pgFailure(update(`state = 'registrada', protocol = '812345678901234', provider_sequence = 1, concluded_at = now(), event_id = '${randomUUID()}'`)))?.hint)
      .toBe('DZ23_CCE_LETTER_PROOF_MISSING');
    // Evento `cce` registrado de OUTRO protocolo: o gatilho recusa.
    const wrong = await asApp(companyA, async () => {
      const event = await app.query(
        `INSERT INTO fiscal_document_events (tenant_id, company_id, document_id, kind, sequence, result, protocol, actor_id, actor_kind)
         VALUES ($1, $2, $3, 'cce', 1, 'registrado', '899999999999999', 'teste', 'pessoa') RETURNING id::text AS id`, [companyA.tenantId, companyA.companyId, nfe.id]);
      return pgFailure(app.query(
        `UPDATE fiscal_correction_letters SET state = 'registrada', protocol = '812345678901234', provider_sequence = 1, concluded_at = now(), event_id = $1 WHERE id = $2`,
        [event.rows[0].id, id]));
    });
    expect(wrong?.hint).toBe('DZ23_CCE_LETTER_PROOF_MISSING');
    // Transição proibida e DELETE/TRUNCATE.
    expect((await pgFailure(update("state = 'pendente'")))?.hint).toBe('DZ23_CCE_LETTER_TRANSITION_FORBIDDEN');
    expect((await pgFailure(asApp(companyA, () => app.query(`DELETE FROM fiscal_correction_letters WHERE id = '${id}'`))))?.code).toBe('42501');
    expect((await pgFailure(admin.query('TRUNCATE public.fiscal_correction_letters')))?.code).toBeDefined();
    // Carta pendente → não enviada → pendente de novo (a mesma chave tenta de novo), e a sequência ativa é única por nota.
    await asApp(companyA, () => app.query(`UPDATE fiscal_correction_letters SET state = 'nao_enviada', concluded_at = now() WHERE id = '${id}'`), true);
    await asApp(companyA, () => app.query(`UPDATE fiscal_correction_letters SET state = 'pendente', concluded_at = NULL WHERE id = '${id}'`), true);
    expect((await pgFailure(insert(nfe.id, 1)))?.constraint).toBe('fiscal_correction_letters_active_sequence_key');
    expect((await pgFailure(insert(nfe.id, 2, 'pendente', 'b'.repeat(32))))?.constraint).toBe('fiscal_correction_letters_key_key');
    expect(await insert(nfe.id, 2)).toBeDefined();
  });
});
