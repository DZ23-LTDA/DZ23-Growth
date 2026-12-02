import { hkdfSync } from 'node:crypto';

import { sql } from 'drizzle-orm';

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

/** F2-C3: padrões da pessoa que apontam para outro domínio (preços). */
export type PartyDefaultField = 'defaultPriceListId' | 'defaultSalespersonId';
export type PartyDefaultRefs = Partial<Record<PartyDefaultField, string>>;

/**
 * F2-C3 (achado da auditoria da onda 1): confere, na transação da escrita, que a tabela de preço e o
 * vendedor padrão existem (não excluídos) NA EMPRESA. Devolve os campos que não existem. No Postgres
 * a FK composta da migração 000950 é a última linha.
 */
export interface PartyDefaultsChecker<Tx = unknown> {
  missingDefaults(tx: Tx, scope: PartyScope, refs: PartyDefaultRefs): Promise<PartyDefaultField[]>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Postgres: lê `price_lists` e `salespeople` na transação da escrita (RLS da empresa). */
export const postgresPartyDefaults: PartyDefaultsChecker<DatabaseTransaction> = {
  async missingDefaults(tx, scope, refs) {
    const missing: PartyDefaultField[] = [];
    if (refs.defaultPriceListId !== undefined) {
      const found = UUID_PATTERN.test(refs.defaultPriceListId) ? await tx.execute(sql`
        SELECT 1 FROM public.price_lists
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${refs.defaultPriceListId}::uuid AND deleted_at IS NULL
      `) : { rows: [] };
      if (found.rows.length === 0) missing.push('defaultPriceListId');
    }
    if (refs.defaultSalespersonId !== undefined) {
      const found = UUID_PATTERN.test(refs.defaultSalespersonId) ? await tx.execute(sql`
        SELECT 1 FROM public.salespeople
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${refs.defaultSalespersonId}::uuid AND deleted_at IS NULL
      `) : { rows: [] };
      if (found.rows.length === 0) missing.push('defaultSalespersonId');
    }
    return missing;
  },
};

/** Memória: pelas leituras do repositório de preços (C1) — só o que não foi excluído conta. */
export function pricingPartyDefaults(pricing: {
  getPriceList(scope: PartyScope, id: string): Promise<unknown | null>;
  getSalesperson(scope: PartyScope, id: string): Promise<unknown | null>;
}): PartyDefaultsChecker<unknown> {
  return {
    async missingDefaults(_tx, scope, refs) {
      const missing: PartyDefaultField[] = [];
      if (refs.defaultPriceListId !== undefined && !(await pricing.getPriceList(scope, refs.defaultPriceListId))) missing.push('defaultPriceListId');
      if (refs.defaultSalespersonId !== undefined && !(await pricing.getSalesperson(scope, refs.defaultSalespersonId))) missing.push('defaultSalespersonId');
      return missing;
    },
  };
}

/** Sem conferidor: nada é conhecido, então todo padrão informado é recusado (falha fechada). */
const NOTHING_KNOWN: PartyDefaultsChecker<unknown> = {
  async missingDefaults(_tx, _scope, refs) {
    return (Object.keys(refs) as PartyDefaultField[]).filter((field) => refs[field] !== undefined);
  },
};

export interface PartiesStore<Tx = unknown> {
  readonly repository: PartiesRepository<Tx>;
  /** F2-C3: confere os padrões (tabela de preço, vendedor). Ausente: falha fechada. */
  readonly defaults?: PartyDefaultsChecker<Tx>;
  /** Abre a transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, auditoria junto. */
  transaction<T>(scope: PartyScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** A transação do Postgres para a trilha gravar junto; na memória, nenhuma (a trilha grava direto, dentro da unidade). */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function drizzlePartiesStore(database: DatabaseService): PartiesStore<DatabaseTransaction> {
  return {
    repository: new DrizzlePartiesRepository(database),
    defaults: postgresPartyDefaults,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryPartiesStore = PartiesStore<unknown> & { readonly repository: InMemoryPartiesRepository };

/**
 * App de teste e desenvolvimento sem banco. Transações em série; a que falha desfaz o que gravou.
 * F2-C3: `defaults` liga a conferência dos padrões ao repositório de preços em memória
 * (`pricingPartyDefaults`); sem ele, todo padrão informado é recusado.
 */
export function inMemoryPartiesStore(repository = new InMemoryPartiesRepository(), defaults: PartyDefaultsChecker<unknown> = NOTHING_KNOWN): InMemoryPartiesStore {
  return {
    repository,
    defaults,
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
  | 'PARTY_DOCUMENT_UNAVAILABLE'
  | 'PARTY_ROLE_REQUIRED'
  | 'PARTY_NOT_FOUND'
  | 'PARTY_IN_USE'
  | 'PARTY_INVALID'
  | 'PARTY_PATCH_EMPTY'
  | 'PARTY_IDEMPOTENCY_KEY_REUSED'
  | 'PARTY_DEFAULT_PRICE_LIST_NOT_FOUND'
  | 'PARTY_DEFAULT_SALESPERSON_NOT_FOUND'
  | 'PARTY_ANONYMIZED';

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

/** Pessoa com venda, contrato ou oportunidade: 409 com a orientação de inativar. */
export function partyInUse(): PartyApiError {
  return new PartyApiError(409, 'PARTY_IN_USE', 'Esta pessoa tem vendas. Inative em vez de excluir.');
}

/**
 * F2-FIX7 (H3, LGPD): pessoa anonimizada (`anonymized_at`) só é lida; alterar, trocar papéis ou
 * excluir → 409. Conferido antes da transação e de novo na linha travada (anonimizada no meio).
 */
export function partyAnonymized(): PartyApiError {
  return new PartyApiError(409, 'PARTY_ANONYMIZED', 'Este cadastro foi anonimizado a pedido do titular (LGPD) e não pode mais ser alterado nem excluído. Para atender o mesmo cliente de novo, crie um cadastro novo.');
}

function assertNotAnonymized(party: Pick<Party, 'anonymizedAt'>): void {
  if (typeof party.anonymizedAt === 'string' && party.anonymizedAt !== '') throw partyAnonymized();
}

/** F2-C3: padrão (tabela de preço ou vendedor) que não existe nesta empresa → 422 com a próxima ação. */
export function partyDefaultNotFound(field: PartyDefaultField): PartyApiError {
  return field === 'defaultPriceListId'
    ? new PartyApiError(422, 'PARTY_DEFAULT_PRICE_LIST_NOT_FOUND', 'A tabela de preço padrão não existe nesta empresa (ou foi excluída). Escolha outra tabela ou deixe em branco.', { field })
    : new PartyApiError(422, 'PARTY_DEFAULT_SALESPERSON_NOT_FOUND', 'O vendedor padrão não existe nesta empresa (ou foi excluído). Escolha outro vendedor ou deixe em branco.', { field });
}

/**
 * F2-FIX2 (decisão): documento que bate no índice único, mas cujo cadastro (ou CPF inteiro) quem pede
 * não pode ver. A unicidade continua (um documento por empresa), mas a resposta NÃO afirma que existe
 * cadastro: 409 genérico, igual para qualquer conflito desse tipo, sem id, nome nem "já existe".
 * Custo: quem não vê o cadastro não ganha o atalho "Abrir cadastro?" e precisa pedir ao administrador.
 */
export function partyDocumentUnavailable(): PartyApiError {
  return new PartyApiError(409, 'PARTY_DOCUMENT_UNAVAILABLE', 'Não foi possível usar este documento. Peça a quem administra os cadastros.');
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
  // Derivação determinística (HKDF-SHA256, 16 bytes): mesma entrada → mesmo id. Não é hash de senha
  // (CodeQL js/insufficient-password-hash): é a chave de idempotência virando identificador.
  const material = `f2-b3:party\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${idempotencyKey}`;
  const hex = Buffer.from(hkdfSync('sha256', material, 'dz23:party-id:v2', '', 16)).toString('hex');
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
  /**
   * F2-FIX2 (LGPD): a pessoa que pede vê o DOCUMENTO deste cadastro inteiro (CPF sem máscara)?
   * Ausente = não (falha fechada): o 409 de documento repetido sai genérico.
   */
  canSeeDocument?: (party: Party) => boolean;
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
        await this.assertDefaults(tx, scope, {
          ...(input.defaultPriceListId ? { defaultPriceListId: input.defaultPriceListId } : {}),
          ...(input.defaultSalespersonId ? { defaultSalespersonId: input.defaultSalespersonId } : {}),
        });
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
    assertNotAnonymized(current);
    const patch = this.prepareUpdate(command, current);
    // Só o padrão que MUDA é conferido (o gravado não trava outra alteração); null limpa.
    const refs: PartyDefaultRefs = {};
    for (const field of ['defaultPriceListId', 'defaultSalespersonId'] as const) {
      const next = patch[field];
      if (typeof next === 'string' && next !== current[field]) refs[field] = next;
    }
    return this.write(context, id, patch, authorize, (before, after) => ({
      action: 'party.update',
      resource: 'parties',
      recordId: id,
      summary: `Cadastro alterado: ${after.name}`,
      before: auditSnapshot(before),
      after: auditSnapshot(after),
      scope: context.scope,
    }), patch.document?.kind ?? current.document?.kind, refs);
  }

  /**
   * F2-FIX2: os papéis novos saem da linha TRAVADA na transação (não de `current`, lido antes):
   * papel dado ou tirado por outra alteração no meio não se perde. `current` só valida o pedido
   * cedo (sem nenhum papel sobrando → 422 antes de abrir a transação).
   */
  async changeRoles(context: PartyWriteContext, id: string, current: Party, command: PartyRolesCommand, authorize: PartyAuthorizer): Promise<Party> {
    assertNotAnonymized(current);
    nextRoles(current.roles, command);
    return this.write(context, id, (locked) => ({ roles: nextRoles(locked.roles, command) }), authorize, (before, after) => ({
      action: 'party.roles',
      resource: 'parties',
      recordId: id,
      summary: `Papéis do cadastro ${after.name}: ${rolesLabel(after.roles)}`,
      before: { roles: before.roles },
      after: { roles: after.roles },
      scope: context.scope,
    }), current.document?.kind);
  }

  /**
   * Exclusão lógica. Pessoa com vendas, contratos ou oportunidades: 409 (inativar em vez de excluir).
   * F2-FIX15: "em uso" é conferido DENTRO da transação, depois de travar a pessoa (FOR UPDATE): venda
   * concorrente que já pegou a trava da pessoa termina antes e é vista; a que chega depois espera e o
   * banco a recusa (pessoa excluída, gatilho trg_*_party_alive). O gatilho trg_parties_delete_guard
   * ainda recusa no banco (PARTY_IN_USE → mesmo 409) se algo escapar daqui.
   */
  async remove(context: PartyWriteContext, current: Party, authorize: PartyAuthorizer): Promise<void> {
    assertNotAnonymized(current);
    try {
      await this.store.transaction(context.scope, async (tx) => {
        // Trava e relê dentro da transação: a decisão vale para o estado que será excluído.
        const { before } = await this.store.repository.update(tx, context.scope, current.id, {}, context.actorId);
        assertNotAnonymized(before);
        authorize(before);
        if (await this.store.repository.isReferenced(context.scope, current.id, tx)) throw partyInUse();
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
    patch: PartyPatch | ((locked: Party) => PartyPatch),
    authorize: PartyAuthorizer,
    event: (before: Party, after: Party) => AuditEvent,
    documentKind: PartyDocument['kind'] | undefined,
    refs: PartyDefaultRefs = {},
  ): Promise<Party> {
    try {
      return await this.store.transaction(context.scope, async (tx) => {
        await this.assertDefaults(tx, context.scope, refs);
        // Alteração que depende do estado gravado: trava e relê (update vazio), depois calcula.
        const resolved = typeof patch === 'function'
          ? patch((await this.store.repository.update(tx, context.scope, id, {}, context.actorId)).before)
          : patch;
        const { before, after } = await this.store.repository.update(tx, context.scope, id, resolved, context.actorId);
        // F2-FIX7: `before` é a linha travada; anonimizada no meio → 409 e a transação desfaz tudo.
        assertNotAnonymized(before);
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

  /** F2-C3: padrões informados precisam existir (não excluídos) na empresa, na transação da escrita. */
  private async assertDefaults(tx: Tx, scope: PartyScope, refs: PartyDefaultRefs): Promise<void> {
    if (refs.defaultPriceListId === undefined && refs.defaultSalespersonId === undefined) return;
    const checker = (this.store.defaults ?? NOTHING_KNOWN) as PartyDefaultsChecker<Tx>;
    const [missing] = await checker.missingDefaults(tx, scope, refs);
    if (missing) throw partyDefaultNotFound(missing);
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
        // Só quem vê o cadastro E o documento dele inteiro recebe "já existe" com o atalho.
        if (existing && context.canSee(existing) && context.canSeeDocument?.(existing) === true) {
          return new PartyApiError(409, 'PARTY_DOCUMENT_DUPLICATE', `Já existe um cadastro com este ${label}. Abrir cadastro?`, {
            existingId: existing.id,
            existingName: existing.name,
          });
        }
        return partyDocumentUnavailable();
      }
      case 'PARTY_INVALID':
        if (error.field === 'document') return new PartyApiError(400, 'PARTY_DOCUMENT_INVALID', error.message, { field: 'document' });
        if (error.field === 'roles') return partyRoleRequired();
        if (error.field === 'defaultPriceListId' || error.field === 'defaultSalespersonId') return partyDefaultNotFound(error.field);
        return new PartyApiError(400, 'PARTY_INVALID', error.message, error.field ? { field: error.field } : {});
      case 'PARTY_ID_CONFLICT':
        return new PartyApiError(409, 'PARTY_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada. Recarregue a tela e envie de novo.');
      case 'PARTY_IN_USE':
        return partyInUse();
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
