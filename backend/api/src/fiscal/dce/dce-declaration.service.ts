/**
 * F4-M4: cadastro da declaração de conteúdo (a operação de origem da DC-e): criar, trocar o conteúdo, ler, listar e a
 * prévia. Regras que não dependem de HTTP; quem pode o quê é decidido na rota (`plugins/fiscal-dce.ts`, recurso
 * `fiscal`). A declaração só nasce se passar nas regras da fonte (422 com a lista); a trilha leva só ids e totais
 * (sem CPF, nome nem endereço); depois que existe documento fiscal dela, não muda mais (409, e o banco confere).
 */

import { randomUUID } from 'node:crypto';

import { EMITTER_UNAVAILABLE } from '../providers/capability-error-code.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { dceRoleStatus } from './dce-capabilities.js';
import { dceTotalCents, dceItemValueCents } from './dce-document.builder.js';
import { dcePreviewHash, maskedDceDocument, resolveDce } from './dce-resolver.js';
import { assertDceDeclaration, validateDce } from './dce-rules.js';
import { DCE_CREDENTIAL_STEPS, DCE_EMITTER_ROLES, DCE_NOTICE, DceError } from './dce.types.js';

import type { PartyReach } from '../../parties/party-reach.js';
import type { DceBackend, DceListQuery, DceScope } from './dce-data.js';
import type { DceRoleCapabilities } from './dce-capabilities.js';
import type { DceDeclaration, DceDeclarationInput, DceEmitterRole, DceIssue } from './dce.types.js';

export interface DceAuditEventInput {
  action: string;
  resource: 'fiscal_content_declaration';
  recordId: string;
  summary: string;
  after?: Record<string, unknown>;
}

/** Quem age. `ownOnly` = perfil com "só os seus" em `fiscal` (a rota decide; o serviço falha fechado). */
export interface DceActorContext extends DceScope {
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  requestId?: string;
  ownOnly: boolean;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: sistema, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach | undefined;
  /** Trilha na MESMA transação da mudança. */
  audit(event: DceAuditEventInput, tx: unknown): Promise<void>;
}

export type DceDeclarationView = DceDeclaration & { locked: boolean };

export interface DcePreview {
  declarationId: string;
  establishmentId: string;
  previewHash: string;
  factDate: string;
  totalCents: number;
  items: Array<{ nItem: number; description: string; quantityDec: string; unitValueCents: number; valueCents: number }>;
  sender: { name: string; document: string };
  recipient: { name: string; document: string };
  issues: DceIssue[];
  /** Sem erro de regra e papel credenciado. */
  canEmit: boolean;
  /**
   * `credentialed`: `true` credenciado, `false` o emissor informou e o papel não está, `null` não informado. FIX-O16:
   * `emitterUnavailable` = não foi possível perguntar ao emissor agora (a tela diz "não foi possível confirmar agora", não
   * "credenciamento pendente"; `credentialed` fica `null` e sem passo do credenciamento).
   */
  role: { role: DceEmitterRole; credentialed: boolean | null; emitterUnavailable: boolean; step: string | null };
  notice: string;
}

export interface DceDeclarationServiceDeps<Tx = unknown> {
  backend: DceBackend<Tx>;
  clock: { now(): Date };
  capabilities: DceRoleCapabilities;
  ids?: () => string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function invalidShape(field: string, message: string): DceError {
  return new DceError('DCE_DECLARATION_INVALID', undefined, {
    issues: [{ code: 'DCE_TRANSPORT_INVALID', field, severity: 'erro', message, source: 'Manual DC-e Anexo I' } satisfies DceIssue],
  });
}

/** Forma do pedido (a rota já valida com zod; o serviço não confia). */
function assertShape(input: DceDeclarationInput): void {
  if (!UUID.test(input.establishmentId)) throw new DceError('DCE_ESTABLISHMENT_NOT_FOUND');
  if (!UUID.test(input.recipientPartyId)) throw new DceError('DCE_PARTY_NOT_FOUND', undefined, { role: 'recipient' });
  if (input.senderPartyId !== null && !UUID.test(input.senderPartyId)) throw new DceError('DCE_PARTY_NOT_FOUND', undefined, { role: 'sender' });
  if (!(DCE_EMITTER_ROLES as readonly string[]).includes(input.emitterRole)) throw invalidShape('ide.tpEmit', 'Papel de emissão inválido: marketplace, transportadora ou emissão própria.');
  if (!isCalendarDate(input.factDate)) throw invalidShape('factDate', 'Informe a data do fato no formato AAAA-MM-DD.');
  if (!Array.isArray(input.items) || input.items.some((line) => typeof line !== 'object' || line === null)) throw invalidShape('det', 'Informe os itens da declaração.');
  if (typeof input.transport !== 'object' || input.transport === null) throw invalidShape('transp', 'Informe o transporte da declaração.');
}

function normalized(input: DceDeclarationInput): DceDeclarationInput {
  return {
    establishmentId: input.establishmentId.toLowerCase(),
    emitterRole: input.emitterRole,
    senderPartyId: input.senderPartyId === null ? null : input.senderPartyId.toLowerCase(),
    recipientPartyId: input.recipientPartyId.toLowerCase(),
    factDate: input.factDate,
    items: input.items.map((item) => ({
      description: typeof item.description === 'string' ? item.description.trim() : item.description,
      ncm: item.ncm ?? null,
      quantityDec: item.quantityDec,
      unitValueCents: item.unitValueCents,
      additionalInfo: item.additionalInfo === undefined || item.additionalInfo === null || item.additionalInfo.trim() === '' ? null : item.additionalInfo.trim(),
    })),
    transport: { mode: input.transport.mode, carrierCnpj: input.transport.carrierCnpj ?? null },
    additionalInfo: input.additionalInfo === null || input.additionalInfo === undefined || input.additionalInfo.trim() === '' ? null : input.additionalInfo.trim(),
    // O site só existe no papel marketplace (D11); nos outros papéis o campo não vai nem fica guardado.
    marketplaceSite: input.emitterRole !== 'marketplace' || input.marketplaceSite === null || input.marketplaceSite === undefined || input.marketplaceSite.trim() === ''
      ? null : input.marketplaceSite.trim(),
  };
}

export class DceDeclarationService<Tx = unknown> {
  private readonly ids: () => string;

  constructor(private readonly deps: DceDeclarationServiceDeps<Tx>) {
    this.ids = deps.ids ?? randomUUID;
  }

  private scopeOf(ctx: DceActorContext): DceScope {
    return { tenantId: ctx.tenantId, companyId: ctx.companyId };
  }

  async create(ctx: DceActorContext, rawInput: DceDeclarationInput): Promise<DceDeclarationView> {
    assertShape(rawInput);
    const input = normalized(rawInput);
    const scope = this.scopeOf(ctx);
    return this.deps.backend.transaction(scope, async (tx) => {
      const id = this.ids();
      const resolved = await resolveDce(this.deps.backend, tx, scope, { ...input, id }, ctx.reachesParty);
      assertDceDeclaration(resolved);
      const at = this.deps.clock.now().toISOString();
      const declaration: DceDeclaration = { ...input, id, totalCents: dceTotalCents(input.items), createdBy: ctx.actorId, createdAt: at, updatedAt: at };
      await this.deps.backend.declarations.insert(tx, scope, declaration);
      await ctx.audit({
        action: 'fiscal.dce.declaration.create', resource: 'fiscal_content_declaration', recordId: id,
        summary: 'Declaração de conteúdo criada.', after: { emitterRole: input.emitterRole, itemCount: input.items.length, totalCents: declaration.totalCents, factDate: input.factDate },
      }, tx);
      return { ...declaration, locked: false };
    });
  }

  async replace(ctx: DceActorContext, id: string, rawInput: DceDeclarationInput): Promise<DceDeclarationView> {
    assertShape(rawInput);
    const input = normalized(rawInput);
    const scope = this.scopeOf(ctx);
    return this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.deps.backend.declarations.find(tx, scope, id, ctx.ownOnly ? ctx.actorId : undefined);
      if (!current) throw new DceError('DCE_DECLARATION_NOT_FOUND');
      if (await this.deps.backend.declarations.isLocked(tx, scope, current.id)) throw new DceError('DCE_DECLARATION_LOCKED');
      const resolved = await resolveDce(this.deps.backend, tx, scope, { ...input, id: current.id },
        (party) => party.id === current.recipientPartyId || party.id === current.senderPartyId || ctx.reachesParty?.(party) !== false);
      assertDceDeclaration(resolved);
      const totalCents = dceTotalCents(input.items);
      const updated = await this.deps.backend.declarations.replace(tx, scope, current.id, input, totalCents, ctx.actorId, this.deps.clock.now().toISOString());
      if (!updated) throw new DceError('DCE_DECLARATION_NOT_FOUND');
      await ctx.audit({
        action: 'fiscal.dce.declaration.replace', resource: 'fiscal_content_declaration', recordId: current.id,
        summary: 'Declaração de conteúdo alterada.', after: { emitterRole: input.emitterRole, itemCount: input.items.length, totalCents, factDate: input.factDate },
      }, tx);
      return { ...updated, locked: false };
    });
  }

  async get(ctx: DceActorContext, id: string): Promise<DceDeclarationView> {
    const scope = this.scopeOf(ctx);
    return this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.deps.backend.declarations.find(tx, scope, id, ctx.ownOnly ? ctx.actorId : undefined);
      if (!found) throw new DceError('DCE_DECLARATION_NOT_FOUND');
      return { ...found, locked: await this.deps.backend.declarations.isLocked(tx, scope, found.id) };
    });
  }

  async list(ctx: DceActorContext, query: DceListQuery): Promise<{ rows: DceDeclaration[]; total: number }> {
    const scope = this.scopeOf(ctx);
    return this.deps.backend.transaction(scope, (tx) => this.deps.backend.declarations.list(tx, scope, query, ctx.ownOnly ? ctx.actorId : undefined));
  }

  /**
   * Prévia da DC-e: o que vai ser declarado, o `previewHash` que a emissão exige, os erros e avisos com a fonte, e o
   * credenciamento do papel. Não envia nada. CPF sempre mascarado.
   */
  async preview(ctx: DceActorContext, id: string): Promise<DcePreview> {
    const scope = this.scopeOf(ctx);
    const { declaration, resolved } = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.deps.backend.declarations.find(tx, scope, id, ctx.ownOnly ? ctx.actorId : undefined);
      if (!found) throw new DceError('DCE_DECLARATION_NOT_FOUND');
      return { declaration: found, resolved: await resolveDce(this.deps.backend, tx, scope, found) };
    });
    const issues = validateDce(resolved);
    // FIX-O15 (item 5 da auditoria): a pergunta ao emissor (capacidades por HTTP) depois de fechar a transação.
    const status = await dceRoleStatus(this.deps.capabilities, scope, declaration.establishmentId, resolved.emitterRole);
    const emitterUnavailable = status === EMITTER_UNAVAILABLE;
    const credentialed = emitterUnavailable ? null : status;
    return {
      declarationId: declaration.id,
      establishmentId: declaration.establishmentId,
      previewHash: dcePreviewHash(resolved),
      factDate: resolved.factDate,
      totalCents: dceTotalCents(resolved.items),
      items: resolved.items.map((item, index) => ({
        nItem: index + 1, description: item.description, quantityDec: item.quantityDec, unitValueCents: item.unitValueCents, valueCents: safeValue(item),
      })),
      sender: { name: resolved.sender.name, document: maskedDceDocument(resolved.sender) },
      recipient: { name: resolved.recipient.name, document: maskedDceDocument(resolved.recipient) },
      issues,
      canEmit: credentialed === true && !issues.some((issue) => issue.severity === 'erro'),
      role: {
        role: resolved.emitterRole, credentialed, emitterUnavailable,
        step: credentialed === true || emitterUnavailable ? null : DCE_CREDENTIAL_STEPS[resolved.emitterRole],
      },
      notice: DCE_NOTICE,
    };
  }
}

function safeValue(item: DceDeclaration['items'][number]): number {
  try {
    return dceItemValueCents(item);
  } catch {
    return 0;
  }
}
