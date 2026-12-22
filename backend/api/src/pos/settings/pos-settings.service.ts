import { InMemoryPosSettingsRepository, PostgresPosSettingsRepository } from './pos-settings.repository.js';
import { PosSettingsError } from './pos-settings.types.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InMemoryPosSettingsOptions, PosSettingsRepository } from './pos-settings.repository.js';
import type {
  PosSettings,
  PosSettingsActorContext,
  PosSettingsInput,
  PosSettingsRow,
  PosSettingsScope,
  PosSettingsValues,
  ScaleLabelFormat,
} from './pos-settings.types.js';

/**
 * Correção O8 (P-D7-c): regras de Configurações › Caixa que não dependem de HTTP (quem pode o quê é decidido na rota:
 * ler = `pos.view`; gravar = `pos.approve` da empresa inteira).
 *
 * Gravar é UMA transação da empresa: T1 `FOR UPDATE` na linha da empresa (o documento) → confere a versão (`updated_at`) →
 * grava (ou cria a linha, `ON CONFLICT` com alvo) → trilha `pos.settings.updated` na MESMA transação. Versão velha → 409
 * POS_SETTINGS_STALE. Repetição (resposta perdida, clique duplo): se o gravado JÁ É o pedido, devolve o gravado
 * (`replayed: true`, sem nova trilha) — o efeito pedido está no banco; com outros valores, 409.
 */
export interface PosSettingsBackend<Tx = unknown> {
  readonly repository: PosSettingsRepository<Tx>;
  transaction<T>(scope: PosSettingsScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresPosSettingsBackend(database: DatabaseService): PosSettingsBackend<DatabaseTransaction> {
  return {
    repository: new PostgresPosSettingsRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryPosSettingsBackend = PosSettingsBackend<unknown> & { readonly memory: InMemoryPosSettingsRepository };

export function inMemoryPosSettingsBackend(options: InMemoryPosSettingsOptions = {}): InMemoryPosSettingsBackend {
  const repository = new InMemoryPosSettingsRepository(options);
  return { repository, transaction: async (_scope, work) => work(undefined), auditTransaction: () => undefined, memory: repository };
}

export type PosSettingsSaved = { settings: PosSettings; replayed: boolean };

/** Código EAN-13 com prefixo "2": posições 1 a 11 (0 é o "2"; 12 é o verificador). */
const FIRST_POSITION = 1;
const LAST_POSITION = 11;
const DEFAULTS: PosSettingsValues = { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null };
const STORED = /^kind=(preco|peso);codigo=(\d{1,2}),(\d{1,2});valor=(\d{1,2}),(\d{1,2})$/u;

const invalid = (message: string) => new PosSettingsError('POS_SETTINGS_INVALID', message);

/** Confere o formato da etiqueta (inteiros, dentro das posições 1–11, código e valor sem se sobrepor). */
export function validateScaleLabelFormat(format: ScaleLabelFormat): ScaleLabelFormat {
  if (format.kind !== 'preco' && format.kind !== 'peso') throw invalid('Etiqueta de balança: escolha "preço" ou "peso".');
  const parts = [['código', format.codeStart, format.codeLength], ['valor', format.valueStart, format.valueLength]] as const;
  for (const [label, start, length] of parts) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length < 1 || start < FIRST_POSITION || start + length - 1 > LAST_POSITION) {
      throw invalid(`Etiqueta de balança: o ${label} tem de ficar entre a 2ª e a 12ª posição do código de barras (a 1ª é o "2" e a 13ª é o verificador).`);
    }
  }
  const codeEnd = format.codeStart + format.codeLength - 1;
  const valueEnd = format.valueStart + format.valueLength - 1;
  if (format.codeStart <= valueEnd && format.valueStart <= codeEnd) {
    throw invalid('Etiqueta de balança: o código do produto e o valor não podem ocupar as mesmas posições. Ajuste o início ou o tamanho.');
  }
  return { kind: format.kind, codeStart: format.codeStart, codeLength: format.codeLength, valueStart: format.valueStart, valueLength: format.valueLength };
}

/** Texto gravado (≤ 60 caracteres, o CHECK da coluna): `kind=preco;codigo=1,5;valor=7,5`. */
export function serializeScaleLabelFormat(format: ScaleLabelFormat): string {
  return `kind=${format.kind};codigo=${format.codeStart},${format.codeLength};valor=${format.valueStart},${format.valueLength}`;
}

/** Texto do banco → objeto; texto fora da gramática (gravado por fora) volta como `null` (a tela usa o padrão). */
export function parseScaleLabelFormat(text: string | null): ScaleLabelFormat | null {
  if (text === null) return null;
  const match = STORED.exec(text.trim());
  if (!match) return null;
  const format = { kind: match[1] as ScaleLabelFormat['kind'], codeStart: Number(match[2]), codeLength: Number(match[3]), valueStart: Number(match[4]), valueLength: Number(match[5]) };
  try {
    return validateScaleLabelFormat(format);
  } catch {
    return null;
  }
}

function toSettings(row: PosSettingsRow | null): PosSettings {
  if (!row) return { ...DEFAULTS, scaleLabelFormat: null, updatedAt: null };
  return { offlineSalesEnabled: row.offlineSalesEnabled, blindClosing: row.blindClosing, scaleLabelFormat: parseScaleLabelFormat(row.scaleLabelFormat), updatedAt: row.updatedAt };
}

const sameValues = (row: PosSettingsRow, values: PosSettingsValues) =>
  row.offlineSalesEnabled === values.offlineSalesEnabled && row.blindClosing === values.blindClosing && row.scaleLabelFormat === values.scaleLabelFormat;

export class PosSettingsService<Tx = unknown> {
  constructor(private readonly backend: PosSettingsBackend<Tx>) {}

  async get(scope: PosSettingsScope): Promise<PosSettings> {
    return toSettings(await this.backend.transaction(scope, (tx) => this.backend.repository.read(tx, scope)));
  }

  async update(ctx: PosSettingsActorContext, input: PosSettingsInput, idempotencyKey: string): Promise<PosSettingsSaved> {
    const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): use de 16 a 128 caracteres.');
    if (typeof input.offlineSalesEnabled !== 'boolean' || typeof input.blindClosing !== 'boolean') throw invalid('Venda offline e fechamento cego: use sim ou não.');
    const values: PosSettingsValues = {
      offlineSalesEnabled: input.offlineSalesEnabled,
      blindClosing: input.blindClosing,
      scaleLabelFormat: input.scaleLabelFormat === null ? null : serializeScaleLabelFormat(validateScaleLabelFormat(input.scaleLabelFormat)),
    };
    const expected = input.expectedUpdatedAt;
    const { repository } = this.backend;
    return this.backend.transaction(ctx.scope, async (tx) => {
      // T1 — a linha da empresa (o documento desta operação).
      let current = await repository.lock(tx, ctx.scope);
      if (!current) {
        if (expected !== null) throw new PosSettingsError('POS_SETTINGS_STALE');
        const created = await repository.insert(tx, ctx.scope, values, ctx.actorId);
        if (created) {
          await this.audit(ctx, tx, key, null, created);
          return { settings: toSettings(created), replayed: false };
        }
        // Outra transação criou a linha entre a leitura e a inserção: segue a conferência da versão contra ela.
        current = await repository.lock(tx, ctx.scope);
        if (!current) throw new PosSettingsError('POS_SETTINGS_STALE');
      }
      if (current.updatedAt !== expected) {
        if (sameValues(current, values)) return { settings: toSettings(current), replayed: true };
        throw new PosSettingsError('POS_SETTINGS_STALE');
      }
      if (sameValues(current, values)) return { settings: toSettings(current), replayed: false };
      const updated = await repository.update(tx, ctx.scope, values, current.updatedAt, ctx.actorId);
      if (!updated) throw new PosSettingsError('POS_SETTINGS_STALE');
      await this.audit(ctx, tx, key, current, updated);
      return { settings: toSettings(updated), replayed: false };
    });
  }

  private async audit(ctx: PosSettingsActorContext, tx: Tx, key: string, before: PosSettingsRow | null, after: PosSettingsRow): Promise<void> {
    const view = (row: PosSettingsRow | null) => {
      const settings = toSettings(row);
      return { offlineSalesEnabled: settings.offlineSalesEnabled, blindClosing: settings.blindClosing, scaleLabelFormat: settings.scaleLabelFormat };
    };
    await ctx.audit({
      action: 'pos.settings.updated', resource: 'pos_settings', recordId: `${ctx.scope.tenantId}:${ctx.scope.companyId}`,
      scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId },
      summary: `Configurações do caixa gravadas: venda offline ${after.offlineSalesEnabled ? 'ligada' : 'desligada'}, fechamento cego ${after.blindClosing ? 'ligado' : 'desligado'}`,
      before: view(before), after: { ...view(after), idempotencyKey: key },
    }, this.backend.auditTransaction(tx));
  }
}
