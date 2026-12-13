import { beforeEach, describe, expect, it } from 'vitest';

import { inMemoryAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { AutoIssueError, autoIssueShownText } from '../api/src/fiscal/origins/auto-issue.types.js';
import { StandingApprovalService } from '../api/src/fiscal/origins/standing-approval.service.js';

import type { AutoIssueAuditEvent } from '../api/src/fiscal/origins/auto-issue.types.js';

/*
 * F4-H2: a autorização permanente do dono para a emissão automática (regra 6: pessoa com permissão, prévia e confirmação
 * vinculada ao hash). Em memória; dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-h2', companyId: 'company-SINTETICO-h2-A' };
const OTHER = { tenantId: 'tenant-SINTETICO-h2', companyId: 'company-SINTETICO-h2-B' };
const MATRIZ = '0c5a0000-0000-4000-8000-0000000000a1';
const FILIAL = '0c5a0000-0000-4000-8000-0000000000a2';
const INATIVA = '0c5a0000-0000-4000-8000-0000000000a3';
const ESTABLISHMENTS = new Map([
  [MATRIZ, { id: MATRIZ, name: 'Matriz SINTETICO', cnpj: '12345678000195', active: true, headOffice: true }],
  [FILIAL, { id: FILIAL, name: 'Filial SINTETICO', cnpj: '12345678000276', active: true, headOffice: false }],
  [INATIVA, { id: INATIVA, name: 'Inativa SINTETICO', cnpj: '12345678000357', active: false, headOffice: false }],
]);

let clock = new Date('2026-12-11T12:00:00.000Z');
let backend: ReturnType<typeof inMemoryAutoIssueBackend>;
let service: StandingApprovalService;
let audits: AutoIssueAuditEvent[];

const ctx = (actorId = 'user-dono', scope = SCOPE) => ({ scope, actorId, audit: async (event: AutoIssueAuditEvent) => { audits.push(event); } });
const KEY = (suffix: string) => `chave-autorizacao-h2-${suffix}-SINTETICO`;

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

beforeEach(() => {
  clock = new Date('2026-12-11T12:00:00.000Z');
  backend = inMemoryAutoIssueBackend(() => clock);
  audits = [];
  service = new StandingApprovalService({
    backend,
    establishments: async (scope, id) => (scope.companyId === SCOPE.companyId ? ESTABLISHMENTS.get(id) ?? null : null),
  });
});

describe('F4-H2: autorização permanente da emissão automática', () => {
  it('desligada por padrão: sem linha, a configuração diz desligada e o consumidor não acha autorização', async () => {
    await expect(service.view(SCOPE, MATRIZ)).resolves.toMatchObject({ enabled: false, trigger: null, models: [], approval: null, openPendings: 0 });
    await expect(service.activeApproval(undefined, SCOPE, MATRIZ)).resolves.toEqual({ state: 'off' });
  });

  it('ligar exige a confirmação expressa e o previewHash do texto que o dono leu', async () => {
    const preview = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse'] });
    expect(preview.text).toEqual(autoIssueShownText({ trigger: 'ao_receber', models: ['nfe', 'nfse'] }, ESTABLISHMENTS.get(MATRIZ)!));
    expect(preview.text.join(' ')).toContain('Matriz SINTETICO (CNPJ 12345678000195)');
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.current).toEqual({ enabled: false, trigger: null, models: [] });

    const noConfirm = await failure(service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse'], previewHash: preview.previewHash, confirm: false, idempotencyKey: KEY('1') }));
    expect(noConfirm).toMatchObject({ code: 'AUTO_ISSUE_CONFIRMATION_REQUIRED', statusCode: 422 });
    const stale = await failure(service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('1') }));
    expect(stale).toMatchObject({ code: 'FISCAL_PREVIEW_STALE', statusCode: 409 });
    expect(backend.memory.approvals).toHaveLength(0);

    const enabled = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('1') });
    expect(enabled.replayed).toBe(false);
    expect(enabled.settings).toMatchObject({ enabled: true, trigger: 'ao_receber', models: ['nfe', 'nfse'], enabledBy: 'user-dono', since: clock.toISOString(),
      approval: { approvedBy: 'user-dono', previewHash: preview.previewHash, text: preview.text } });
    expect(audits.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable']);
    const active = await service.activeApproval(undefined, SCOPE, MATRIZ);
    expect(active).toMatchObject({ state: 'on', approval: { id: enabled.settings.approval!.id, revokedAt: null }, scope: { trigger: 'ao_receber', models: ['nfe', 'nfse'] } });
  });

  it('repetir com a mesma chave devolve o mesmo resultado; a mesma chave com outro pedido → 409', async () => {
    const preview = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe'] });
    const first = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('rep') });
    const again = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('rep') });
    expect(again).toMatchObject({ replayed: true, settings: { approval: { id: first.settings.approval!.id } } });
    const other = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_confirmar_venda', models: ['nfe'] });
    const conflict = await failure(service.enable(ctx(), MATRIZ, { trigger: 'ao_confirmar_venda', models: ['nfe'], previewHash: other.previewHash, confirm: true, idempotencyKey: KEY('rep') }));
    expect(conflict).toMatchObject({ code: 'FISCAL_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(backend.memory.approvals).toHaveLength(1);
  });

  it('mudar o escopo pede nova autorização (a anterior é revogada e a confirmação antiga não vale)', async () => {
    const a = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe'] });
    const first = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: a.previewHash, confirm: true, idempotencyKey: KEY('a') });
    clock = new Date('2026-12-11T13:00:00.000Z');
    const b = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse_nacional'] });
    expect(b.replacesCurrentApproval).toBe(true);
    expect(b.previewHash).not.toBe(a.previewHash);
    // A confirmação do escopo antigo não liga o escopo novo.
    const stale = await failure(service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse_nacional'], previewHash: a.previewHash, confirm: true, idempotencyKey: KEY('b') }));
    expect(stale).toMatchObject({ code: 'FISCAL_PREVIEW_STALE' });
    expect((await service.activeApproval(undefined, SCOPE, MATRIZ))).toMatchObject({ state: 'on', approval: { id: first.settings.approval!.id } });

    const second = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse_nacional'], previewHash: b.previewHash, confirm: true, idempotencyKey: KEY('b') });
    expect(second.settings.approval!.id).not.toBe(first.settings.approval!.id);
    expect(second.settings.since).toBe('2026-12-11T13:00:00.000Z');
    expect(await backend.repository.findApproval(undefined, SCOPE, first.settings.approval!.id)).toMatchObject({ revokeReason: 'escopo_alterado', revokedBy: 'user-dono' });
    expect(audits.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable', 'fiscal_setup.auto_issue.revoke', 'fiscal_setup.auto_issue.enable']);
    expect(await service.activeApproval(undefined, SCOPE, MATRIZ)).toMatchObject({ state: 'on', approval: { id: second.settings.approval!.id } });
  });

  it('autorização que não confere com a configuração não vale (revogada, outro escopo ou outro estabelecimento): falha fechada', async () => {
    const preview = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe'] });
    await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('t') });
    // Alguém mexe na configuração sem nova confirmação (o banco recusa; aqui direto na memória).
    backend.memory.settings[0]!.models = ['nfe', 'nfse'];
    expect(await service.activeApproval(undefined, SCOPE, MATRIZ)).toMatchObject({ state: 'mismatch' });
    backend.memory.settings[0]!.models = ['nfe'];
    await backend.repository.revokeApproval(undefined, SCOPE, { approvalId: backend.memory.settings[0]!.standingApprovalId!, revokedBy: 'x', reason: 'desligada' });
    expect(await service.activeApproval(undefined, SCOPE, MATRIZ)).toMatchObject({ state: 'mismatch' });
    // Outra empresa não enxerga a autorização da A.
    expect(await service.activeApproval(undefined, OTHER, MATRIZ)).toEqual({ state: 'off' });
  });

  it('desligar revoga a autorização na hora e é idempotente', async () => {
    const preview = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_confirmar_venda', models: ['nfse'] });
    const on = await service.enable(ctx(), MATRIZ, { trigger: 'ao_confirmar_venda', models: ['nfse'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('off') });
    const off = await service.disable(ctx('user-contador'), MATRIZ);
    expect(off).toMatchObject({ enabled: false, approval: null, since: null });
    expect(await backend.repository.findApproval(undefined, SCOPE, on.settings.approval!.id)).toMatchObject({ revokeReason: 'desligada', revokedBy: 'user-contador' });
    expect(await service.activeApproval(undefined, SCOPE, MATRIZ)).toEqual({ state: 'off' });
    await expect(service.disable(ctx(), MATRIZ)).resolves.toMatchObject({ enabled: false });
    expect(audits.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable', 'fiscal_setup.auto_issue.disable']);
  });

  it('escopo inválido, estabelecimento de outra empresa e estabelecimento desativado são recusados', async () => {
    expect(await failure(service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfse', 'nfse_nacional'] }))).toMatchObject({ code: 'AUTO_ISSUE_SCOPE_INVALID', statusCode: 400 });
    expect(await failure(service.preview(SCOPE, MATRIZ, { trigger: 'sempre', models: ['nfe'] }))).toMatchObject({ code: 'AUTO_ISSUE_SCOPE_INVALID' });
    expect(await failure(service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfce'] }))).toMatchObject({ code: 'AUTO_ISSUE_SCOPE_INVALID' });
    expect(await failure(service.preview(OTHER, MATRIZ, { trigger: 'ao_receber', models: ['nfe'] }))).toMatchObject({ code: 'FISCAL_ESTABLISHMENT_NOT_FOUND', statusCode: 404 });
    expect(await failure(service.preview(SCOPE, INATIVA, { trigger: 'ao_receber', models: ['nfe'] }))).toMatchObject({ code: 'FISCAL_ESTABLISHMENT_INACTIVE', statusCode: 409 });
    expect(new AutoIssueError('AUTO_ISSUE_SCOPE_INVALID').message).toMatch(/momento/u);
  });

  it('FIX-O8: a mesma chave que venceu em paralelo (a releitura inicial não a viu) é repetição; com outro pedido → 409, nada gravado', async () => {
    const preview = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe'] });
    const first = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('par') });
    const realFind = backend.memory.findApproval.bind(backend.memory);
    let calls = 0;
    // Simula a corrida: a primeira leitura (antes de inserir) ainda não enxerga a autorização do outro clique.
    backend.memory.findApproval = async (tx, scope, id) => (calls++ === 0 ? null : realFind(tx, scope, id));
    const again = await service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: KEY('par') });
    expect(again).toMatchObject({ replayed: true, settings: { approval: { id: first.settings.approval!.id } } });
    calls = 0;
    const other = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse'] });
    expect(await failure(service.enable(ctx(), MATRIZ, { trigger: 'ao_receber', models: ['nfe', 'nfse'], previewHash: other.previewHash, confirm: true,
      idempotencyKey: KEY('par') }))).toMatchObject({ code: 'FISCAL_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(backend.memory.approvals).toHaveLength(1);
    expect(backend.memory.revocations).toHaveLength(0);
    expect(audits.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable']);
  });

  it('FIX-O8: fora da matriz (a venda ainda não tem estabelecimento) prévia e ligar são recusados com 409 e a próxima ação', async () => {
    const preview = await failure(service.preview(SCOPE, FILIAL, { trigger: 'ao_receber', models: ['nfe'] }));
    expect(preview).toMatchObject({ code: 'AUTO_ISSUE_HEAD_OFFICE_ONLY', statusCode: 409 });
    expect(preview.message).toMatch(/matriz/u);
    const matriz = await service.preview(SCOPE, MATRIZ, { trigger: 'ao_receber', models: ['nfe'] });
    const enable = await failure(service.enable(ctx(), FILIAL, { trigger: 'ao_receber', models: ['nfe'], previewHash: matriz.previewHash, confirm: true,
      idempotencyKey: KEY('filial') }));
    expect(enable).toMatchObject({ code: 'AUTO_ISSUE_HEAD_OFFICE_ONLY', statusCode: 409 });
    expect(backend.memory.approvals).toHaveLength(0);
    expect(backend.memory.settings).toHaveLength(0);
    // Ver e desligar continuam valendo na filial (desligar uma configuração antiga é sempre permitido).
    await expect(service.view(SCOPE, FILIAL)).resolves.toMatchObject({ enabled: false });
    await expect(service.disable(ctx(), FILIAL)).resolves.toMatchObject({ enabled: false });
  });
});
