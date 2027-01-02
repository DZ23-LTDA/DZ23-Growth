/**
 * F4-C2: perfil fiscal do estabelecimento, versionado e bi-temporal (ADR-0004 §2.1–§2.3), e a porta das regras por
 * operação. Quem pode o quê é decidido na rota (`plugins/fiscal-profile.ts`, `fiscal_setup` ver/editar/aprovar).
 *
 * Mudança de perfil (nunca UPDATE de conteúdo), numa transação da empresa com o estabelecimento travado:
 *   1. a versão corrente que cobre `validFrom` é fechada; se começava antes, uma cópia dela entra com fim em `validFrom`;
 *   2. a versão nova entra de `validFrom` até a próxima mudança já gravada (regime) — ou, nas ações de ligar produção
 *      e a reserva Focus, de `validFrom` em diante, levando o campo ligado também para as versões futuras;
 *   3. a trilha `fiscal_rule.profile.*` vai na MESMA transação.
 * Fechar e inserir na mesma transação dá intervalos de conhecimento `[T1, T)` e `[T, ∞)`: consultar com o `knownAt`
 * de uma nota antiga devolve exatamente o perfil de então.
 *
 * Ação sensível (regra 6): ligar/desligar produção e a reserva Focus exigem a prévia (`previewActivation`) e a
 * confirmação com o mesmo `previewHash`; se o perfil mudou entre uma e outra → `409 FISCAL_PREVIEW_STALE`.
 *
 * Sem relógio do servidor: o "agora" vem do `TaxClock` injetado (obrigatório).
 */
import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { SIMPLES_OPTION_FIRST_DAY } from '../../../../shared/src/simples-option.js';
import { instantKey, isCalendarDate, isVisibleAt } from '../tax-rules/index.js';
import { translateFiscalProfileError } from './fiscal-profile.repository.js';
import {
  CRT_VALUES,
  EMISSION_ENVIRONMENTS,
  FISCAL_PROVIDER_MODELS,
  FISCAL_PROVIDER_OVERRIDES,
  FiscalProfileError,
  IBS_CBS_REGIMES,
  PIS_COFINS_REGIMES,
  SIMPLES_REGIMES,
  TAX_REGIMES,
  canonicalJson,
  isUuid,
} from './fiscal-profile.types.js';
import { OperationRuleService } from './operation-rule.service.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { TaxClock } from '../tax-rules/index.js';
import type { FiscalProfileBackend, NewProfileRow, ProfileRow } from './fiscal-profile.repository.js';
import type {
  ActivationInput,
  ActivationPreview,
  Crt,
  FiscalProfileContent,
  FiscalProfileScope,
  FiscalProviderModel,
  FiscalProfileVersion,
  IbsCbsRegime,
  OperationRule,
  OperationRuleInput,
  PisCofinsRegime,
  RegimeChangeInput,
  TaxRegime,
} from './fiscal-profile.types.js';

export type FiscalProfileAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
export type FiscalProfileActorContext = { scope: FiscalProfileScope; actorId: string; audit: FiscalProfileAuditWriter };

/* ------------------------------------------------------------------------------------------------
 * Padrões por regime e backfill (o mesmo mapeamento do SQL da migração 20261210000500)
 * ---------------------------------------------------------------------------------------------- */

const isSimples = (regime: TaxRegime) => (SIMPLES_REGIMES as readonly string[]).includes(regime);

/**
 * Padrões do regime (o contador confirma ou troca):
 * - CRT pelo domínio do campo CRT da NF-e (MOC 7.0 Anexo I): Simples 1; Simples com excesso de sublimite 2; MEI 4;
 *   regime normal (Presumido, Real, imune/isenta) 3;
 * - PIS/COFINS: Simples e MEI no DAS (LC 123/2006); Real não cumulativo (Leis 10.637/2002 e 10.833/2003); Presumido e
 *   imune/isenta cumulativo (Lei 9.718/1998; Lei 10.833/2003 art. 10);
 * - IBS/CBS: Simples e MEI pelo Simples (LC 214/2025, opção pelo regular = `simples_hibrido`); demais regular.
 */
export function profileDefaultsFor(regime: TaxRegime): { crt: Crt; pisCofinsRegime: PisCofinsRegime; ibsCbsRegime: IbsCbsRegime } {
  const crt: Crt = regime === 'simples_nacional' ? '1' : regime === 'simples_excesso_sublimite' ? '2' : regime === 'mei' ? '4' : '3';
  const pisCofinsRegime: PisCofinsRegime = isSimples(regime) ? 'simples' : regime === 'lucro_real' ? 'nao_cumulativo' : 'cumulativo';
  return { crt, pisCofinsRegime, ibsCbsRegime: isSimples(regime) ? 'simples' : 'regular' };
}

/** Vigência inicial da versão criada pela migração (sem data de abertura no cadastro da empresa). */
export const BACKFILL_VALID_FROM = '2026-01-01';
export const BACKFILL_REASON = 'migracao F4';

export type BackfilledProfile = FiscalProfileContent & { validFrom: string; validTo: null; reason: string };

/** Versão que a migração cria a partir de `company_settings.tax_regime`; sem regime (ou fora da lista) → `null`. */
export function profileFromCompanyRegime(taxRegime: string | null): BackfilledProfile | null {
  if (taxRegime === null || !(TAX_REGIMES as readonly string[]).includes(taxRegime)) return null;
  const regime = taxRegime as TaxRegime;
  return {
    regime, ...profileDefaultsFor(regime), issRetentionDefault: false, nfceCscConfigured: false, fiscalProviderOverride: null,
    fiscalProviderModels: null, emissionEnvironment: 'homologacao', validFrom: BACKFILL_VALID_FROM, validTo: null, reason: BACKFILL_REASON,
  };
}

/** CRT e regimes de PIS/COFINS e IBS/CBS coerentes com o regime (o banco confere o mesmo no CHECK). */
function assertCoherent(content: FiscalProfileContent): void {
  const bad = (detail: string) => new FiscalProfileError('FISCAL_PROFILE_INVALID', `Perfil fiscal: ${detail}`, { detail });
  if (!(TAX_REGIMES as readonly string[]).includes(content.regime)) throw bad(`regime fora da lista (${TAX_REGIMES.join(', ')}).`);
  if (!(CRT_VALUES as readonly string[]).includes(content.crt)) throw bad('CRT: use 1, 2, 3 ou 4.');
  if (!(PIS_COFINS_REGIMES as readonly string[]).includes(content.pisCofinsRegime)) throw bad('regime de PIS/COFINS fora da lista.');
  if (!(IBS_CBS_REGIMES as readonly string[]).includes(content.ibsCbsRegime)) throw bad('regime de IBS/CBS fora da lista.');
  if (typeof content.issRetentionDefault !== 'boolean') throw bad('retenção de ISS padrão: use verdadeiro ou falso.');
  if (content.fiscalProviderOverride !== null && !(FISCAL_PROVIDER_OVERRIDES as readonly string[]).includes(content.fiscalProviderOverride)) {
    throw bad('provedor reserva: só focus_nfe (ou vazio = emissor fiscal).');
  }
  if (content.fiscalProviderModels !== null && content.fiscalProviderOverride === null) {
    throw bad('a lista de modelos da Focus NFe só vale com a Focus NFe ligada.');
  }
  if (!(EMISSION_ENVIRONMENTS as readonly string[]).includes(content.emissionEnvironment)) throw bad('ambiente: homologacao ou producao.');
  const simples = isSimples(content.regime);
  if (simples !== (content.crt !== '3')) throw bad(`o CRT ${content.crt} não combina com o regime ${content.regime}.`);
  if (content.regime === 'simples_nacional' && content.crt !== '1') throw bad('Simples Nacional usa CRT 1.');
  if (content.regime === 'simples_excesso_sublimite' && content.crt !== '2') throw bad('Simples com excesso de sublimite usa CRT 2.');
  if (content.regime === 'mei' && content.crt !== '4') throw bad('MEI usa CRT 4.');
  if (simples !== (content.pisCofinsRegime === 'simples')) throw bad(`o regime de PIS/COFINS ${content.pisCofinsRegime} não combina com ${content.regime}.`);
  if ((content.regime === 'lucro_presumido' || content.regime === 'imune_isenta') && content.pisCofinsRegime !== 'cumulativo') {
    throw bad(`${content.regime === 'lucro_presumido' ? 'Lucro Presumido' : 'imune/isenta'} usa PIS/COFINS cumulativo (Lei 9.718/1998; Lei 10.833/2003, art. 10).`);
  }
  if (simples !== (content.ibsCbsRegime !== 'regular')) throw bad(`o regime de IBS/CBS ${content.ibsCbsRegime} não combina com ${content.regime}.`);
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

const CHANGE_INFO = 'dz23:f4:fiscal-profile-change:v1';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function dateOf(value: unknown): string {
  if (!isCalendarDate(value)) throw new FiscalProfileError('FISCAL_PROFILE_DATE_INVALID');
  return value;
}

function reasonOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > 500) {
    throw new FiscalProfileError('FISCAL_PROFILE_INVALID', 'Perfil fiscal: informe o motivo da mudança (até 500 caracteres).');
  }
  return value.trim();
}

/** F4-FOCUS-PONTE: lista de modelos da reserva — `null` (todos) ou 1 a 11 modelos do catálogo, sem repetição, na ordem dele. */
function providerModelsOf(value: unknown): FiscalProviderModel[] | null {
  if (value === null) return null;
  const bad = () => new FiscalProfileError('FISCAL_PROFILE_INVALID',
    `Perfil fiscal: informe os modelos que saem pela Focus NFe (um ou mais de ${FISCAL_PROVIDER_MODELS.join(', ')}, sem repetir), ou deixe vazio para todos.`);
  if (!Array.isArray(value) || value.length === 0 || value.length > FISCAL_PROVIDER_MODELS.length) throw bad();
  if (value.some((item) => !(FISCAL_PROVIDER_MODELS as readonly unknown[]).includes(item)) || new Set(value).size !== value.length) throw bad();
  return FISCAL_PROVIDER_MODELS.filter((model) => value.includes(model));
}

const modelLabel = (model: FiscalProviderModel): string => FISCAL_MODEL_INFO[model].label;

const contentOf = (row: FiscalProfileContent): FiscalProfileContent => ({
  regime: row.regime, crt: row.crt, pisCofinsRegime: row.pisCofinsRegime, ibsCbsRegime: row.ibsCbsRegime, issRetentionDefault: row.issRetentionDefault,
  nfceCscConfigured: row.nfceCscConfigured, fiscalProviderOverride: row.fiscalProviderOverride, fiscalProviderModels: row.fiscalProviderModels ?? null,
  emissionEnvironment: row.emissionEnvironment,
});

export function toFiscalProfileVersion(row: ProfileRow): FiscalProfileVersion {
  const { requestKey: _key, requestSha256: _sha, ...version } = row;
  return version;
}

/** R27-A5: a opção de pagar CBS e IBS por fora existe no Simples, menos no MEI. */
const canPayOutside = (regime: TaxRegime) => isSimples(regime) && regime !== 'mei';

/**
 * R27-A5: a opção por fora vale por semestre (Resolução CGSN 186/2026, art. 2º) e só existe desde o
 * primeiro semestre de `simples-option.ts`, a mesma lista que a tela lê. A regra de 2028 em diante não está confirmada: a tela avisa, aqui não barra.
 */
function assertOutsideOption(regime: TaxRegime, validFrom: string): void {
  const bad = (detail: string) => new FiscalProfileError('FISCAL_PROFILE_INVALID', `Opção de CBS e IBS por fora da guia: ${detail}`);
  if (!canPayOutside(regime)) throw bad(regime === 'mei' ? 'o MEI paga tudo na guia e não tem essa escolha.' : 'só existe para empresa do Simples Nacional.');
  if (validFrom < SIMPLES_OPTION_FIRST_DAY) throw bad(`só vale a partir de ${SIMPLES_OPTION_FIRST_DAY.split('-').reverse().join('/')}.`);
  if (!/^\d{4}-(?:01|07)-01$/u.test(validFrom)) throw bad('começa em 1º de janeiro ou 1º de julho, porque vale por semestre.');
}

const covers = (row: { validFrom: string; validTo: string | null }, date: string) => row.validFrom <= date && (row.validTo === null || date < row.validTo);

type ChangeKind = 'regime' | 'activation';

/** Plano de uma mudança: quais versões correntes fecham e quais entram (a principal começa em `validFrom`). */
function planChange(current: ProfileRow[], validFrom: string, patch: Partial<FiscalProfileContent>, kind: ChangeKind) {
  const sorted = [...current].sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  const cover = sorted.find((row) => covers(row, validFrom)) ?? null;
  const later = sorted.filter((row) => row.validFrom > validFrom);
  const next = later[0] ?? null;
  const close: ProfileRow[] = cover ? [cover] : [];
  const insert: Array<Omit<NewProfileRow, 'establishmentId' | 'requestKey' | 'requestSha256'> & { main: boolean }> = [];
  if (cover && cover.validFrom < validFrom) {
    insert.push({ ...contentOf(cover), validFrom: cover.validFrom, validTo: validFrom, reason: cover.reason, main: false });
  }
  // Perfil novo (sem versão que cubra a data): homologação, sem reserva (DEC-69), sem retenção padrão de ISS.
  const base: Partial<FiscalProfileContent> = cover
    ? contentOf(cover)
    : { issRetentionDefault: false, nfceCscConfigured: false, fiscalProviderOverride: null, fiscalProviderModels: null, emissionEnvironment: 'homologacao' };
  // A versão nova vai até a próxima mudança já gravada (as futuras ficam; a ativação as leva junto, abaixo).
  const mainEnd = cover ? cover.validTo : (next?.validFrom ?? null);
  insert.push({ ...(base as FiscalProfileContent), ...patch, validFrom, validTo: mainEnd, reason: '', main: true });
  if (kind === 'activation') {
    // C7: só as vigências futuras que o pedido muda de fato são regravadas (as iguais ficam, sem duplicar a história).
    for (const row of later) {
      const changed = { ...contentOf(row), ...patch };
      if (sameContent(contentOf(row), changed)) continue;
      close.push(row);
      insert.push({ ...changed, validFrom: row.validFrom, validTo: row.validTo, reason: row.reason, main: false });
    }
  }
  return { cover, later, close, insert };
}

/** C7: lista de modelos comparada por conteúdo (conjunto), nunca pela ordem nem pela referência do array. */
const modelsKey = (models: readonly FiscalProviderModel[] | null | undefined): string => (models ? [...new Set(models)].sort().join(',') : '*');

function sameContent(a: FiscalProfileContent, b: FiscalProfileContent): boolean {
  const { fiscalProviderModels: modelsA, ...restA } = contentOf(a);
  const { fiscalProviderModels: modelsB, ...restB } = contentOf(b);
  return modelsKey(modelsA) === modelsKey(modelsB) && canonicalJson(restA) === canonicalJson(restB);
}

type ActivationView = ActivationPreview['current'];
const activationView = (row: FiscalProfileContent): ActivationView => ({
  emissionEnvironment: row.emissionEnvironment, fiscalProviderOverride: row.fiscalProviderOverride, fiscalProviderModels: row.fiscalProviderModels ?? null,
});

/** Frases do que muda numa vigência (`from` até `to`, ou em diante). */
function periodEffects(from: string, to: string | null, before: ActivationView, after: ActivationView): string[] {
  const when = to === null ? `A partir de ${from}` : `De ${from} até ${to}`;
  const effects: string[] = [];
  if (after.emissionEnvironment !== before.emissionEnvironment) {
    effects.push(after.emissionEnvironment === 'producao'
      ? `${when}, as notas deste estabelecimento saem em produção, com valor fiscal.`
      : `${when}, as notas deste estabelecimento voltam para homologação, sem valor fiscal.`);
  }
  if (after.fiscalProviderOverride !== before.fiscalProviderOverride || modelsKey(after.fiscalProviderModels) !== modelsKey(before.fiscalProviderModels)) {
    const was = before.fiscalProviderOverride === null ? 'todas pelo emissor padrão'
      : before.fiscalProviderModels === null ? 'todos os modelos pela Focus NFe' : `${before.fiscalProviderModels.map(modelLabel).join(', ')} pela Focus NFe`;
    if (after.fiscalProviderOverride === 'focus_nfe') {
      const models = after.fiscalProviderModels;
      effects.push(models === null
        ? `${when}, todos os modelos deste estabelecimento saem pela Focus NFe (ponte); modelo que a Focus não emitir é recusado (sai só pelo emissor fiscal). Sem troca automática em falha. Antes: ${was}.`
        : `${when}, ${models.map(modelLabel).join(', ')} saem pela Focus NFe (ponte); os outros modelos continuam no emissor padrão. Sem troca automática em falha. Antes: ${was}.`);
    } else {
      effects.push(`${when}, todas as notas voltam para o emissor padrão. Antes: ${was}.`);
    }
  }
  return effects;
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export type FiscalProfileChanged = { profile: FiscalProfileVersion; replayed: boolean };

export class FiscalProfileService<Tx = unknown> {
  private readonly backend: FiscalProfileBackend<Tx>;
  private readonly clock: TaxClock;
  private readonly rules: OperationRuleService<Tx>;

  constructor(dependencies: { backend: FiscalProfileBackend<Tx>; clock: TaxClock }) {
    this.backend = dependencies.backend;
    this.clock = dependencies.clock;
    this.rules = new OperationRuleService(dependencies.backend);
  }

  /** Instante de conhecimento: o informado (nunca no futuro) ou o do relógio injetado. */
  private known(knownAt?: Date | string): string {
    const now = instantKey(this.clock.now());
    if (knownAt === undefined) return now;
    let key: string;
    try {
      key = instantKey(knownAt);
    } catch {
      throw new FiscalProfileError('FISCAL_KNOWN_AT_INVALID');
    }
    if (key > now) throw new FiscalProfileError('FISCAL_KNOWN_AT_IN_FUTURE');
    return key;
  }

  /**
   * Sem instante informado, "agora" são as versões correntes do banco (`null`). Comparar o relógio da API com o `recordedAt` do banco
   * escondia o que acabou de ser gravado quando o relógio do banco estava adiantado.
   */
  private knownOrCurrent(knownAt?: Date | string): string | null {
    return knownAt === undefined ? null : this.known(knownAt);
  }

  private async run<T>(scope: FiscalProfileScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateFiscalProfileError(error);
    }
  }

  private async assertEstablishment(tx: Tx, scope: FiscalProfileScope, establishmentId: string, lock: boolean): Promise<void> {
    if (!isUuid(establishmentId) || !(await this.backend.repository.establishmentExists(tx, scope, establishmentId, lock))) {
      throw new FiscalProfileError('FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND');
    }
  }

  /** Perfil que vale na data do fato, como conhecido em `knownAt`. Sem perfil → `FISCAL_PROFILE_MISSING` (com a próxima ação). */
  async profileAt(scope: FiscalProfileScope, establishmentId: string, factDate: string, knownAt: Date | string): Promise<FiscalProfileVersion> {
    const date = dateOf(factDate);
    const known = this.known(knownAt);
    const profile = await this.findAt(scope, establishmentId, date, known);
    if (!profile) throw new FiscalProfileError('FISCAL_PROFILE_MISSING', undefined, { establishmentId, factDate: date });
    return profile;
  }

  /** Igual a `profileAt`, mas devolve `null` quando não há perfil (tela de configuração). */
  async findAt(scope: FiscalProfileScope, establishmentId: string, factDate: string, knownAt?: Date | string): Promise<FiscalProfileVersion | null> {
    const date = dateOf(factDate);
    const known = this.knownOrCurrent(knownAt);
    return this.run(scope, async (tx) => {
      await this.assertEstablishment(tx, scope, establishmentId, false);
      const rows = await this.backend.repository.profileRows(tx, scope, establishmentId, known);
      const row = rows.find((candidate) => (known === null
        ? candidate.validFrom <= date && (candidate.validTo === null || date < candidate.validTo)
        : isVisibleAt(candidate, date, known)));
      return row ? toFiscalProfileVersion(row) : null;
    });
  }

  /** `findAt` de vários estabelecimentos da empresa numa leitura só; quem não tem perfil (ou não é da empresa) fica de fora. */
  async findManyAt(scope: FiscalProfileScope, wanted: ReadonlyArray<{ establishmentId: string; factDate: string }>, knownAt?: Date | string): Promise<Map<string, FiscalProfileVersion>> {
    const dates = new Map(wanted.map(({ establishmentId, factDate }) => [establishmentId, dateOf(factDate)]));
    const known = this.known(knownAt);
    const rows = await this.run(scope, (tx) => this.backend.repository.profileRowsOf(tx, scope, [...dates.keys()], known));
    return new Map(rows.filter((row) => isVisibleAt(row, dates.get(row.establishmentId)!, known)).map((row) => [row.establishmentId, toFiscalProfileVersion(row)]));
  }

  /** Linha do tempo (vigência) conhecida em `knownAt` (padrão: agora). */
  async timeline(scope: FiscalProfileScope, establishmentId: string, knownAt?: Date | string): Promise<FiscalProfileVersion[]> {
    const known = this.knownOrCurrent(knownAt);
    return this.run(scope, async (tx) => {
      await this.assertEstablishment(tx, scope, establishmentId, false);
      return (await this.backend.repository.profileRows(tx, scope, establishmentId, known)).map(toFiscalProfileVersion);
    });
  }

  /** Todas as versões já gravadas, inclusive as substituídas. */
  async history(scope: FiscalProfileScope, establishmentId: string): Promise<FiscalProfileVersion[]> {
    return this.run(scope, async (tx) => {
      await this.assertEstablishment(tx, scope, establishmentId, false);
      return (await this.backend.repository.profileHistory(tx, scope, establishmentId)).map(toFiscalProfileVersion);
    });
  }

  async changeRegime(ctx: FiscalProfileActorContext, establishmentId: string, input: RegimeChangeInput, idempotencyKey: string): Promise<FiscalProfileVersion> {
    return (await this.changeRegimeWithReplay(ctx, establishmentId, input, idempotencyKey)).profile;
  }

  async changeRegimeWithReplay(ctx: FiscalProfileActorContext, establishmentId: string, input: RegimeChangeInput, idempotencyKey: string): Promise<FiscalProfileChanged> {
    const validFrom = dateOf(input.validFrom);
    const reason = reasonOf(input.reason);
    if (!(TAX_REGIMES as readonly string[]).includes(input.regime)) {
      throw new FiscalProfileError('FISCAL_PROFILE_INVALID', `Perfil fiscal: regime fora da lista (${TAX_REGIMES.join(', ')}).`);
    }
    if (input.ibsCbsRegime === 'simples_hibrido') assertOutsideOption(input.regime, validFrom);
    const defaults = profileDefaultsFor(input.regime);
    const patch: Partial<FiscalProfileContent> = {
      regime: input.regime,
      crt: input.crt ?? defaults.crt,
      pisCofinsRegime: input.pisCofinsRegime ?? defaults.pisCofinsRegime,
      ibsCbsRegime: input.ibsCbsRegime ?? defaults.ibsCbsRegime,
      ...(input.issRetentionDefault === undefined ? {} : { issRetentionDefault: input.issRetentionDefault }),
    };
    return this.apply(ctx, establishmentId, {
      kind: 'regime', validFrom, reason, patch, idempotencyKey, previewHash: null,
      ...(input.ibsCbsRegime === undefined && canPayOutside(input.regime) ? { keepsOption: true as const } : {}),
      ...(input.expectedVersionId === undefined ? {} : { expectedVersionId: input.expectedVersionId }),
    });
  }

  /** Prévia de ligar/desligar produção ou a reserva Focus (o que vai acontecer + `previewHash`). */
  async previewActivation(scope: FiscalProfileScope, establishmentId: string, input: ActivationInput): Promise<ActivationPreview> {
    const { validFrom, reason, patch } = this.activationRequest(input);
    return this.run(scope, async (tx) => {
      await this.assertEstablishment(tx, scope, establishmentId, false);
      const current = await this.backend.repository.profileRows(tx, scope, establishmentId, null);
      return this.previewOf(establishmentId, current, validFrom, reason, patch);
    });
  }

  async activate(ctx: FiscalProfileActorContext, establishmentId: string, input: ActivationInput & { previewHash: string }, idempotencyKey: string)
    : Promise<FiscalProfileVersion> {
    return (await this.activateWithReplay(ctx, establishmentId, input, idempotencyKey)).profile;
  }

  async activateWithReplay(ctx: FiscalProfileActorContext, establishmentId: string, input: ActivationInput & { previewHash: string }, idempotencyKey: string)
    : Promise<FiscalProfileChanged> {
    const { validFrom, reason, patch } = this.activationRequest(input);
    if (typeof input.previewHash !== 'string' || !/^[0-9a-f]{64}$/u.test(input.previewHash)) throw new FiscalProfileError('FISCAL_PREVIEW_STALE');
    return this.apply(ctx, establishmentId, { kind: 'activation', validFrom, reason, patch, idempotencyKey, previewHash: input.previewHash });
  }

  private activationRequest(input: ActivationInput) {
    const patch: Partial<FiscalProfileContent> = {};
    if (input.emissionEnvironment !== undefined) {
      if (!(EMISSION_ENVIRONMENTS as readonly string[]).includes(input.emissionEnvironment)) {
        throw new FiscalProfileError('FISCAL_PROFILE_INVALID', 'Perfil fiscal: ambiente homologacao ou producao.');
      }
      patch.emissionEnvironment = input.emissionEnvironment;
    }
    if (input.fiscalProviderOverride !== undefined) {
      if (input.fiscalProviderOverride !== null && !(FISCAL_PROVIDER_OVERRIDES as readonly string[]).includes(input.fiscalProviderOverride)) {
        throw new FiscalProfileError('FISCAL_PROFILE_INVALID', 'Perfil fiscal: a reserva só pode ser focus_nfe (vazio = emissor fiscal).');
      }
      patch.fiscalProviderOverride = input.fiscalProviderOverride;
      // Desligar a reserva leva junto a lista de modelos (sem reserva, nenhum modelo vai para ela).
      if (input.fiscalProviderOverride === null) patch.fiscalProviderModels = null;
    }
    if (input.fiscalProviderModels !== undefined) {
      if (input.fiscalProviderOverride === null) {
        if (input.fiscalProviderModels !== null) {
          throw new FiscalProfileError('FISCAL_PROFILE_INVALID', 'Perfil fiscal: a lista de modelos da Focus NFe só vale com a Focus NFe ligada.');
        }
      } else {
        patch.fiscalProviderModels = providerModelsOf(input.fiscalProviderModels);
      }
    }
    if (Object.keys(patch).length === 0) throw new FiscalProfileError('FISCAL_ACTIVATION_EMPTY');
    return { validFrom: dateOf(input.validFrom), reason: reasonOf(input.reason), patch };
  }

  private previewOf(establishmentId: string, current: ProfileRow[], validFrom: string, reason: string, patch: Partial<FiscalProfileContent>): ActivationPreview {
    const plan = planChange(current, validFrom, patch, 'activation');
    if (!plan.cover) throw new FiscalProfileError('FISCAL_PROFILE_MISSING', undefined, { establishmentId, factDate: validFrom });
    const before = activationView(plan.cover);
    const after = { ...before, ...patch } as ActivationPreview['proposed'];
    // C7: a prévia nasce de TODAS as vigências que a confirmação altera — a que cobre a data (de `validFrom` até o fim
    // dela) e cada vigência futura que o pedido muda —, com as datas e o antes/depois de cada uma.
    const periods = [
      { validFrom, validTo: plan.cover.validTo, current: before, proposed: after },
      ...plan.later.map((row) => {
        const current = activationView(row);
        return { validFrom: row.validFrom, validTo: row.validTo, current, proposed: { ...current, ...patch } as ActivationView };
      }),
    ];
    // A lista só existe com a reserva: confere aqui para a prévia já recusar (o banco confere de novo).
    if (periods.some((period) => period.proposed.fiscalProviderModels !== null && period.proposed.fiscalProviderOverride === null)) {
      throw new FiscalProfileError('FISCAL_PROFILE_INVALID', 'Perfil fiscal: a lista de modelos da Focus NFe só vale com a Focus NFe ligada.');
    }
    const affected = periods.filter((period) => periodEffects(period.validFrom, period.validTo, period.current, period.proposed).length > 0);
    // Nenhuma vigência muda → recusa já na prévia (nada de confirmar uma operação inócua).
    if (affected.length === 0) throw new FiscalProfileError('FISCAL_PROFILE_UNCHANGED');
    const effects = affected.flatMap((period) => periodEffects(period.validFrom, period.validTo, period.current, period.proposed));
    if (affected.some((period) => period.current.fiscalProviderOverride !== period.proposed.fiscalProviderOverride
      || modelsKey(period.current.fiscalProviderModels) !== modelsKey(period.proposed.fiscalProviderModels))) {
      effects.push('Notas já emitidas continuam consultadas, canceladas e com eventos no emissor que as emitiu.');
    }
    // O hash cobre as vigências (todas as correntes a partir da data, não só as alteradas) e o antes/depois de cada uma.
    const previewHash = sha256(canonicalJson({
      establishmentId, validFrom, reason, patch, rows: [plan.cover, ...plan.later].map((row) => row.id).sort(), affected,
    }));
    return { previewHash, establishmentId, validFrom, current: before, proposed: after, affected, effects };
  }

  private async apply(ctx: FiscalProfileActorContext, establishmentId: string,
    request: {
      kind: ChangeKind; validFrom: string; reason: string; patch: Partial<FiscalProfileContent>; idempotencyKey: string; previewHash: string | null;
      /** R27-A5: o pedido não falou da opção de CBS e IBS: fica a da versão que cobre a data, se ela for do Simples com essa escolha. */
      keepsOption?: true;
      expectedVersionId?: string | null;
    })
    : Promise<FiscalProfileChanged> {
    const requestKey = deterministicUuid(CHANGE_INFO, [ctx.scope.tenantId, ctx.scope.companyId, ctx.actorId, request.idempotencyKey]);
    const requestSha256 = sha256(canonicalJson({ establishmentId, kind: request.kind, validFrom: request.validFrom, reason: request.reason, patch: request.patch,
      keepsOption: request.keepsOption, expectedVersionId: request.expectedVersionId }));
    const repository = this.backend.repository;

    return this.run(ctx.scope, async (tx) => {
      await this.assertEstablishment(tx, ctx.scope, establishmentId, true);
      const replay = await repository.profileByRequestKey(tx, ctx.scope, requestKey);
      if (replay) {
        if (replay.requestSha256 !== requestSha256) throw new FiscalProfileError('FISCAL_PROFILE_IDEMPOTENCY_CONFLICT');
        return { profile: toFiscalProfileVersion(replay), replayed: true };
      }

      const current = await repository.profileRows(tx, ctx.scope, establishmentId, null);
      if (request.kind === 'activation') {
        // A confirmação vale só para o perfil que a prévia mostrou.
        const preview = this.previewOf(establishmentId, current, request.validFrom, request.reason, request.patch);
        if (preview.previewHash !== request.previewHash) throw new FiscalProfileError('FISCAL_PREVIEW_STALE');
      }
      const seen = current.find((row) => covers(row, request.validFrom));
      if (request.expectedVersionId !== undefined && request.expectedVersionId !== (seen?.id ?? null)) throw new FiscalProfileError('FISCAL_PROFILE_VERSION_CONFLICT');
      const kept = request.keepsOption && seen && canPayOutside(seen.regime) ? { ibsCbsRegime: seen.ibsCbsRegime } : {};
      const plan = planChange(current, request.validFrom, { ...request.patch, ...kept }, request.kind);
      const main = plan.insert.find((row) => row.main)!;
      const mainContent = contentOf(main as FiscalProfileContent);
      if (!plan.cover && main.regime === undefined) throw new FiscalProfileError('FISCAL_PROFILE_MISSING');
      for (const row of plan.insert) assertCoherent(contentOf(row as FiscalProfileContent));
      // Nada muda (a versão que cobre a data e as futuras já estão assim, comparadas por conteúdo) → 409, sem versão
      // vazia na história. O plano só fecha vigência futura que muda; fechar só a que cobre a data, igual, é nada.
      if (plan.cover && sameContent(plan.cover, mainContent) && plan.close.every((row) => row === plan.cover)) {
        throw new FiscalProfileError('FISCAL_PROFILE_UNCHANGED');
      }

      // Ordem fixa: fecha as correntes afetadas, depois insere (mesma transação).
      await repository.supersedeProfiles(tx, ctx.scope, plan.close.map((row) => row.id), ctx.actorId);
      let saved: ProfileRow | null = null;
      for (const row of plan.insert) {
        const { main: isMain, ...values } = row;
        const inserted = await repository.insertProfile(tx, ctx.scope, {
          ...contentOf(values as FiscalProfileContent), establishmentId, validFrom: values.validFrom, validTo: values.validTo,
          reason: isMain ? request.reason : values.reason, requestKey: isMain ? requestKey : null, requestSha256: isMain ? requestSha256 : null,
        }, ctx.actorId);
        if (isMain) saved = inserted;
      }
      const profile = toFiscalProfileVersion(saved!);
      await ctx.audit({
        action: request.kind === 'regime' ? 'fiscal_rule.profile.change' : 'fiscal_rule.profile.activation',
        resource: 'fiscal_profile_versions', recordId: profile.id, scope: ctx.scope,
        summary: request.kind === 'regime'
          ? `Regime tributário a partir de ${profile.validFrom}: ${profile.regime} (CRT ${profile.crt})`
          : `Emissão a partir de ${profile.validFrom}: ambiente ${profile.emissionEnvironment}, provedor ${profile.fiscalProviderOverride ?? 'open_notas_br'}`
            + (profile.fiscalProviderOverride && profile.fiscalProviderModels ? ` (só ${profile.fiscalProviderModels.map(modelLabel).join(', ')})` : ''),
        before: plan.cover ? { ...contentOf(plan.cover), validFrom: plan.cover.validFrom, validTo: plan.cover.validTo } : {},
        after: { ...contentOf(profile), validFrom: profile.validFrom, validTo: profile.validTo, reason: profile.reason, establishmentId },
      }, this.backend.auditTransaction(tx));
      return { profile, replayed: false };
    });
  }

  /* ---------------------------------- regras por operação ------------------------------------ */

  /** Regras que valem na data `at`, como conhecidas em `knownAt` (padrão: agora). */
  async listOperationRules(scope: FiscalProfileScope, at: string, knownAt?: Date | string): Promise<OperationRule[]> {
    const date = dateOf(at);
    const known = this.knownOrCurrent(knownAt);
    try {
      return await this.rules.list(scope, date, known);
    } catch (error) {
      throw translateFiscalProfileError(error);
    }
  }

  async operationRuleAt(scope: FiscalProfileScope, ruleId: string, factDate: string, knownAt: Date | string): Promise<OperationRule> {
    const date = dateOf(factDate);
    const known = this.known(knownAt);
    try {
      return await this.rules.at(scope, ruleId, date, known);
    } catch (error) {
      throw translateFiscalProfileError(error);
    }
  }

  async operationRuleHistory(scope: FiscalProfileScope, ruleId: string): Promise<OperationRule[]> {
    try {
      return await this.rules.history(scope, ruleId);
    } catch (error) {
      throw translateFiscalProfileError(error);
    }
  }

  async saveOperationRule(ctx: FiscalProfileActorContext, input: OperationRuleInput, idempotencyKey: string): Promise<OperationRule> {
    return (await this.saveOperationRuleWithReplay(ctx, input, idempotencyKey)).rule;
  }

  async saveOperationRuleWithReplay(ctx: FiscalProfileActorContext, input: OperationRuleInput, idempotencyKey: string)
    : Promise<{ rule: OperationRule; replayed: boolean }> {
    try {
      return await this.rules.save(ctx, input, idempotencyKey);
    } catch (error) {
      throw translateFiscalProfileError(error);
    }
  }

  async installDefaultOperationRules(ctx: FiscalProfileActorContext): Promise<{ created: number; rules: OperationRule[] }> {
    try {
      return await this.rules.installDefaults(ctx);
    } catch (error) {
      throw translateFiscalProfileError(error);
    }
  }
}
