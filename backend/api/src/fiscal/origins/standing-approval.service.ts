/**
 * F4-H2 (REQ-F4-051): ligar, desligar e conferir a emissão automática de um estabelecimento — a autorização permanente
 * do dono (regra 6 do plano: "pessoa com permissão, prévia e confirmação vinculada ao hash").
 *
 *   view     → configuração atual, a autorização vigente (texto que o dono leu, quem, quando) e as pendências abertas.
 *   preview  → o texto que o dono vai ler e o `previewHash` (estabelecimento + escopo + texto). Nada é gravado.
 *              Só na matriz (FIX-O8): a venda ainda não registra o estabelecimento e o consumidor emite pela matriz;
 *              fora dela, preview e enable dão 409 AUTO_ISSUE_HEAD_OFFICE_ONLY.
 *   enable   → confere a confirmação e o `previewHash` (senão 409 FISCAL_PREVIEW_STALE), grava UMA autorização nova
 *              (só-inserção; id pela chave de idempotência) e liga. Ligada com OUTRO escopo: a anterior é revogada
 *              ("escopo_alterado") na mesma transação — mudar o escopo sempre pede nova confirmação.
 *   disable  → revoga a vigente ("desligada") e desliga. Idempotente.
 *   activeApproval → usado pelo consumidor: só devolve a autorização se a configuração está ligada, a autorização existe,
 *              não foi revogada, é do mesmo estabelecimento e tem o MESMO escopo e hash da configuração (falha fechada).
 *
 * Quem pode o quê é da rota (`fiscal_setup` aprovar para ligar; editar para desligar). Trilha `fiscal_setup.auto_issue.*` na
 * mesma transação. Relógio: o instante gravado é o do banco (gatilho), comparável com o `recorded_at` dos eventos.
 */

import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';
import {
  AutoIssueError,
  autoIssuePreviewHash,
  autoIssueScopeSha256,
  autoIssueShownText,
  normalizeAutoIssueScope,
  sameAutoIssueScope,
} from './auto-issue.types.js';

import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { AutoIssueBackend } from './auto-issue.repository.js';
import type { AutoIssueAuditEvent, AutoIssueModel, AutoIssueScope, AutoIssueSettingsRow, AutoIssueTrigger, StandingApprovalRow } from './auto-issue.types.js';

const APPROVAL_ID_INFO = 'dz23:f4:standing-approval:v1';
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export interface AutoIssueEstablishmentRef {
  id: string;
  name: string;
  cnpj: string;
  active: boolean;
  /** Matriz da empresa. Enquanto a venda não registra o estabelecimento, só a matriz liga a emissão automática. */
  headOffice: boolean;
}

/** Estabelecimento da empresa da sessão; `null` = não existe nesta empresa. */
export type AutoIssueEstablishmentLookup = (scope: FiscalScope, id: string) => Promise<AutoIssueEstablishmentRef | null>;

export interface AutoIssueActorContext {
  scope: FiscalScope;
  actorId: string;
  audit(event: AutoIssueAuditEvent, tx: unknown): Promise<void>;
}

export interface AutoIssueSettingsView {
  establishmentId: string;
  enabled: boolean;
  trigger: AutoIssueTrigger | null;
  models: AutoIssueModel[];
  /** Desde quando está ligada (só o que for registrado depois disso é emitido). */
  since: string | null;
  enabledBy: string | null;
  approval: { id: string; approvedBy: string; approvedAt: string; previewHash: string; text: string[] } | null;
  openPendings: number;
}

export interface AutoIssuePreview {
  establishmentId: string;
  establishment: { name: string; cnpj: string };
  scope: AutoIssueScope;
  text: string[];
  previewHash: string;
  current: { enabled: boolean; trigger: AutoIssueTrigger | null; models: AutoIssueModel[] };
  /** Ligada com outro escopo: confirmar revoga a autorização atual e grava outra. */
  replacesCurrentApproval: boolean;
}

export type ActiveApproval =
  | { state: 'off' }
  | { state: 'mismatch'; settings: AutoIssueSettingsRow }
  | { state: 'on'; settings: AutoIssueSettingsRow; approval: StandingApprovalRow; scope: AutoIssueScope };

export interface StandingApprovalServiceDeps<Tx = unknown> {
  backend: AutoIssueBackend<Tx>;
  establishments: AutoIssueEstablishmentLookup;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export class StandingApprovalService<Tx = unknown> {
  constructor(private readonly deps: StandingApprovalServiceDeps<Tx>) {}

  private async establishment(scope: FiscalScope, id: string): Promise<AutoIssueEstablishmentRef> {
    const found = UUID.test(id) ? await this.deps.establishments(scope, id.toLowerCase()) : null;
    if (!found) throw new AutoIssueError('FISCAL_ESTABLISHMENT_NOT_FOUND');
    return { ...found, id: found.id.toLowerCase() };
  }

  private scopeOf(raw: { trigger?: unknown; models?: unknown }): AutoIssueScope {
    const scope = normalizeAutoIssueScope(raw);
    if (!scope) throw new AutoIssueError('AUTO_ISSUE_SCOPE_INVALID');
    return scope;
  }

  async view(scope: FiscalScope, establishmentId: string): Promise<AutoIssueSettingsView> {
    const establishment = await this.establishment(scope, establishmentId);
    return this.deps.backend.transaction(scope, (tx) => this.viewIn(tx, scope, establishment.id));
  }

  private async viewIn(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<AutoIssueSettingsView> {
    const { repository } = this.deps.backend;
    const settings = await repository.findSettings(tx, scope, establishmentId);
    const approval = settings?.enabled && settings.standingApprovalId ? await repository.findApproval(tx, scope, settings.standingApprovalId) : null;
    return {
      establishmentId,
      enabled: settings?.enabled === true,
      trigger: settings?.trigger ?? null,
      models: settings?.models ?? [],
      since: settings?.enabled ? approval?.approvedAt ?? settings.enabledAt : null,
      enabledBy: settings?.enabled ? settings.enabledBy : null,
      approval: approval && approval.revokedAt === null
        ? { id: approval.id, approvedBy: approval.approvedBy, approvedAt: approval.approvedAt, previewHash: approval.previewHash, text: approval.shownText.split('\n') }
        : null,
      openPendings: await repository.countOpenPendings(tx, scope, establishmentId),
    };
  }

  async preview(scope: FiscalScope, establishmentId: string, raw: { trigger?: unknown; models?: unknown }): Promise<AutoIssuePreview> {
    const wanted = this.scopeOf(raw);
    const establishment = await this.establishment(scope, establishmentId);
    if (!establishment.active) throw new AutoIssueError('FISCAL_ESTABLISHMENT_INACTIVE');
    if (!establishment.headOffice) throw new AutoIssueError('AUTO_ISSUE_HEAD_OFFICE_ONLY');
    const text = autoIssueShownText(wanted, establishment);
    const settings = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.findSettings(tx, scope, establishment.id));
    const current = { enabled: settings?.enabled === true, trigger: settings?.trigger ?? null, models: settings?.models ?? [] };
    return {
      establishmentId: establishment.id,
      establishment: { name: establishment.name, cnpj: establishment.cnpj },
      scope: wanted,
      text,
      previewHash: autoIssuePreviewHash(establishment.id, wanted, text),
      current,
      replacesCurrentApproval: current.enabled && current.trigger !== null && !sameAutoIssueScope(wanted, { trigger: current.trigger, models: current.models }),
    };
  }

  async enable(ctx: AutoIssueActorContext, establishmentId: string, input: {
    trigger?: unknown; models?: unknown; previewHash: string; confirm: boolean; idempotencyKey: string;
  }): Promise<{ settings: AutoIssueSettingsView; replayed: boolean }> {
    const wanted = this.scopeOf(input);
    if (input.confirm !== true) throw new AutoIssueError('AUTO_ISSUE_CONFIRMATION_REQUIRED');
    const establishment = await this.establishment(ctx.scope, establishmentId);
    if (!establishment.active) throw new AutoIssueError('FISCAL_ESTABLISHMENT_INACTIVE');
    if (!establishment.headOffice) throw new AutoIssueError('AUTO_ISSUE_HEAD_OFFICE_ONLY');
    const text = autoIssueShownText(wanted, establishment);
    const previewHash = autoIssuePreviewHash(establishment.id, wanted, text);
    if (input.previewHash !== previewHash) throw new AutoIssueError('FISCAL_PREVIEW_STALE');
    const approvalId = deterministicUuid(APPROVAL_ID_INFO, [ctx.scope.tenantId, ctx.scope.companyId, establishment.id, input.idempotencyKey]);
    const requestSha256 = sha256(canonicalJson({ establishmentId: establishment.id, trigger: wanted.trigger, models: wanted.models, previewHash }));
    const { repository } = this.deps.backend;

    return this.deps.backend.transaction(ctx.scope, async (tx) => {
      const replay = await repository.findApproval(tx, ctx.scope, approvalId);
      if (replay) {
        if (replay.requestSha256 !== requestSha256) throw new AutoIssueError('FISCAL_IDEMPOTENCY_CONFLICT');
        return { settings: await this.viewIn(tx, ctx.scope, establishment.id), replayed: true };
      }
      const settings = await repository.findSettings(tx, ctx.scope, establishment.id, { lock: true });
      const current = settings?.enabled && settings.standingApprovalId ? await repository.findApproval(tx, ctx.scope, settings.standingApprovalId) : null;
      if (settings?.enabled && current && current.revokedAt === null && current.previewHash === previewHash) {
        // Já ligada exatamente assim: nada muda (outra autorização igual só faria ruído na trilha).
        return { settings: await this.viewIn(tx, ctx.scope, establishment.id), replayed: true };
      }
      // A autorização nova entra ANTES de qualquer outra escrita: se o mesmo pedido (mesma chave) venceu em paralelo, a inserção
      // não acontece e isto é uma repetição — nada mais é gravado nesta transação (FIX-O8: sem 23505 cru no primeiro "ligar").
      const approval = await repository.insertApproval(tx, ctx.scope, {
        id: approvalId, establishmentId: establishment.id, trigger: wanted.trigger, models: [...wanted.models], scopeSha256: autoIssueScopeSha256(wanted),
        shownText: text.join('\n'), previewHash, requestSha256, approvedBy: ctx.actorId,
      });
      if (!approval) {
        const winner = await repository.findApproval(tx, ctx.scope, approvalId);
        if (!winner || winner.requestSha256 !== requestSha256) throw new AutoIssueError('FISCAL_IDEMPOTENCY_CONFLICT');
        return { settings: await this.viewIn(tx, ctx.scope, establishment.id), replayed: true };
      }
      if (settings?.enabled && settings.standingApprovalId) {
        await repository.revokeApproval(tx, ctx.scope, { approvalId: settings.standingApprovalId, revokedBy: ctx.actorId, reason: 'escopo_alterado' });
        await ctx.audit({
          action: 'fiscal_setup.auto_issue.revoke', resource: 'fiscal_auto_issue_settings', recordId: establishment.id,
          summary: `Autorização permanente da emissão automática revogada em ${establishment.name}: o escopo mudou (pede nova confirmação).`,
          before: { standingApprovalId: settings.standingApprovalId, trigger: settings.trigger, models: settings.models }, after: { reason: 'escopo_alterado' },
        }, tx);
      }
      const saved = await repository.saveSettings(tx, ctx.scope, {
        establishmentId: establishment.id, enabled: true, trigger: wanted.trigger, models: [...wanted.models], standingApprovalId: approval.id, previewHash,
        enabledBy: ctx.actorId, enabledAt: approval.approvedAt, updatedBy: ctx.actorId,
      }, settings ? settings.rowVersion : null);
      if (!saved) throw new AutoIssueError('AUTO_ISSUE_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'fiscal_setup.auto_issue.enable', resource: 'fiscal_auto_issue_settings', recordId: establishment.id,
        summary: `Emissão automática ligada em ${establishment.name} (${wanted.trigger}; ${wanted.models.join(', ')}) com a confirmação do texto da prévia.`,
        ...(settings ? { before: { enabled: settings.enabled, trigger: settings.trigger, models: settings.models } } : {}),
        after: { enabled: true, trigger: wanted.trigger, models: wanted.models, standingApprovalId: approval.id, previewHash },
      }, tx);
      return { settings: await this.viewIn(tx, ctx.scope, establishment.id), replayed: false };
    });
  }

  async disable(ctx: AutoIssueActorContext, establishmentId: string): Promise<AutoIssueSettingsView> {
    const establishment = await this.establishment(ctx.scope, establishmentId);
    const { repository } = this.deps.backend;
    return this.deps.backend.transaction(ctx.scope, async (tx) => {
      const settings = await repository.findSettings(tx, ctx.scope, establishment.id, { lock: true });
      if (!settings?.enabled) return this.viewIn(tx, ctx.scope, establishment.id);
      if (settings.standingApprovalId) {
        await repository.revokeApproval(tx, ctx.scope, { approvalId: settings.standingApprovalId, revokedBy: ctx.actorId, reason: 'desligada' });
      }
      const saved = await repository.saveSettings(tx, ctx.scope, {
        establishmentId: establishment.id, enabled: false, trigger: settings.trigger, models: settings.models, standingApprovalId: null, previewHash: null,
        enabledBy: null, enabledAt: null, updatedBy: ctx.actorId,
      }, settings.rowVersion);
      if (!saved) throw new AutoIssueError('AUTO_ISSUE_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'fiscal_setup.auto_issue.disable', resource: 'fiscal_auto_issue_settings', recordId: establishment.id,
        summary: `Emissão automática desligada em ${establishment.name}; a autorização permanente foi revogada.`,
        before: { enabled: true, standingApprovalId: settings.standingApprovalId }, after: { enabled: false },
      }, tx);
      return this.viewIn(tx, ctx.scope, establishment.id);
    });
  }

  /** Para o consumidor: a autorização que vale AGORA para o estabelecimento, conferida contra a configuração. */
  async activeApproval(tx: Tx, scope: FiscalScope, establishmentId: string): Promise<ActiveApproval> {
    const { repository } = this.deps.backend;
    const settings = await repository.findSettings(tx, scope, establishmentId);
    if (!settings?.enabled) return { state: 'off' };
    const configured = settings.trigger && settings.models ? normalizeAutoIssueScope({ trigger: settings.trigger, models: settings.models }) : null;
    const approval = settings.standingApprovalId ? await repository.findApproval(tx, scope, settings.standingApprovalId) : null;
    if (!configured || !approval || approval.revokedAt !== null || approval.establishmentId !== establishmentId.toLowerCase()
      || approval.scopeSha256 !== autoIssueScopeSha256(configured) || approval.previewHash !== settings.previewHash) {
      return { state: 'mismatch', settings };
    }
    return { state: 'on', settings, approval, scope: configured };
  }
}
