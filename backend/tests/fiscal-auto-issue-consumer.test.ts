import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { eventConsumerState } from '../api/src/accounting-events/event-cursor.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalAutoIssueConsumer } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import { createAutoIssueIssuer } from '../api/src/fiscal/origins/auto-issue.issuer.js';
import { createFiscalAutoIssueJob, FISCAL_AUTO_ISSUE_JOB } from '../api/src/fiscal/origins/auto-issue.job.js';
import { AutoIssuePendingsService } from '../api/src/fiscal/origins/auto-issue.pendings.js';
import { inMemoryAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { postgresFiscalAutoIssueRuntime } from '../api/src/fiscal/origins/auto-issue.runtime.js';
import { AUTO_ISSUE_ACTOR, AUTO_ISSUE_PENDING_PREFIX, autoIssueKey } from '../api/src/fiscal/origins/auto-issue.types.js';
import { StandingApprovalService } from '../api/src/fiscal/origins/standing-approval.service.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { validEnv } from './helpers/env.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { rejectedOutcome } from './helpers/fiscal-issuance-fakes.js';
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
function settle(saleId: string, options: { type?: AutoIssueEvent['type']; at?: string; origin?: string; scope?: FiscalScope; open?: boolean } = {}): AutoIssueEvent {
  const scope = options.scope ?? SCOPE;
  const financeDocumentId = randomUUID();
  auto.memory.financeDocuments.push({ id: financeDocumentId, origin: options.origin ?? 'venda', originRef: saleId, ...scope });
  return auto.memory.pushEvent(scope, { id: randomUUID(), type: options.type ?? 'finance.settlement.created', financeDocumentId,
    recordedAt: options.at ?? '2026-12-20T12:30:00.000Z' }, { open: options.open ?? false });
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

  it('atraso: só com a emissão ligada, só do que foi gravado depois de ligar, e some quando a rotina lê', async () => {
    const pendings = new AutoIssuePendingsService(auto);
    const at = (iso: string) => pendings.delayedSince(SCOPE, new Date(iso));
    const sale = await twoProducts();
    settle(sale.id, { at: '2026-12-20T11:30:00.000Z' });
    expect(await at('2026-12-20T20:00:00.000Z')).toBeNull();
    await turnOn();
    expect(await at('2026-12-20T20:00:00.000Z')).toBeNull();
    settle(sale.id, { at: '2026-12-20T12:30:00.000Z' });
    expect(await at('2026-12-20T12:59:00.000Z')).toBeNull();
    expect(await at('2026-12-20T13:01:00.000Z')).toBe('2026-12-20T12:30:00.000Z');
    expect(await pendings.delayedSince({ tenantId: randomUUID(), companyId: SCOPE.companyId }, new Date('2026-12-20T13:01:00.000Z'))).toBeNull();
    await run();
    expect(await at('2026-12-20T20:00:00.000Z')).toBeNull();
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

  it('regra da empresa ainda não validada pelo contador não emite: vira pendência (regra validada emite)', async () => {
    await turnOn();
    const sale = await twoProducts();
    const ctx = { ...SCOPE, actorId: AUTO_ISSUE_ACTOR, actorKind: 'sistema' as const, ownOnly: false, audit: async () => undefined };
    const real = await port.preview(ctx, { kind: 'venda', id: sale.id }, { type: 'nfe', establishmentId: MATRIZ });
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

  it('evento na folga segura os de seq maior, mesmo os que já saíram dela: os dois são lidos depois, em ordem', async () => {
    await turnOn();
    const [recent, older] = [await twoProducts(), await twoProducts()];
    // `recordedAt` é o início da transação: a do seq 2 começou antes da que gravou o seq 1.
    settle(recent.id, { at: '2026-12-20T12:59:30.000Z' });
    const last = settle(older.id, { at: '2026-12-20T12:57:00.000Z' });
    expect(await run()).toMatchObject({ processed: 0, issued: 0, cursor: '0' });
    expect(await run(SCOPE, '2026-12-20T13:05:00.000Z')).toMatchObject({ processed: 2, issued: 2, cursor: last.seq });
    expect(await documentsOf(recent.id)).toHaveLength(1);
    expect(await documentsOf(older.id)).toHaveLength(1);
  });

  it('desligada, o cursor também para antes do evento na folga', async () => {
    const sale = await twoProducts();
    const first = settle(sale.id, { at: '2026-12-20T12:50:00.000Z' });
    settle(sale.id, { at: '2026-12-20T12:59:30.000Z' });
    const last = settle(sale.id, { at: '2026-12-20T12:57:00.000Z' });
    expect(await run()).toMatchObject({ processed: 0, cursor: first.seq });
    expect(await run(SCOPE, '2026-12-20T13:05:00.000Z')).toMatchObject({ processed: 0, cursor: last.seq });
  });

  it('a lista não passa do limite provado: evento confirmado acima dele espera o de seq menor ainda aberto', async () => {
    await turnOn();
    const [one, two, three] = [await twoProducts(), await twoProducts(), await twoProducts()];
    const elsewhere = settle(randomUUID(), { scope: OTHER, open: true });
    const first = settle(one.id);
    // A escrita aberta de outra empresa deixa a marca no seq 2.
    expect(await run()).toMatchObject({ processed: 0, cursor: '0' });
    const open = settle(two.id, { open: true });
    const last = settle(three.id);
    auto.memory.commitEvent(elsewhere.seq);
    expect(await run()).toMatchObject({ processed: 1, issued: 1, cursor: first.seq });
    auto.memory.commitEvent(open.seq);
    await run();
    expect(auto.memory.cursorOf(SCOPE)).toBe(last.seq);
    expect(await documentsOf(two.id)).toHaveLength(1);
    expect(await documentsOf(three.id)).toHaveLength(1);
  });

  it('FIX-O16 (M-3): evento de seq menor confirmado DEPOIS que um seq maior já foi lido é consumido (o cursor não pula)', async () => {
    await turnOn();
    const slow = await twoProducts();
    const fast = await twoProducts();
    // Transação longa da F3: o seq 1 já existe, mas só confirma depois (gravado bem antes da folga de 2 min).
    const late = settle(slow.id, { at: '2026-12-20T12:30:00.000Z', open: true });
    const early = settle(fast.id, { at: '2026-12-20T12:31:00.000Z' });
    const first = await run();
    // Enquanto a transação do seq 1 está aberta, o cursor não passa dele.
    expect(first).toMatchObject({ processed: 0, issued: 0, cursor: '0' });
    expect(auto.memory.cursorOf(SCOPE)).toBe('0');
    // Outra transação começa depois da 1ª rodada (não segura o que já estava marcado).
    const later = await twoProducts();
    const third = settle(later.id, { at: '2026-12-20T12:59:00.000Z', open: true });
    auto.memory.commitEvent(late.seq);
    const second = await run(SCOPE, '2026-12-20T13:02:00.000Z');
    expect(second).toMatchObject({ processed: 2, issued: 2, cursor: early.seq });
    expect(await documentsOf(slow.id)).toHaveLength(1);
    expect(await documentsOf(fast.id)).toHaveLength(1);
    auto.memory.commitEvent(third.seq);
    expect(await run(SCOPE, '2026-12-20T13:04:00.000Z')).toMatchObject({ processed: 1, issued: 1, cursor: third.seq });
    expect(await documentsOf(later.id)).toHaveLength(1);
  });

  it('FIX-O16 (M-3): erro inesperado num evento não trava os demais e vira pendência visível ao dono (sem a mensagem crua)', async () => {
    await turnOn();
    const broken = await twoProducts();
    const fine = await twoProducts();
    build({ ...port, groups: async (context, origin) => {
      if (origin.id === broken.id) throw new Error('falha SINTETICO com detalhe interno que não vai para a tela');
      return port.groups(context, origin);
    } });
    const bad = settle(broken.id);
    const good = settle(fine.id, { at: '2026-12-20T12:31:00.000Z' });
    const reports = [];
    for (const at of ['2026-12-20T13:00:00.000Z', '2026-12-20T13:02:00.000Z', '2026-12-20T13:04:00.000Z']) reports.push(await run(SCOPE, at));
    // Tenta de novo algumas rodadas (falha passageira se resolve sozinha); depois segue para os próximos.
    expect(reports.map((report) => report.failed)).toEqual([1, 1, 1]);
    expect(reports[2]).toMatchObject({ processed: 2, issued: 1, pendings: 1, cursor: good.seq });
    expect(await documentsOf(fine.id)).toHaveLength(1);
    expect(await documentsOf(broken.id)).toEqual([]);
    const pendings = await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', limit: 10 });
    expect(pendings).toEqual([expect.objectContaining({ kind: 'nao_emitida', reasonCode: 'AUTO_ISSUE_UNEXPECTED_ERROR', eventId: bad.id,
      originKind: 'venda', originId: broken.id, salesDocumentId: broken.id })]);
    expect(pendings[0]!.message.startsWith(AUTO_ISSUE_PENDING_PREFIX)).toBe(true);
    expect(pendings[0]!.message).not.toContain('detalhe interno');
    // O sino de avisos fiscais conta a pendência.
    expect(await auto.repository.countOpenPendings(undefined, SCOPE, MATRIZ)).toBe(1);
    expect(pendingAudits.map((entry) => entry.action)).toEqual(['fiscal.auto_issue.pending']);
  });

  it('FIX-O18 (R4): a pendência de erro sai mesmo sem a matriz e sem a operação — e cada leitura que falhou vira aviso só com o código', async () => {
    await turnOn();
    const sale = await twoProducts();
    const logs: Array<{ context: Record<string, unknown>; message: string }> = [];
    const secret = 'detalhe interno SINTETICO que não vai para o log';
    consumer = new FiscalAutoIssueConsumer({
      backend: auto, approvals, clock: { now: () => now }, logger: { error: (context, message) => { logs.push({ context, message }); } },
      port: {
        ...port,
        groups: async () => { throw new Error(secret); },
        headOffice: async () => { throw Object.assign(new Error(secret), { code: 'ESTABLISHMENT_UNAVAILABLE' }); },
        resolveOrigin: async () => { throw new Error(secret); },
      },
    });
    settle(sale.id);
    for (const at of ['2026-12-20T13:00:00.000Z', '2026-12-20T13:02:00.000Z', '2026-12-20T13:04:00.000Z']) await run(SCOPE, at);
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', limit: 10 });
    expect(pending).toMatchObject({ reasonCode: 'AUTO_ISSUE_UNEXPECTED_ERROR', establishmentId: null, originId: null });
    expect(logs.find((entry) => entry.context.event === 'fiscal.auto_issue.pending_head_office_unavailable')?.context).toMatchObject({ code: 'ESTABLISHMENT_UNAVAILABLE' });
    expect(logs.find((entry) => entry.context.event === 'fiscal.auto_issue.pending_origin_unavailable')?.context).toMatchObject({ code: 'Error' });
    expect(JSON.stringify(logs)).not.toContain('detalhe interno');
  });

  it('FIX-O18 (S1): erro passageiro do banco (deadlock 40P01) não conta rodada: 5 rodadas sem pendência, o cursor espera; depois emite', async () => {
    await turnOn();
    const sale = await twoProducts();
    let transient = true;
    build({ ...port, groups: async (context, origin) => {
      if (transient) throw Object.assign(new Error('deadlock SINTETICO'), { code: '40P01' });
      return port.groups(context, origin);
    } });
    const event = settle(sale.id);
    const ats = ['13:00', '13:02', '13:04', '13:06', '13:08'].map((at) => `2026-12-20T${at}:00.000Z`);
    for (const at of ats) expect(await run(SCOPE, at)).toMatchObject({ processed: 0, failed: 1, pendings: 0, blocked: true, cursor: '0' });
    expect(auto.memory.pendings).toEqual([]);
    transient = false;
    expect(await run(SCOPE, '2026-12-20T13:10:00.000Z')).toMatchObject({ processed: 1, issued: 1, pendings: 0, cursor: event.seq });
  });

  it('FIX-O19 (T2): 57014 em 30 rodadas seguidas espera; na 31ª vira a pendência de erro inesperado (com o código) e o cursor segue', async () => {
    await turnOn();
    const sale = await twoProducts();
    const logs: Array<{ context: Record<string, unknown>; message: string }> = [];
    consumer = new FiscalAutoIssueConsumer({
      backend: auto, approvals, clock: { now: () => now }, logger: { error: (context, message) => { logs.push({ context, message }); } },
      port: { ...port, groups: async () => { throw Object.assign(new Error('canceling statement due to statement timeout (SINTETICO)'), { code: '57014' }); } },
    });
    const event = settle(sale.id);
    const minute = (n: number) => new Date(Date.parse('2026-12-20T13:00:00.000Z') + n * 120_000).toISOString();
    for (let round = 0; round < 30; round += 1) expect(await run(SCOPE, minute(round))).toMatchObject({ processed: 0, pendings: 0, blocked: true, cursor: '0' });
    expect(auto.memory.pendings).toEqual([]);
    expect(await run(SCOPE, minute(30))).toMatchObject({ processed: 1, pendings: 1, cursor: event.seq });
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', limit: 10 });
    expect(pending).toMatchObject({ reasonCode: 'AUTO_ISSUE_UNEXPECTED_ERROR', eventId: event.id });
    expect(pending!.message).toContain('código 57014');
    expect(logs.filter((entry) => entry.context.event === 'fiscal.auto_issue.transient_exhausted'))
      .toEqual([expect.objectContaining({ context: expect.objectContaining({ eventSeq: event.seq, code: '57014', rounds: 31 }) })]);
  });

  it('FIX-O19 (T2): rodadas passageiras e depois sucesso zeram o contador do evento; um 40P01 isolado não conta tentativa', async () => {
    await turnOn();
    const sale = await twoProducts();
    let calls = 0;
    build({ ...port, groups: async (context, origin) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('deadlock SINTETICO'), { code: '40P01' });
      if (calls <= 3) throw new Error('falha comum SINTETICO');
      return port.groups(context, origin);
    } });
    const event = settle(sale.id);
    // 40P01 (não conta) + 2 falhas comuns (tentativas 1 e 2): nenhuma pendência; a 4ª rodada emite.
    for (const at of ['13:00', '13:02', '13:04']) expect(await run(SCOPE, `2026-12-20T${at}:00.000Z`)).toMatchObject({ pendings: 0, blocked: true });
    expect(await run(SCOPE, '2026-12-20T13:06:00.000Z')).toMatchObject({ processed: 1, issued: 1, pendings: 0, cursor: event.seq });
    const { transient, failures } = eventConsumerState(auto.repository);
    expect(transient.size).toBe(0);
    expect(failures.size).toBe(0);
  });

  it.each(['FISCAL_PREVIEW_STALE', 'FISCAL_DOCUMENT_CONCURRENT_UPDATE'])('FIX-O21 (V2): %s repetido conta rodada (log, falha na saúde) e na 3ª vira a pendência de erro inesperado; o cursor anda', async (code) => {
    await turnOn();
    const sale = await twoProducts();
    const logs: Array<{ context: Record<string, unknown>; message: string }> = [];
    consumer = new FiscalAutoIssueConsumer({
      backend: auto, approvals, clock: { now: () => now }, logger: { error: (context, message) => { logs.push({ context, message }); } },
      port: { ...port, issue: async () => { throw Object.assign(new Error('a operação mudou (SINTETICO)'), { code, statusCode: 409 }); } },
    });
    const event = settle(sale.id);
    const reports = [];
    for (const at of ['13:00', '13:02', '13:04']) reports.push(await run(SCOPE, `2026-12-20T${at}:00.000Z`));
    expect(reports.map((report) => ({ failed: report.failed, blocked: report.blocked, pendings: report.pendings }))).toEqual([
      { failed: 1, blocked: true, pendings: 0 }, { failed: 1, blocked: true, pendings: 0 }, { failed: 1, blocked: false, pendings: 1 },
    ]);
    expect(reports[2]!.cursor).toBe(event.seq);
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', limit: 10 });
    expect(pending).toMatchObject({ reasonCode: 'AUTO_ISSUE_UNEXPECTED_ERROR', eventId: event.id });
    expect(pending!.message).toContain(`código ${code}`);
    // FIX-O22 (P4): o texto diz o que houve (a operação mudou ou outra gravação andou junto) e manda conferir antes de emitir à mão.
    expect(pending!.message).toContain('a operação mudou ou outra gravação andou junto');
    expect(pending!.message).not.toContain('erro inesperado');
    expect(pending!.message).toContain('Confira em Notas fiscais se a nota desta operação já saiu antes de emitir à mão');
    expect(logs.filter((entry) => entry.context.event === 'fiscal.auto_issue.failed').map((entry) => entry.context.code)).toEqual([code, code]);
    // A rotina fica com falha na saúde enquanto o cursor espera por ele.
    const job = createFiscalAutoIssueJob(async () => ({ consumer: { run: async () => reports[0]! }, audit: async () => undefined, issueAudit: async () => undefined }));
    await expect(job.run({ scope: SCOPE } as unknown as Parameters<typeof job.run>[0])).rejects.toMatchObject({ code: 'FISCAL_AUTO_ISSUE_RETRYING' });
  });

  it('FIX-O21 (Q1): evento 1 desiste (pendência) e evento 2 para em nota "processando" na mesma rodada → a rotina NÃO falha e devolve o processado', async () => {
    await turnOn();
    const broken = await twoProducts();
    const pending = await twoProducts();
    build({ ...port,
      groups: async (context, origin) => {
        if (origin.id === broken.id) throw new Error('falha SINTETICO');
        return port.groups(context, origin);
      },
      issue: async (context, origin, input) => ({ ...(await port.issue(context, origin, input)), status: 'processando' as const }),
    });
    const bad = settle(broken.id);
    settle(pending.id, { at: '2026-12-20T12:31:00.000Z' });
    for (const at of ['13:00', '13:02']) expect(await run(SCOPE, `2026-12-20T${at}:00.000Z`)).toMatchObject({ stoppedByError: true, cursor: '0' });
    const third = await run(SCOPE, '2026-12-20T13:04:00.000Z');
    expect(third).toMatchObject({ processed: 1, pendings: 1, failed: 1, blocked: true, stoppedByError: false, cursor: bad.seq });
    const job = createFiscalAutoIssueJob(async () => ({ consumer: { run: async () => third }, audit: async () => undefined, issueAudit: async () => undefined }));
    expect(await job.run({ scope: SCOPE } as unknown as Parameters<typeof job.run>[0])).toEqual({ processed: 1, failed: 1 });
  });

  it('FIX-O21 (V2): FISCAL_PREVIEW_STALE uma vez e depois sucesso → emite e o contador do evento zera', async () => {
    await turnOn();
    const sale = await twoProducts();
    let calls = 0;
    build({ ...port, issue: async (context, origin, input) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('a operação mudou (SINTETICO)'), { code: 'FISCAL_PREVIEW_STALE', statusCode: 409 });
      return port.issue(context, origin, input);
    } });
    const event = settle(sale.id);
    expect(await run(SCOPE, '2026-12-20T13:00:00.000Z')).toMatchObject({ failed: 1, blocked: true, cursor: '0' });
    expect(await run(SCOPE, '2026-12-20T13:02:00.000Z')).toMatchObject({ processed: 1, issued: 1, pendings: 0, failed: 0, cursor: event.seq });
    expect(eventConsumerState(auto.repository).failures.size).toBe(0);
  });

  it('FIX-O19 (T8): o código do erro embrulhado (causa do Drizzle) vai para a pendência de erro inesperado', async () => {
    await turnOn();
    const sale = await twoProducts();
    build({ ...port, groups: async () => { throw Object.assign(new Error('Failed query SINTETICO'), { cause: Object.assign(new Error('division by zero'), { code: '22012' }) }); } });
    settle(sale.id);
    for (const at of ['13:00', '13:02', '13:04']) await run(SCOPE, `2026-12-20T${at}:00.000Z`);
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', limit: 10 });
    expect(pending!.message).toContain('código 22012');
  });

  it('FIX-O18 (S1): a rotina emissao-automatica fica com falha na saúde enquanto o cursor espera por erro (passageiro ou ainda tentando)', async () => {
    // FIX-O21 (Q1): a falha de saúde segue o campo próprio `stoppedByError` (o cursor parou POR ERRO), não a soma `failed`.
    const stub = (report: { processed: number; failed: number; blocked: boolean; stoppedByError: boolean }) => createFiscalAutoIssueJob(async () => ({
      consumer: { run: async () => ({ ...report, issued: 0, pendings: 0, cursor: '0' }) }, audit: async () => undefined, issueAudit: async () => undefined,
    }));
    const ctx = { scope: SCOPE } as unknown as Parameters<ReturnType<typeof createFiscalAutoIssueJob>['run']>[0];
    expect(await stub({ processed: 2, failed: 0, blocked: false, stoppedByError: false }).run(ctx)).toEqual({ processed: 2, failed: 0 });
    expect(await stub({ processed: 1, failed: 0, blocked: true, stoppedByError: false }).run(ctx)).toEqual({ processed: 1, failed: 0 });
    await expect(stub({ processed: 0, failed: 1, blocked: true, stoppedByError: true }).run(ctx)).rejects.toMatchObject({ code: 'FISCAL_AUTO_ISSUE_RETRYING' });
  });

  it('FIX-O18 (R5): a lista e a contagem por estabelecimento incluem a pendência SEM estabelecimento (como o sino)', async () => {
    await turnOn();
    const sale = await twoProducts();
    build({ ...port, groups: async () => { throw new Error('falha SINTETICO'); }, headOffice: async () => { throw new Error('sem matriz SINTETICO'); } });
    settle(sale.id);
    for (const at of ['2026-12-20T13:00:00.000Z', '2026-12-20T13:02:00.000Z', '2026-12-20T13:04:00.000Z']) await run(SCOPE, at);
    expect(await auto.repository.countOpenPendings(undefined, SCOPE, MATRIZ)).toBe(1);
    expect(await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', establishmentId: MATRIZ, limit: 10 })).toHaveLength(1);
    expect(await auto.repository.countPendings(undefined, SCOPE, { status: 'aberta', establishmentId: MATRIZ })).toBe(1);
  });

  it('FIX-O16 (M-3): falha passageira não vira pendência — a rodada seguinte emite', async () => {
    await turnOn();
    const sale = await twoProducts();
    let calls = 0;
    build({ ...port, groups: async (context, origin) => {
      calls += 1;
      if (calls === 1) throw new Error('conexão SINTETICO caiu');
      return port.groups(context, origin);
    } });
    const event = settle(sale.id);
    expect(await run()).toMatchObject({ processed: 0, failed: 1, blocked: true, cursor: '0' });
    expect(await run(SCOPE, '2026-12-20T13:02:00.000Z')).toMatchObject({ processed: 1, issued: 1, pendings: 0, failed: 0, cursor: event.seq });
    expect(auto.memory.pendings).toEqual([]);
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

describe('conferência: todo recebimento que o cursor passou tem nota ou pendência', () => {
  const FISCAL_CURSOR = `${SCOPE.tenantId}|${SCOPE.companyId}|fiscal`;
  /** O cursor `fiscal` já está depois do evento, sem que ele tenha sido lido. */
  const passed = (event: AutoIssueEvent) => { auto.memory.cursors.set(FISCAL_CURSOR, event.seq); };

  it('recebimento sem nota e sem pendência vira UMA pendência para a pessoa, e nada é emitido', async () => {
    const approvalId = await turnOn();
    const sale = await twoProducts();
    passed(settle(sale.id));
    const event = settle(sale.id, { at: '2026-12-20T12:35:00.000Z' }); // segunda parcela da mesma venda: a mesma pendência
    passed(event);
    expect(await run()).toMatchObject({ processed: 0, issued: 0, pendings: 1, failed: 0, blocked: false });
    expect(h.provider.issued).toHaveLength(0);
    expect(await documentsOf(sale.id)).toEqual([]);
    const pendings = await auto.repository.listPendings(undefined, SCOPE, { status: 'aberta', limit: 10 });
    expect(pendings).toEqual([expect.objectContaining({ kind: 'nao_emitida', reasonCode: 'AUTO_ISSUE_REVIEW_NO_DOCUMENT', originKind: 'venda', originId: sale.id,
      salesDocumentId: sale.id, establishmentId: MATRIZ, standingApprovalId: approvalId })]);
    expect(pendings[0]!.message.startsWith(AUTO_ISSUE_PENDING_PREFIX)).toBe(true);
    expect(pendings[0]!.message).toContain('(produtos)');
    expect(pendingAudits.map((entry) => entry.action)).toEqual(['fiscal.auto_issue.pending']);

    // De novo, e de novo do começo do log: nada duplica.
    expect(await run()).toMatchObject({ pendings: 0 });
    auto.memory.cursors.clear();
    passed(event);
    expect(await run()).toMatchObject({ pendings: 0, issued: 0 });
    expect(auto.memory.pendings).toHaveLength(1);
  });

  it('venda marcada como sem nota pelo DZ23 não vira pendência; desfeita a marcação, vira', async () => {
    await turnOn();
    const sale = await twoProducts();
    const event = settle(sale.id);
    passed(event);
    auto.memory.markedSales.push({ ...SCOPE, salesDocumentId: sale.id });
    expect(await run()).toMatchObject({ pendings: 0, issued: 0, failed: 0 });
    auto.memory.markedSales.length = 0;
    auto.memory.cursors.clear();
    passed(event);
    expect(await run()).toMatchObject({ pendings: 1, issued: 0, failed: 0 });
  });

  it('anda em páginas: cada rodada confere uma parte do histórico, até o cursor da emissão', async () => {
    await turnOn();
    consumer = new FiscalAutoIssueConsumer({ backend: auto, approvals, port, clock: { now: () => now }, reviewPageSize: 2 });
    const sales = [];
    for (let index = 0; index < 5; index += 1) { const sale = await twoProducts(); sales.push(sale.id); passed(settle(sale.id)); }
    const perRound = [];
    for (let round = 0; round < 4; round += 1) perRound.push((await run()).pendings);
    expect(perRound).toEqual([2, 2, 1, 0]);
    expect(auto.memory.pendings.map((pending) => pending.originId)).toEqual(sales);
  });

  it('operação com nota viva ou cancelada não vira pendência; com nota recusada, vira', async () => {
    await turnOn();
    const sale = await twoProducts();
    const event = settle(sale.id);
    expect(await run()).toMatchObject({ issued: 1, pendings: 0 });
    auto.memory.cursors.clear();
    passed(event);
    expect(await run()).toMatchObject({ issued: 0, pendings: 0 });
    const list = h.fiscal.repository.list.bind(h.fiscal.repository);
    for (const [status, pendings] of [['cancelada', 0], ['rejeitada', 1]] as const) {
      h.fiscal.repository.list = async (...args) => { const found = await list(...args); return { ...found, rows: found.rows.map((row) => ({ ...row, status })) }; };
      auto.memory.cursors.clear();
      passed(event);
      expect({ status, ...(await run()) }).toMatchObject({ status, issued: 0, pendings });
    }
  });

  it('só confere o que a autorização cobria: antes dela, depois da revogação, outro gatilho e outra origem ficam de fora', async () => {
    await turnOn();
    const sale = await twoProducts();
    settle(sale.id, { at: '2026-12-20T11:59:00.000Z' });
    settle(sale.id, { type: 'finance.document.created' });
    settle(sale.id, { type: 'finance.settlement.reversed' });
    settle(randomUUID(), { origin: 'pdv' });
    now = new Date('2026-12-20T14:00:00.000Z');
    await approvals.disable({ scope: SCOPE, actorId: 'user-dono', audit: async () => undefined }, MATRIZ);
    passed(settle(sale.id, { at: '2026-12-20T14:30:00.000Z' }));
    expect(await run(SCOPE, '2026-12-20T15:00:00.000Z')).toMatchObject({ pendings: 0, failed: 0 });
    // Gravado enquanto valia: conferido mesmo com a emissão desligada depois.
    passed(settle(sale.id, { at: '2026-12-20T13:30:00.000Z' }));
    expect(await run(SCOPE, '2026-12-20T15:02:00.000Z')).toMatchObject({ pendings: 1, issued: 0 });
    expect(h.provider.issued).toHaveLength(0);
  });

  it('recebimento entre a revogação e a autorização seguinte não é conferido: nenhuma das duas o cobria', async () => {
    await turnOn();
    const sale = await twoProducts();
    now = new Date('2026-12-20T14:00:00.000Z');
    await approvals.disable({ scope: SCOPE, actorId: 'user-dono', audit: async () => undefined }, MATRIZ);
    now = new Date('2026-12-20T16:00:00.000Z');
    const scope: AutoIssueScope = { trigger: 'ao_receber', models: ['nfe', 'nfse'] };
    const { previewHash } = await approvals.preview(SCOPE, MATRIZ, scope);
    await approvals.enable({ scope: SCOPE, actorId: 'user-dono', audit: async () => undefined }, MATRIZ,
      { ...scope, previewHash, confirm: true, idempotencyKey: `chave-religar-${randomUUID()}` });
    passed(settle(sale.id, { at: '2026-12-20T15:00:00.000Z' }));
    expect(await run(SCOPE, '2026-12-20T17:00:00.000Z')).toMatchObject({ pendings: 0, issued: 0, failed: 0 });
  });

  it('erro na conferência não segura a emissão: fica na saúde da rotina e a rodada seguinte confere de novo', async () => {
    await turnOn();
    const skipped = await twoProducts();
    passed(settle(skipped.id));
    const sale = await twoProducts();
    settle(sale.id);
    let broken = true;
    build({ ...port, documents: async (scope, origin) => { if (broken) throw new Error('conexão SINTETICO caiu'); return port.documents(scope, origin); } });
    expect(await run()).toMatchObject({ processed: 1, issued: 1, pendings: 0, failed: 1, blocked: false });
    broken = false;
    expect(await run(SCOPE, '2026-12-20T13:02:00.000Z')).toMatchObject({ issued: 0, pendings: 1, failed: 0 });
    expect(auto.memory.pendings.map((pending) => pending.originId)).toEqual([skipped.id]);
  });
});

describe('PEND-226: a venda marcada como nota por outro sistema ou dispensada', () => {
  /** No banco é uma tabela só; em memória, a emissão e a conferência leem cada uma a sua. */
  const mark = (saleId: string) => { h.marks.set(saleId, 'valendo'); auto.memory.markedSales.push({ ...SCOPE, salesDocumentId: saleId }); };

  it('o recebimento não emite a nota nem cria pendência enquanto a marcação vale', async () => {
    await turnOn();
    const sale = await twoProducts();
    mark(sale.id);
    settle(sale.id);
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 0, blocked: false });
    expect(h.provider.issued).toHaveLength(0);
    expect(await documentsOf(sale.id)).toEqual([]);
  });

  it('a marca entra entre a prévia e a emissão: a nota não sai', async () => {
    await turnOn();
    const sale = await twoProducts();
    build({ ...port, preview: async (...args) => { const result = await port.preview(...args); mark(sale.id); return result; } });
    settle(sale.id);
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 0, blocked: false });
    expect(h.provider.issued).toHaveLength(0);
  });

  it('desfeita: o recebimento antigo não volta, o novo vira pendência para a pessoa, e a pessoa emite', async () => {
    await turnOn();
    const sale = await twoProducts();
    mark(sale.id);
    settle(sale.id);
    await run();
    h.marks.set(sale.id, 'desfeita');
    auto.memory.markedSales.length = 0;
    expect(await run()).toMatchObject({ processed: 0, issued: 0, pendings: 0 });
    settle(sale.id, { at: '2026-12-20T12:45:00.000Z' });
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 1 });
    expect(auto.memory.pendings.at(-1)).toMatchObject({ reasonCode: 'FISCAL_SALE_MARK_UNDONE', message: expect.stringMatching(/emita[\s\S]*à mão/u) });
    expect(h.provider.issued).toHaveLength(0);

    const preview = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash: preview.previewHash, idempotencyKey: 'pessoa-depois-de-desfazer' });
    expect(issued.document.status).toBe('autorizada');
  });

  it('a nota que já saiu continua valendo: outro recebimento não emite outra nem cria pendência', async () => {
    await turnOn();
    const sale = await twoProducts();
    settle(sale.id);
    await run();
    mark(sale.id);
    settle(sale.id, { at: '2026-12-20T12:45:00.000Z' });
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 0 });
    expect(h.provider.issued).toHaveLength(1);
    expect((await documentsOf(sale.id)).map((row) => row.status)).toEqual(['autorizada']);
  });

  describe('PEND-393: a venda marcada nunca vira pendência de nota não emitida, qualquer que seja o motivo', () => {
    const FILIAL = '0c5a0000-0000-4000-8000-0000000000f8';
    const semNcm = () => h.sale([{ itemId: h.semNcm.id, quantity: '1', unitPriceCents: 5000 }], { ruleId: NFE_RULE });
    /** O motivo que, sem a marcação, vira pendência. */
    const motivos: Record<string, { reason: string; rounds?: number; prepare(): Promise<{ id: string }>; settled?: Parameters<typeof settle>[1] }> = {
      'a autorização não confere com a configuração': { reason: 'AUTO_ISSUE_APPROVAL_MISMATCH', prepare: async () => { auto.memory.settings[0]!.models = ['nfe']; return twoProducts(); } },
      'a emissão automática está ligada numa filial': { reason: 'AUTO_ISSUE_HEAD_OFFICE_ONLY', prepare: async () => {
        auto.memory.settings[0]!.enabled = false;
        auto.memory.settings.push({ ...auto.memory.settings[0]!, establishmentId: FILIAL, enabled: true });
        return twoProducts();
      } },
      'falta dado no cadastro': { reason: 'FISCAL_ORIGIN_INCOMPLETE', prepare: semNcm },
      'o contrato da venda não foi achado': { reason: 'AUTO_ISSUE_ORIGIN_NOT_FOUND', prepare: twoProducts, settled: { origin: 'contrato' } },
      'erro inesperado em todas as tentativas': { reason: 'AUTO_ISSUE_UNEXPECTED_ERROR', rounds: 3, prepare: async () => {
        build({ ...port, groups: async () => { throw new Error('falha SINTETICO'); } });
        return twoProducts();
      } },
      'o emissor recusa a nota e a marca entra antes do registro': { reason: 'AUTO_ISSUE_PROVIDER_REFUSED', prepare: async () => {
        h.provider.issueScript = () => rejectedOutcome();
        return twoProducts();
      } },
    };

    it.each(Object.keys(motivos))('%s', async (nome) => {
      const { reason, rounds = 1, prepare, settled } = motivos[nome]!;
      await turnOn();
      const sale = await prepare();
      const before = h.provider.issued.length;
      const rodar = async () => { let total = 0; for (let round = 0; round < rounds; round += 1) total += (await run(SCOPE, `2026-12-20T13:0${round}:00.000Z`)).pendings; return total; };
      // Sem a marcação, o motivo aparece para a pessoa: o caso vale.
      settle(sale.id, settled);
      expect(await rodar()).toBe(1);
      expect(auto.memory.pendings[0]).toMatchObject({ reasonCode: reason, salesDocumentId: sale.id });
      const sent = h.provider.issued.length - before;

      auto.memory.pendings.length = 0;
      const outra = await (nome.startsWith('falta dado') ? semNcm() : twoProducts());
      if (reason === 'AUTO_ISSUE_PROVIDER_REFUSED') h.provider.issueScript = () => { mark(outra.id); return rejectedOutcome(); };
      else mark(outra.id);
      settle(outra.id, { ...settled, at: '2026-12-20T12:45:00.000Z' });
      expect(await rodar()).toBe(0);
      expect(auto.memory.pendings).toEqual([]);
      expect(h.provider.issued.length - before - sent).toBe(reason === 'AUTO_ISSUE_PROVIDER_REFUSED' ? 1 : 0);
    });

    it('a marca entra enquanto a conferência procura a nota: nada é registrado', async () => {
      await turnOn();
      const sale = await twoProducts();
      build({ ...port, documents: async (...args) => { const found = await port.documents(...args); mark(sale.id); return found; } });
      auto.memory.cursors.set(`${SCOPE.tenantId}|${SCOPE.companyId}|fiscal`, settle(sale.id).seq);
      expect(await run()).toMatchObject({ issued: 0, pendings: 0, failed: 0 });
      expect(auto.memory.pendings).toEqual([]);
    });

    it('o estorno de uma venda marcada que tem nota aqui continua avisando: a nota precisa de decisão', async () => {
      await turnOn();
      const sale = await twoProducts();
      settle(sale.id);
      await run();
      mark(sale.id);
      settle(sale.id, { type: 'finance.settlement.reversed', at: '2026-12-20T12:50:00.000Z' });
      expect(await run()).toMatchObject({ pendings: 1 });
      expect(auto.memory.pendings[0]).toMatchObject({ kind: 'estorno_avaliar', salesDocumentId: sale.id });
    });
  });
});
