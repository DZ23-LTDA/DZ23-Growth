import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalAutoIssueConsumer } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import { createAutoIssueIssuer } from '../api/src/fiscal/origins/auto-issue.issuer.js';
import { createFiscalAutoIssueJob, FISCAL_AUTO_ISSUE_JOB } from '../api/src/fiscal/origins/auto-issue.job.js';
import { inMemoryAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { postgresFiscalAutoIssueRuntime } from '../api/src/fiscal/origins/auto-issue.runtime.js';
import { AUTO_ISSUE_ACTOR, AUTO_ISSUE_PENDING_PREFIX, autoIssueKey } from '../api/src/fiscal/origins/auto-issue.types.js';
import { StandingApprovalService } from '../api/src/fiscal/origins/standing-approval.service.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { validEnv } from './helpers/env.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { NFE_RULE, NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { FiscalAuditEventInput, FiscalScope } from '../api/src/fiscal/issuance/index.js';
import type { AutoIssuePort } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import type { AutoIssueAuditEvent, AutoIssueEvent, AutoIssueScope } from '../api/src/fiscal/origins/auto-issue.types.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * F4-H2: consumidor `fiscal` do log contábil — emissão automática ao receber, SÓ onde o dono ligou, com a prévia real da C5 e
 * a emissão real da D4 (provedor falso) do harness da H1. Dados SINTETICOS.
 */
const SCOPE: FiscalScope = { tenantId: 'tenant-SINTETICO-h2', companyId: 'company-SINTETICO-h2-A' };
const OTHER: FiscalScope = { tenantId: 'tenant-SINTETICO-h2', companyId: 'company-SINTETICO-h2-B' };
const APPROVED_AT = '2026-12-20T12:00:00.000Z';

let h: SalesFiscalHarness;
let now: Date;
let auto: ReturnType<typeof inMemoryAutoIssueBackend>;
let approvals: StandingApprovalService;
let port: AutoIssuePort;
let consumer: FiscalAutoIssueConsumer;
let pendingAudits: AutoIssueAuditEvent[];
let issueAudits: FiscalAuditEventInput[];

function build(portOverride?: AutoIssuePort) {
  consumer = new FiscalAutoIssueConsumer({ backend: auto, approvals, port: portOverride ?? port, clock: { now: () => now } });
}

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  now = new Date(APPROVED_AT);
  auto = inMemoryAutoIssueBackend(() => now);
  pendingAudits = [];
  issueAudits = [];
  approvals = new StandingApprovalService({
    backend: auto,
    establishments: async (_scope, id) => (id === MATRIZ ? { id: MATRIZ, name: 'Matriz SINTETICO', cnpj: '12345678000195', active: true, headOffice: true } : null),
  });
  port = createAutoIssueIssuer({
    backend: h.fiscal, origins: h.origins, originFiscal: h.service, issuance: h.issuance, links: h.links, headOffice: h.drafts.headOffice,
    sales: {
      saleContract: async (scope, id) => {
        const sale = await h.salesRepository.get(scope, id);
        return sale ? { contractId: sale.contractId ?? null } : null;
      },
      contractBillings: async (scope, contractId) => (await h.contracts.listBillings(scope, contractId))
        .map((billing) => ({ id: billing.id, salesDocumentId: billing.salesDocumentId ?? null, status: billing.status })),
    },
  });
  build();
});

async function turnOn(scope: AutoIssueScope = { trigger: 'ao_receber', models: ['nfe', 'nfse'] }) {
  now = new Date(APPROVED_AT);
  const preview = await approvals.preview(SCOPE, MATRIZ, scope);
  const result = await approvals.enable({ scope: SCOPE, actorId: 'user-dono', audit: async () => undefined }, MATRIZ,
    { ...scope, previewHash: preview.previewHash, confirm: true, idempotencyKey: `chave-ligar-h2-${randomUUID()}` });
  return result.settings.approval!.id;
}

/** Título do financeiro da venda e o evento contábil da baixa (o que a F3 grava na mesma transação). */
function settle(saleId: string, options: { type?: AutoIssueEvent['type']; at?: string; origin?: string; scope?: FiscalScope } = {}): AutoIssueEvent {
  const scope = options.scope ?? SCOPE;
  const financeDocumentId = randomUUID();
  auto.memory.financeDocuments.push({ id: financeDocumentId, origin: options.origin ?? 'venda', originRef: saleId, ...scope });
  return auto.memory.pushEvent(scope, { id: randomUUID(), type: options.type ?? 'finance.settlement.created', financeDocumentId, recordedAt: options.at ?? '2026-12-20T12:30:00.000Z' });
}

async function run(scope: FiscalScope = SCOPE, at = '2026-12-20T13:00:00.000Z') {
  now = new Date(at);
  return consumer.run(scope, {
    audit: async (_scope, event) => { pendingAudits.push(event); },
    issueAudit: async (event) => { issueAudits.push(event); },
  });
}

const twoProducts = () => h.sale([
  { itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 },
  { itemId: h.cadeira.id, quantity: '2', unitPriceCents: 25000 },
], { ruleId: NFE_RULE });

async function documentsOf(saleId: string) {
  const { rows } = await h.fiscal.transaction(SCOPE, (tx) => h.fiscal.repository.list(tx, SCOPE, { limit: 100 }));
  return rows.filter((row) => row.origin.kind === 'venda' && row.origin.id === saleId);
}

describe('F4-H2: emissão automática ao receber (consumidor do outbox)', () => {
  it('desligada não emite (e ligar depois não emite o histórico)', async () => {
    const sale = await twoProducts();
    settle(sale.id, { at: '2026-12-20T11:30:00.000Z' });
    const off = await run();
    expect(off).toMatchObject({ processed: 0, issued: 0, pendings: 0, blocked: false });
    expect(auto.memory.cursorOf(SCOPE)).toBe('1');
    expect(await documentsOf(sale.id)).toEqual([]);

    // Recebimento gravado antes de ligar: nada sai, mesmo relendo do começo.
    await turnOn();
    auto.memory.cursors.clear();
    const after = await run();
    expect(after).toMatchObject({ processed: 1, issued: 0, pendings: 0 });
    expect(h.provider.issued).toHaveLength(0);
  });

  it('cada nota automática grava o standingApprovalId e sai pela trilha do sistema', async () => {
    const approvalId = await turnOn();
    const sale = await twoProducts();
    const event = settle(sale.id);
    const report = await run();
    expect(report).toMatchObject({ processed: 1, issued: 1, pendings: 0, blocked: false, cursor: event.seq });
    const [document] = await documentsOf(sale.id);
    expect(document).toMatchObject({ type: 'nfe', status: 'autorizada', standingApprovalId: approvalId, establishmentId: MATRIZ, createdBy: AUTO_ISSUE_ACTOR });
    expect(document!.issueIdempotencyKeyHash).toBeDefined();
    expect(issueAudits.map((entry) => entry.action)).toEqual(['fiscal.issue.reserve', 'fiscal.issue.result']);
    // Vínculo nota ↔ venda ↔ parcelas, como na emissão manual.
    expect(h.links.rows).toEqual([expect.objectContaining({ fiscalDocumentId: document!.id, originKind: 'venda', salesDocumentId: sale.id })]);
  });

  it('evento consumido duas vezes emite uma nota (mesma chave auto:<evento>)', async () => {
    await turnOn();
    const sale = await twoProducts();
    const event = settle(sale.id);
    await run();
    auto.memory.cursors.clear();
    const again = await run();
    expect(again).toMatchObject({ processed: 1, issued: 0, pendings: 0 });
    expect(h.provider.issued).toHaveLength(1);
    expect(await documentsOf(sale.id)).toHaveLength(1);
    expect(await port.findByKey(SCOPE, autoIssueKey(event.id, 'produto'))).toMatchObject({ status: 'autorizada' });
    // Segunda baixa da mesma venda (outra parcela): a nota viva já existe, nada sai.
    settle(sale.id, { at: '2026-12-20T12:40:00.000Z' });
    expect(await run()).toMatchObject({ processed: 1, issued: 0 });
    expect(h.provider.issued).toHaveLength(1);
  });

  it('lacuna vira pendência e o cursor avança (sem emitir; repetir não duplica)', async () => {
    await turnOn();
    const sale = await h.sale([{ itemId: h.semNcm.id, quantity: '1', unitPriceCents: 5000 }], { ruleId: NFE_RULE });
    const event = settle(sale.id);
    const report = await run();
    expect(report).toMatchObject({ processed: 1, issued: 0, pendings: 1, blocked: false, cursor: event.seq });
    expect(h.provider.issued).toHaveLength(0);
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { limit: 10 });
    expect(pending).toMatchObject({ kind: 'nao_emitida', status: 'aberta', reasonCode: 'FISCAL_ORIGIN_INCOMPLETE', originKind: 'venda', originId: sale.id,
      salesDocumentId: sale.id, eventId: event.id, establishmentId: MATRIZ });
    expect(pending!.message.startsWith(AUTO_ISSUE_PENDING_PREFIX)).toBe(true);
    expect(pending!.message).toContain('Luminária SINTETICO');
    expect(pendingAudits.map((entry) => entry.action)).toEqual(['fiscal.auto_issue.pending']);
    auto.memory.cursors.clear();
    await run();
    expect(auto.memory.pendings).toHaveLength(1);
  });

  it('FIX-O8: configuração ligada só numa filial (gravada antes da trava) não some em silêncio: vira pendência visível', async () => {
    const FILIAL = '0c5a0000-0000-4000-8000-0000000000f8';
    auto.memory.settings.push({ ...SCOPE, establishmentId: FILIAL, enabled: true, trigger: 'ao_receber', models: ['nfe'], standingApprovalId: randomUUID(),
      previewHash: 'a'.repeat(64), enabledBy: 'user-dono', enabledAt: '2026-12-19T12:00:00.000Z', rowVersion: 0, updatedBy: 'user-dono',
      updatedAt: '2026-12-19T12:00:00.000Z' });
    const sale = await twoProducts();
    const event = settle(sale.id);
    const report = await run();
    expect(report).toMatchObject({ processed: 1, issued: 0, pendings: 1, blocked: false, cursor: event.seq });
    expect(h.provider.issued).toHaveLength(0);
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { limit: 10 });
    expect(pending).toMatchObject({ kind: 'nao_emitida', status: 'aberta', reasonCode: 'AUTO_ISSUE_HEAD_OFFICE_ONLY', establishmentId: FILIAL, eventId: event.id });
    // FIX-O9 (item 3): a pendência da filial aponta a operação (origem e venda) para a pessoa emitir à mão.
    expect(pending).toMatchObject({ originKind: 'venda', originId: sale.id, salesDocumentId: sale.id });
    expect(pending!.message.startsWith(AUTO_ISSUE_PENDING_PREFIX)).toBe(true);
    expect(pending!.message).toMatch(/matriz/u);
    // Gatilho diferente do configurado na filial: nada a avisar.
    settle(sale.id, { type: 'finance.document.created', at: '2026-12-20T12:40:00.000Z' });
    expect(await run()).toMatchObject({ processed: 1, pendings: 0 });
  });

  it('estorno da baixa cria pendência e não cancela', async () => {
    await turnOn();
    const sale = await twoProducts();
    settle(sale.id);
    await run();
    const [document] = await documentsOf(sale.id);
    settle(sale.id, { type: 'finance.settlement.reversed', at: '2026-12-20T12:50:00.000Z' });
    const report = await run();
    expect(report).toMatchObject({ processed: 1, issued: 0, pendings: 1 });
    expect(h.provider.cancelled).toEqual([]);
    expect((await documentsOf(sale.id))[0]).toMatchObject({ id: document!.id, status: 'autorizada' });
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { limit: 10 });
    expect(pending).toMatchObject({ kind: 'estorno_avaliar', fiscalDocumentId: document!.id, reasonCode: 'AUTO_ISSUE_SETTLEMENT_REVERSED' });
    expect(pending!.message).toMatch(/avalie cancelar a nota ou emitir a devolução/u);
    expect(pendingAudits.map((entry) => entry.action)).toEqual(['fiscal.auto_issue.reversal_pending']);
  });

  it('mudar o escopo pede nova autorização: configuração que não confere com a autorização não emite', async () => {
    await turnOn({ trigger: 'ao_receber', models: ['nfe'] });
    auto.memory.settings[0]!.models = ['nfe', 'nfse'];
    const sale = await twoProducts();
    settle(sale.id);
    const report = await run();
    expect(report).toMatchObject({ processed: 1, issued: 0, pendings: 1 });
    expect(h.provider.issued).toHaveLength(0);
    expect(auto.memory.pendings[0]).toMatchObject({ reasonCode: 'AUTO_ISSUE_APPROVAL_MISMATCH' });
  });

  it('"pode ter saído" não avança o cursor e a próxima rodada não reenvia', async () => {
    await turnOn();
    h.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    const sale = await twoProducts();
    settle(sale.id);
    const first = await run();
    expect(first).toMatchObject({ processed: 0, issued: 1, blocked: true, cursor: '0' });
    expect((await documentsOf(sale.id))[0]).toMatchObject({ status: 'situacao_incerta' });
    const second = await run();
    expect(second).toMatchObject({ processed: 0, issued: 0, blocked: true, cursor: '0' });
    expect(h.provider.issued).toHaveLength(1);
  });

  it('recusa do emissor vira pendência com o motivo', async () => {
    await turnOn();
    h.provider.issueScript = () => ({ status: 'rejeitada', providerStatus: 'rejeitado', httpStatus: 200, authority: 'simulador', environment: 'simulacao',
      raw: { marca: 'SINTETICO' }, rejection: { code: '539', message: 'Duplicidade SINTETICO' } });
    const sale = await twoProducts();
    settle(sale.id);
    const report = await run();
    expect(report).toMatchObject({ processed: 1, issued: 1, pendings: 1, blocked: false });
    expect(auto.memory.pendings[0]).toMatchObject({ reasonCode: 'AUTO_ISSUE_PROVIDER_REFUSED' });
    expect(auto.memory.pendings[0]!.message).toContain('Duplicidade SINTETICO');
  });

  it('regra da empresa ainda não validada pelo contador não emite: vira pendência (os avisos gerais do cálculo não impedem)', async () => {
    await turnOn();
    const sale = await twoProducts();
    // O cálculo real desta venda traz o aviso geral do PIS/COFINS (PEND-65) e, mesmo assim, a nota sai.
    const ctx = { ...SCOPE, actorId: AUTO_ISSUE_ACTOR, actorKind: 'sistema' as const, ownOnly: false, audit: async () => undefined };
    const real = await port.preview(ctx, { kind: 'venda', id: sale.id }, { type: 'nfe', establishmentId: MATRIZ });
    expect(real.warnings.join(' ')).toMatch(/PEND-65/u);
    expect(real.unvalidatedRules).toEqual([]);
    build({ ...port, preview: async (context, origin, input) => ({ ...(await port.preview(context, origin, input)), unvalidatedRules: ['ICMS interno SINTETICO'] }) });
    settle(sale.id);
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 1 });
    expect(h.provider.issued).toHaveLength(0);
    expect(auto.memory.pendings[0]).toMatchObject({ reasonCode: 'AUTO_ISSUE_RULES_NOT_VALIDATED' });
    expect(auto.memory.pendings[0]!.message).toContain('ICMS interno SINTETICO');
  });

  it('gatilho "ao confirmar a venda" emite na criação do título e ignora a baixa', async () => {
    await turnOn({ trigger: 'ao_confirmar_venda', models: ['nfe'] });
    const sale = await twoProducts();
    settle(sale.id);
    expect(await run()).toMatchObject({ processed: 1, issued: 0 });
    settle(sale.id, { type: 'finance.document.created', at: '2026-12-20T12:35:00.000Z' });
    expect(await run()).toMatchObject({ processed: 1, issued: 1 });
    expect(await documentsOf(sale.id)).toHaveLength(1);
  });

  it('ciclo do contrato: o recebimento do título do contrato emite a NFS-e da competência', async () => {
    await turnOn({ trigger: 'ao_receber', models: ['nfe', 'nfse'] });
    const cycle = await h.contractCycle('2026-11');
    settle(cycle.sale.id, { origin: 'contrato' });
    expect(await run()).toMatchObject({ processed: 1, issued: 1, pendings: 0 });
    const { rows } = await h.fiscal.transaction(SCOPE, (tx) => h.fiscal.repository.list(tx, SCOPE, { limit: 100 }));
    expect(rows).toEqual([expect.objectContaining({ type: 'nfse', status: 'autorizada', origin: { kind: 'contrato_ciclo', id: `${cycle.contract.id}:${cycle.billing.id}` } })]);
    expect(NFSE_RULE).toBeDefined();
  });

  it('cursor por empresa: a empresa B não consome evento da A', async () => {
    await turnOn();
    const sale = await twoProducts();
    settle(sale.id);
    const other = await run(OTHER);
    expect(other).toMatchObject({ processed: 0, issued: 0 });
    expect(auto.memory.cursorOf(OTHER)).toBe('0');
    expect(auto.memory.cursorOf(SCOPE)).toBe('0');
    expect(await run()).toMatchObject({ processed: 1, issued: 1 });
  });

  it('evento ainda na folga (gravado há menos de 2 min) espera a próxima rodada', async () => {
    await turnOn();
    const sale = await twoProducts();
    settle(sale.id, { at: '2026-12-20T12:59:30.000Z' });
    expect(await run()).toMatchObject({ processed: 0, issued: 0 });
    expect(await run(SCOPE, '2026-12-20T13:05:00.000Z')).toMatchObject({ processed: 1, issued: 1 });
  });

  it('rotina emissao-automatica do worker: sem as peças ligadas não faz nada; com elas, roda o consumidor da empresa da rodada', async () => {
    const job = createFiscalAutoIssueJob(async () => null);
    expect(job.name).toBe(FISCAL_AUTO_ISSUE_JOB);
    expect(job.name).toBe('emissao-automatica');
    expect(job.everyMs).toBe(2 * 60_000);
    await expect(job.run({ scope: SCOPE } as Parameters<typeof job.run>[0])).resolves.toEqual({ processed: 0, failed: 0 });

    await turnOn();
    const sale = await twoProducts();
    settle(sale.id);
    now = new Date('2026-12-20T13:00:00.000Z');
    const wired = createFiscalAutoIssueJob(async () => ({ consumer, audit: async () => undefined, issueAudit: async () => undefined }));
    await expect(wired.run({ scope: SCOPE } as Parameters<typeof wired.run>[0])).resolves.toEqual({ processed: 1, failed: 0 });
    expect(h.provider.issued).toHaveLength(1);
  });

  it('o runtime do worker monta as peças da emissão sem o Fastify (banco, prévia, cota, cofre, guarda do certificado)', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const database = new DatabaseService(config);
    const runtime = postgresFiscalAutoIssueRuntime({
      now: new Date(APPROVED_AT), scope: SCOPE, timeZone: 'America/Sao_Paulo', today: '2026-12-20', database,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    } as Parameters<typeof postgresFiscalAutoIssueRuntime>[0], { config, providers: h.providers });
    expect(typeof runtime.consumer.run).toBe('function');
    expect(typeof runtime.audit).toBe('function');
    expect(typeof runtime.issueAudit).toBe('function');
    await database.shutdown();
  });
});
