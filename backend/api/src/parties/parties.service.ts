import { createHash } from 'node:crypto';

import { normalizePersonDocument } from '../../../shared/src/person-document.js';
import { isUf, validateStateRegistration } from '../../../shared/src/state-registration.js';
import { InMemoryPartiesRepository } from './in-memory-parties.repository.js';
import { DrizzlePartiesRepository } from './parties.repository.js';
import { PARTY_ROLES, PartiesRepositoryError } from './parties.types.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  PartiesRepository,
  Party,
  PartyDocument,
  PartyInput,
  PartyKind,
  PartyListQuery,
  PartyListResult,
  PartyPatch,
  PartyRole,
  PartyScope,
} from './parties.types.js';

/**
 * F2-B3: regras da API de pessoas que não dependem de HTTP — documento com dígito verificador (A4),
 * inscrição estadual pela UF (A4), papéis, idempotência da criação, transação com a auditoria e
 * tradução dos erros do repositório (B1) para `{ code, message }` com a próxima ação.
 *
 * A permissão (perfil de acesso) é decidida pela rota (`routes/parties/party-access.ts`); o serviço
 * recebe de volta só o que precisa: `canSee` (para não revelar no 409 quem a pessoa não pode ver) e
 * `authorize` (reconfere, DENTRO da transação, com a pessoa travada, quem altera ou exclui).
 */

/* ------------------------------------------------------------------------------------------------
 * Unidade de trabalho: o mesmo contrato para o Postgres e para a memória.
 * ---------------------------------------------------------------------------------------------- */

export interface PartiesStore<Tx = unknown> {
  readonly repository: PartiesRepository<Tx>;
  /** Abre a transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, auditoria junto. */
  transaction<T>(scope: PartyScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** A transação do Postgres para a trilha gravar junto; na memória, nenhuma (a trilha grava direto, dentro da unidade). */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function drizzlePartiesStore(database: DatabaseService): PartiesStore<DatabaseTransaction> {
  return {
    repository: new DrizzlePartiesRepository(database),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryPartiesStore = PartiesStore<unknown> & { readonly repository: InMemoryPartiesRepository };

/** App de teste e desenvolvimento sem banco. Transações em série; a que falha desfaz o que gravou. */
export function inMemoryPartiesStore(repository = new InMemoryPartiesRepository()): InMemoryPartiesStore {
  return {
    repository,
    transaction: (_scope, work) => repository.transaction(work),
    auditTransaction: () => undefined,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Erros da API
 * ---------------------------------------------------------------------------------------------- */

export type PartyApiErrorCode =
  | 'PARTY_DOCUMENT_INVALID'
  | 'PARTY_IE_INVALID'
  | 'PARTY_DOCUMENT_DUPLICATE'
  | 'PARTY_ROLE_REQUIRED'
  | 'PARTY_NOT_FOUND'
  | 'PARTY_IN_USE'
  | 'PARTY_INVALID'
  | 'PARTY_PATCH_EMPTY'
  | 'PARTY_IDEMPOTENCY_KEY_REUSED';

/** `{ code, message }` (+ `details`) com status HTTP; o tratador de erros da API devolve como veio. */
export class PartyApiError extends Error {
  readonly expose = true;

  constructor(
    readonly statusCode: number,
    readonly code: PartyApiErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PartyApiError';
  }
}

export function partyNotFound(): PartyApiError {
  return new PartyApiError(404, 'PARTY_NOT_FOUND', 'Cadastro não encontrado. Confira o endereço ou volte para a lista.');
}

export function partyRoleRequired(): PartyApiError {
  return new PartyApiError(422, 'PARTY_ROLE_REQUIRED', 'Escolha ao menos um papel: cliente, fornecedor ou transportadora.');
}

function documentLabel(kind: PartyDocument['kind'] | undefined): string {
  return kind === 'cpf' ? 'CPF' : kind === 'cnpj' ? 'CNPJ' : 'documento';
}

/* ------------------------------------------------------------------------------------------------
 * Documento e inscrição estadual (A4)
 * ---------------------------------------------------------------------------------------------- */

/**
 * CPF ou CNPJ (numérico ou alfanumérico), com ou sem máscara, com dígito verificador conferido.
 * O tipo de pessoa decide qual vale: física usa CPF, jurídica CNPJ, estrangeira nenhum.
 */
export function parsePartyDocument(kind: PartyKind, raw: string): PartyDocument {
  if (kind === 'estrangeiro') {
    throw new PartyApiError(400, 'PARTY_DOCUMENT_INVALID', 'Pessoa estrangeira não leva CPF nem CNPJ. Apague o documento ou troque o tipo de pessoa.');
  }
  const document = normalizePersonDocument(raw);
  const expected = kind === 'pf' ? 'cpf' : 'cnpj';
  if (!document) {
    throw new PartyApiError(400, 'PARTY_DOCUMENT_INVALID', `${documentLabel(expected)} inválido. Confira os números (o dígito verificador não bate).`, { kind: expected });
  }
  if (document.kind !== expected) {
    throw new PartyApiError(400, 'PARTY_DOCUMENT_INVALID', kind === 'pf'
      ? 'Pessoa física usa CPF. Troque o documento ou marque como pessoa jurídica.'
      : 'Pessoa jurídica usa CNPJ. Troque o documento ou marque como pessoa física.', { kind: expected });
  }
  return document;
}

/** Inscrição estadual pela regra da UF (SINTEGRA, A4); `ISENTO` vale em qualquer UF. */
export function parseStateRegistration(ie: string, uf: string | null | undefined): { stateRegistration: string; stateRegistrationUf: string } {
  const state = typeof uf === 'string' ? uf.trim().toUpperCase() : '';
  if (!isUf(state)) {
    throw new PartyApiError(400, 'PARTY_IE_INVALID', 'Informe a UF da inscrição estadual (ex.: SP).', { uf: state || null, reason: 'UF_INVALIDA' });
  }
  const result = validateStateRegistration(state, ie);
  if (!result.valid) {
    throw new PartyApiError(400, 'PARTY_IE_INVALID', `Inscrição estadual inválida para ${state}. Confira os números ou use ISENTO.`, { uf: state, reason: result.reason ?? null });
  }
  return { stateRegistration: result.normalized, stateRegistrationUf: state };
}

/* ------------------------------------------------------------------------------------------------
 * Entrada da API (já passou pelo zod da rota)
 * ---------------------------------------------------------------------------------------------- */

export type CreatePartyCommand = Omit<PartyInput, 'id' | 'document' | 'creditStatus' | 'ownerId' | 'importBatchId' | 'isDemo' | 'retentionUntil' | 'legacySource'> & {
  document?: string;
};

export type UpdatePartyCommand = Omit<PartyPatch, 'document' | 'creditStatus' | 'ownerId'> & {
  document?: string | null;
};

export type PartyRolesCommand = { add?: PartyRole[]; remove?: PartyRole[] };

/** Papéis sem repetição, na ordem canônica; vazio → 422. */
export function canonicalRoles(roles: readonly PartyRole[]): PartyRole[] {
  const set = new Set(roles);
  const canonical = PARTY_ROLES.filter((role) => set.has(role));
  if (canonical.length === 0) throw partyRoleRequired();
  return canonical;
}

/**
 * Id do cadastro criado com `idempotencyKey`: derivado de inquilino + empresa + quem cria + chave.
 * A chave primária do banco garante "um cadastro por chave" mesmo sob concorrência (clique duplo);
 * a mesma chave de outra pessoa ou empresa dá outro id (nunca devolve o cadastro de outro).
 */
export function idempotentPartyId(scope: PartyScope, actorId: string, idempotencyKey: string): string {
  const hex = createHash('sha256')
    .update(`f2-b3:party\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${idempotencyKey}`)
    .digest('hex');
  // Formato UUID com versão 8 (RFC 9562, definido pela aplicação) e variante RFC.
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export type PartyAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type PartyWriteContext = {
  scope: PartyScope;
  actorId: string;
  audit: PartyAuditWriter;
  /** A pessoa que pede vê este cadastro? (409 só revela id e nome de quem ela pode ver.) */
  canSee: (party: Party) => boolean;
};

export type PartyAuthorizer = (current: Party) => void;

/** Estado gravado na trilha (o mascaramento de dado pessoal é da trilha, F1-FIX5). */
function auditSnapshot(party: Party): Record<string, unknown> {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = party;
  return rest;
}

const ROLE_LABELS: Readonly<Record<PartyRole, string>> = { customer: 'cliente', supplier: 'fornecedor', carrier: 'transportadora' };

function rolesLabel(roles: readonly PartyRole[]): string {
  return roles.map((role) => ROLE_LABELS[role]).join(', ');
}

export class PartiesService<Tx = unknown> {
  constructor(private readonly store: PartiesStore<Tx>) {}

  get repository(): PartiesRepository<Tx> {
    return this.store.repository;
  }

  list(scope: PartyScope, query: PartyListQuery): Promise<PartyListResult> {
    return this.store.repository.list(scope, query);
  }

  get(scope: PartyScope, id: string): Promise<Party | null> {
    return this.store.repository.get(scope, id);
  }

  /** `null` = não é um CPF nem um CNPJ válido. */
  async findByDocument(scope: PartyScope, raw: string): Promise<Party | null | 'invalid'> {
    const document = normalizePersonDocument(raw);
    if (!document) return 'invalid';
    return this.store.repository.findByDocument(scope, document);
  }

  isReferenced(scope: PartyScope, id: string): Promise<boolean> {
    return this.store.repository.isReferenced(scope, id);
  }

  /**
   * Cria com idempotência: a mesma chave (da mesma pessoa, na mesma empresa) devolve o mesmo cadastro,
   * sem segundo registro nem segundo evento na trilha, inclusive com pedidos simultâneos.
   */
  async create(context: PartyWriteContext, idempotencyKey: string, command: CreatePartyCommand): Promise<{ party: Party; replayed: boolean }> {
    const { scope, actorId } = context;
    const id = idempotentPartyId(scope, actorId, idempotencyKey);
    const replay = await this.replay(context, id);
    if (replay) return { party: replay, replayed: true };

    const input = this.prepareCreate(command);
    try {
      const party = await this.store.transaction(scope, async (tx) => {
        const created = await this.store.repository.create(tx, scope, { ...input, id }, actorId);
        await context.audit({
          action: 'party.create',
          resource: 'parties',
          recordId: created.id,
          summary: `Cadastro criado (${rolesLabel(created.roles)}): ${created.name}`,
          after: auditSnapshot(created),
          scope,
        }, this.store.auditTransaction(tx));
        return created;
      });
      return { party, replayed: false };
    } catch (error) {
      // Corrida com a mesma chave: quem perdeu devolve o cadastro de quem ganhou.
      if (error instanceof PartiesRepositoryError && (error.code === 'PARTY_ID_CONFLICT' || (error.code === 'PARTY_DOCUMENT_DUPLICATE' && error.existingId === id))) {
        const winner = await this.replay(context, id);
        if (winner) return { party: winner, replayed: true };
        throw new PartyApiError(409, 'PARTY_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada num cadastro que não existe mais. Recarregue a tela e envie de novo.');
      }
      throw await this.translate(error, context, input.document?.kind);
    }
  }

  async update(context: PartyWriteContext, id: string, command: UpdatePartyCommand, current: Party, authorize: PartyAuthorizer): Promise<Party> {
    const patch = this.prepareUpdate(command, current);
    return this.write(context, id, patch, authorize, (before, after) => ({
      action: 'party.update',
      resource: 'parties',
      recordId: id,
      summary: `Cadastro alterado: ${after.name}`,
      before: auditSnapshot(before),
      after: auditSnapshot(after),
      scope: context.scope,
    }), patch.document?.kind ?? current.document?.kind);
  }

  async changeRoles(context: PartyWriteContext, id: string, current: Party, command: PartyRolesCommand, authorize: PartyAuthorizer): Promise<Party> {
    const roles = nextRoles(current.roles, command);
    return this.write(context, id, { roles }, authorize, (before, after) => ({
      action: 'party.roles',
      resource: 'parties',
      recordId: id,
      summary: `Papéis do cadastro ${after.name}: ${rolesLabel(after.roles)}`,
      before: { roles: before.roles },
      after: { roles: after.roles },
      scope: context.scope,
    }), current.document?.kind);
  }

  /** Exclusão lógica. Pessoa com vendas, contratos ou oportunidades: 409 (inativar em vez de excluir). */
  async remove(context: PartyWriteContext, current: Party, authorize: PartyAuthorizer): Promise<void> {
    if (await this.store.repository.isReferenced(context.scope, current.id)) {
      throw new PartyApiError(409, 'PARTY_IN_USE', 'Esta pessoa tem vendas. Inative em vez de excluir.');
    }
    try {
      await this.store.transaction(context.scope, async (tx) => {
        // Trava e relê dentro da transação: a decisão vale para o estado que será excluído.
        const { before } = await this.store.repository.update(tx, context.scope, current.id, {}, context.actorId);
        authorize(before);
        await this.store.repository.softDelete(tx, context.scope, current.id, context.actorId);
        await context.audit({
          action: 'party.delete',
          resource: 'parties',
          recordId: current.id,
          summary: `Cadastro excluído: ${before.name}`,
          before: auditSnapshot(before),
          scope: context.scope,
        }, this.store.auditTransaction(tx));
      });
    } catch (error) {
      throw await this.translate(error, context, current.document?.kind);
    }
  }

  private async write(
    context: PartyWriteContext,
    id: string,
    patch: PartyPatch,
    authorize: PartyAuthorizer,
    event: (before: Party, after: Party) => AuditEvent,
    documentKind: PartyDocument['kind'] | undefined,
  ): Promise<Party> {
    try {
      return await this.store.transaction(context.scope, async (tx) => {
        const { before, after } = await this.store.repository.update(tx, context.scope, id, patch, context.actorId);
        // `before` foi lido com a linha travada: se os papéis mudaram desde a checagem da rota, a
        // decisão é refeita aqui e a alteração é desfeita se não valer mais.
        authorize(before);
        await context.audit(event(before, after), this.store.auditTransaction(tx));
        return after;
      });
    } catch (error) {
      throw await this.translate(error, context, documentKind);
    }
  }

  private async replay(context: PartyWriteContext, id: string): Promise<Party | null> {
    const existing = await this.store.repository.get(context.scope, id);
    if (!existing) return null;
    if (!context.canSee(existing)) {
      throw new PartyApiError(409, 'PARTY_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada num cadastro que você não pode mais ver. Recarregue a tela e envie de novo.');
    }
    return existing;
  }

  private prepareCreate(command: CreatePartyCommand): PartyInput & { document?: PartyDocument } {
    const { document: rawDocument, stateRegistration, stateRegistrationUf, ...rest } = command;
    const roles = canonicalRoles(command.roles);
    const input: PartyInput & { document?: PartyDocument } = { ...rest, roles };
    if (rawDocument !== undefined && rawDocument.trim() !== '') input.document = parsePartyDocument(command.kind, rawDocument);
    if (stateRegistration !== undefined && stateRegistration.trim() !== '') {
      Object.assign(input, parseStateRegistration(stateRegistration, stateRegistrationUf));
    } else if (stateRegistrationUf !== undefined && stateRegistrationUf.trim() !== '') {
      input.stateRegistrationUf = stateRegistrationUf;
    }
    return input;
  }

  private prepareUpdate(command: UpdatePartyCommand, current: Party): PartyPatch & { document?: PartyDocument | null } {
    if (Object.keys(command).length === 0) {
      throw new PartyApiError(400, 'PARTY_PATCH_EMPTY', 'Nada para alterar: envie ao menos um campo.');
    }
    const { document: rawDocument, ...rest } = command;
    const patch: PartyPatch & { document?: PartyDocument | null } = { ...rest };
    if (command.roles !== undefined) patch.roles = canonicalRoles(command.roles);
    const kind = command.kind ?? current.kind;
    if (rawDocument === null || (typeof rawDocument === 'string' && rawDocument.trim() === '')) patch.document = null;
    else if (rawDocument !== undefined) patch.document = parsePartyDocument(kind, rawDocument);

    // Inscrição estadual: confere o estado final (o que vem no pedido por cima do que está gravado).
    if (command.stateRegistration !== undefined || command.stateRegistrationUf !== undefined) {
      const ie = command.stateRegistration === undefined ? current.stateRegistration : command.stateRegistration;
      const uf = command.stateRegistrationUf === undefined ? current.stateRegistrationUf : command.stateRegistrationUf;
      if (ie !== null && ie !== undefined && ie.trim() !== '') Object.assign(patch, parseStateRegistration(ie, uf));
    }
    return patch;
  }

  /** Erros do repositório → `{ code, message }` da API. O resto (banco fora, auditoria) segue como está. */
  private async translate(error: unknown, context: PartyWriteContext, documentKind: PartyDocument['kind'] | undefined): Promise<unknown> {
    if (!(error instanceof PartiesRepositoryError)) return error;
    switch (error.code) {
      case 'PARTY_NOT_FOUND':
        return partyNotFound();
      case 'PARTY_DOCUMENT_DUPLICATE': {
        const existing = error.existingId ? await this.store.repository.get(context.scope, error.existingId) : null;
        const label = documentLabel(existing?.document?.kind ?? documentKind);
        if (existing && context.canSee(existing)) {
          return new PartyApiError(409, 'PARTY_DOCUMENT_DUPLICATE', `Já existe um cadastro com este ${label}. Abrir cadastro?`, {
            existingId: existing.id,
            existingName: existing.name,
          });
        }
        return new PartyApiError(409, 'PARTY_DOCUMENT_DUPLICATE', `Já existe um cadastro com este ${label}, que você não tem permissão para ver. Peça acesso a um administrador.`);
      }
      case 'PARTY_INVALID':
        if (error.field === 'document') return new PartyApiError(400, 'PARTY_DOCUMENT_INVALID', error.message, { field: 'document' });
        if (error.field === 'roles') return partyRoleRequired();
        return new PartyApiError(400, 'PARTY_INVALID', error.message, error.field ? { field: error.field } : {});
      case 'PARTY_ID_CONFLICT':
        return new PartyApiError(409, 'PARTY_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada. Recarregue a tela e envie de novo.');
      default:
        return error;
    }
  }
}

/** Papéis depois de acrescentar e tirar; nenhum sobrando → 422. */
export function nextRoles(current: readonly PartyRole[], command: PartyRolesCommand): PartyRole[] {
  const set = new Set<PartyRole>(current);
  for (const role of command.add ?? []) set.add(role);
  for (const role of command.remove ?? []) set.delete(role);
  return canonicalRoles([...set]);
}
