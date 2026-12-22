import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { InMemoryTerminalRepository, PostgresTerminalRepository, translateTerminalError } from './terminal.repository.js';
import { RESERVED_TERMINAL_CODE, TERMINAL_CODE, TERMINAL_LOCATION_MESSAGES, TerminalError } from './terminal.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InMemoryTerminalOptions, TerminalRepository } from './terminal.repository.js';
import type { PosTerminal, TerminalEditable, TerminalInput, TerminalPatch, TerminalRow, TerminalScope } from './terminal.types.js';

/**
 * F5-D1 (ADR-0008 §2.1): regras dos terminais do PDV que não dependem de HTTP. Quem pode o quê é decidido na rota
 * (`plugins/pos-terminals.ts`: ver = `pos.view`; criar e alterar = `pos.approve`, da empresa inteira).
 *
 * - Toda escrita roda numa transação da empresa (dz23_app, RLS da empresa e das unidades da sessão), com o evento da
 *   trilha na MESMA transação (`pos.terminal.created`, `pos.terminal.updated`).
 * - Criação idempotente: a chave vira o id (HKDF de empresa + pessoa + chave) e o hash do pedido normalizado fica gravado;
 *   a mesma chave com os mesmos dados devolve o mesmo (200); com outros dados, 409 POS_TERMINAL_IDEMPOTENCY_CONFLICT.
 * - Alteração trava a linha do terminal (`FOR UPDATE`); desativar com turno aberto ou em fechamento → 409.
 * - Código em maiúsculas, único na empresa; `CAIXA-1…` é reservado ao "Caixa 1" do caminho antigo.
 */
export interface TerminalBackend<Tx = unknown> {
  readonly repository: TerminalRepository<Tx>;
  transaction<T>(scope: TerminalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresTerminalBackend(database: DatabaseService): TerminalBackend<DatabaseTransaction> {
  return {
    repository: new PostgresTerminalRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryTerminalBackend = TerminalBackend<unknown> & { readonly memory: InMemoryTerminalRepository };

export function inMemoryTerminalBackend(options: InMemoryTerminalOptions = {}): InMemoryTerminalBackend {
  const repository = new InMemoryTerminalRepository(options);
  return {
    repository,
    transaction: async (_scope, work) => work(undefined),
    auditTransaction: () => undefined,
    memory: repository,
  };
}

export type TerminalAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
export type TerminalActorContext = { scope: TerminalScope; actorId: string; audit: TerminalAuditWriter };
export type TerminalCreated = { terminal: PosTerminal; replayed: boolean };

const ID_INFO = 'dz23:f5:pos-terminal-create:v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Id do terminal criado com a chave: mesma empresa + pessoa + chave → mesmo id. */
export function idempotentTerminalId(scope: TerminalScope, actorId: string, idempotencyKey: string): string {
  return deterministicUuid(ID_INFO, [scope.tenantId, scope.companyId, actorId, idempotencyKey]);
}

export function toTerminal(row: TerminalRow): PosTerminal {
  return {
    id: row.id, companyId: row.companyId, businessUnitId: row.businessUnitId, establishmentId: row.establishmentId, name: row.name, code: row.code,
    defaultLocationId: row.defaultLocationId, active: row.active, isLegacyDefault: row.isLegacyDefault, createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const invalid = (message: string) => new TerminalError('POS_TERMINAL_INVALID', message);

function nameOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('Nome do terminal: informe um nome (por exemplo, Caixa 2).');
  const name = value.trim();
  if (name.length > 80) throw invalid('Nome do terminal: use até 80 caracteres.');
  return name;
}

function codeOf(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!TERMINAL_CODE.test(code)) throw invalid('Código do terminal: use até 40 letras, números, hífen ou sublinhado, começando por letra ou número.');
  if (RESERVED_TERMINAL_CODE.test(code)) throw new TerminalError('POS_TERMINAL_CODE_RESERVED');
  return code;
}

function optionalId(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid(`${label}: use um id no formato UUID.`);
  return value.toLowerCase();
}

/** JSON com as chaves em ordem: o hash do pedido não depende da ordem dos campos. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((field) => `${JSON.stringify(field)}:${canonical((value as Record<string, unknown>)[field])}`).join(',')}}`;
}

const requestHashOf = (values: object) => createHash('sha256').update(canonical(values)).digest('hex');

function auditView(row: TerminalRow): Record<string, unknown> {
  return {
    name: row.name, code: row.code, businessUnitId: row.businessUnitId, establishmentId: row.establishmentId, defaultLocationId: row.defaultLocationId,
    active: row.active,
  };
}

export class TerminalService<Tx = unknown> {
  constructor(private readonly backend: TerminalBackend<Tx>) {}

  list(scope: TerminalScope): Promise<PosTerminal[]> {
    return this.run(scope, async (tx) => (await this.backend.repository.list(tx, scope)).map(toTerminal));
  }

  get(scope: TerminalScope, id: string): Promise<PosTerminal> {
    return this.run(scope, async (tx) => toTerminal(await this.findRow(tx, scope, id)));
  }

  async create(ctx: TerminalActorContext, input: TerminalInput, idempotencyKey: string): Promise<TerminalCreated> {
    const values = this.normalizeCreate(input);
    const requestHash = requestHashOf(values);
    const id = idempotentTerminalId(ctx.scope, ctx.actorId, idempotencyKey);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const existing = await this.backend.repository.find(tx, ctx.scope, id);
        if (existing) return this.replay(existing, requestHash);
        if (values.businessUnitId && !(await this.backend.repository.businessUnitExists(tx, ctx.scope, values.businessUnitId))) {
          throw new TerminalError('POS_TERMINAL_BUSINESS_UNIT_INVALID');
        }
        if (values.establishmentId && !(await this.backend.repository.establishmentActive(tx, ctx.scope, values.establishmentId))) {
          throw new TerminalError('POS_TERMINAL_ESTABLISHMENT_INVALID');
        }
        if (values.defaultLocationId) await this.assertLocation(tx, ctx.scope, values.defaultLocationId, values.businessUnitId, true);
        const created = await this.backend.repository.insert(tx, ctx.scope, id, { ...values, createRequestSha256: requestHash }, ctx.actorId);
        await ctx.audit({
          action: 'pos.terminal.created', resource: 'pos_terminals', recordId: created.id, scope: ctx.scope,
          summary: `Terminal de caixa cadastrado: ${created.name} (${created.code})`, after: auditView(created),
        }, this.backend.auditTransaction(tx));
        return { terminal: toTerminal(created), replayed: false };
      });
    } catch (error) {
      const translated = translateTerminalError(error);
      // Corrida com a mesma chave: o segundo esbarra na chave primária (ou no código único) e devolve o do primeiro.
      const race = !(translated instanceof TerminalError) || translated.code === 'POS_TERMINAL_CODE_TAKEN';
      if (!race) throw translated;
      const winner = await this.run(ctx.scope, (tx) => this.backend.repository.find(tx, ctx.scope, id)).catch(() => null);
      if (!winner) throw translated;
      return this.replay(winner, requestHash);
    }
  }

  update(ctx: TerminalActorContext, id: string, patch: TerminalPatch): Promise<PosTerminal> {
    const changes = this.normalizePatch(patch);
    if (Object.keys(changes).length === 0) return Promise.reject(new TerminalError('POS_TERMINAL_PATCH_EMPTY'));
    return this.run(ctx.scope, async (tx) => {
      const before = await this.backend.repository.lock(tx, ctx.scope, id);
      if (!before) throw new TerminalError('POS_TERMINAL_NOT_FOUND');
      if (changes.establishmentId && changes.establishmentId !== before.establishmentId
          && !(await this.backend.repository.establishmentActive(tx, ctx.scope, changes.establishmentId))) {
        throw new TerminalError('POS_TERMINAL_ESTABLISHMENT_INVALID');
      }
      if (changes.defaultLocationId) {
        await this.assertLocation(tx, ctx.scope, changes.defaultLocationId, before.businessUnitId, changes.defaultLocationId !== before.defaultLocationId);
      }
      // Junção F5 onda 2 (FIX-F5-O1): o "Caixa 1" do caminho antigo não é desativado (o banco também recusa).
      if (changes.active === false && before.active && before.isLegacyDefault) throw new TerminalError('POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN');
      if (changes.active === false && before.active && (await this.backend.repository.hasOpenShift(tx, ctx.scope, before.id))) {
        throw new TerminalError('POS_TERMINAL_HAS_OPEN_SHIFT');
      }
      const after = await this.backend.repository.update(tx, ctx.scope, before.id, changes, ctx.actorId);
      await ctx.audit({
        action: 'pos.terminal.updated', resource: 'pos_terminals', recordId: after.id, scope: ctx.scope,
        summary: `Terminal de caixa alterado: ${after.name} (${after.code})`, before: auditView(before), after: auditView(after),
      }, this.backend.auditTransaction(tx));
      return toTerminal(after);
    });
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  private replay(existing: TerminalRow, requestHash: string): TerminalCreated {
    if (existing.createRequestSha256 !== requestHash) throw new TerminalError('POS_TERMINAL_IDEMPOTENCY_CONFLICT');
    return { terminal: toTerminal(existing), replayed: true };
  }

  private normalizeCreate(input: TerminalInput) {
    return {
      name: nameOf(input.name),
      code: codeOf(input.code),
      businessUnitId: optionalId(input.businessUnitId, 'Unidade de negócio'),
      establishmentId: optionalId(input.establishmentId, 'Estabelecimento'),
      defaultLocationId: optionalId(input.defaultLocationId, 'Depósito padrão'),
    };
  }

  private normalizePatch(patch: TerminalPatch): Partial<TerminalEditable> {
    const changes: Partial<TerminalEditable> = {};
    if (patch.name !== undefined) changes.name = nameOf(patch.name);
    if (patch.establishmentId !== undefined) changes.establishmentId = optionalId(patch.establishmentId, 'Estabelecimento');
    if (patch.defaultLocationId !== undefined) changes.defaultLocationId = optionalId(patch.defaultLocationId, 'Depósito padrão');
    if (patch.active !== undefined) {
      if (typeof patch.active !== 'boolean') throw invalid('Ativo: use verdadeiro ou falso.');
      changes.active = patch.active;
    }
    return changes;
  }

  /**
   * FIX-O10A (M-01, decisão 20 do plano F5): a venda do caixa baixa o estoque do depósito padrão do terminal; ele só pode ser
   * da MESMA unidade do terminal (terminal sem unidade: depósito sem unidade). Inexistente nesta empresa → 422; desativado →
   * 422 só ao escolher (`chosen`: criar ou trocar), para mudar o nome de um terminal antigo sem trocar o depósito. O banco
   * recusa de novo (gatilho da 20261213001400).
   */
  private async assertLocation(tx: Tx, scope: TerminalScope, locationId: string, terminalUnitId: string | null, chosen: boolean): Promise<void> {
    const location = await this.backend.repository.location(tx, scope, locationId);
    if (!location) throw new TerminalError('POS_TERMINAL_LOCATION_INVALID');
    if (location.businessUnitId !== terminalUnitId) {
      throw new TerminalError('POS_TERMINAL_LOCATION_INVALID', TERMINAL_LOCATION_MESSAGES.otherUnit, { terminalBusinessUnitId: terminalUnitId, locationBusinessUnitId: location.businessUnitId });
    }
    if (chosen && !location.active) throw new TerminalError('POS_TERMINAL_LOCATION_INVALID', TERMINAL_LOCATION_MESSAGES.inactive);
  }

  private async findRow(tx: Tx, scope: TerminalScope, id: string): Promise<TerminalRow> {
    const row = await this.backend.repository.find(tx, scope, id);
    if (!row) throw new TerminalError('POS_TERMINAL_NOT_FOUND');
    return row;
  }

  private async run<T>(scope: TerminalScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateTerminalError(error);
    }
  }
}
