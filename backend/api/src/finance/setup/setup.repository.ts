import { randomUUID } from 'node:crypto';

import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';

import { DRE_GROUPS } from '../../../../shared/src/finance.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import { BANK_ACCOUNT_KINDS, finBankAccounts, finCategories, finCostCenters, finSettings } from './setup.schema.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { DreGroup } from '../../../../shared/src/finance.js';
import type { BankAccountKind, CategoryKind, FinBankAccountRow, FinCategoryRow, FinCostCenterRow, FinSettingsRow } from './setup.schema.js';
import type { FinanceSystemCategoryKey } from './system-categories.js';


/**
 * F3-B1: cadastros do financeiro (categorias com hierarquia e grupo do DRE, centros de custo, contas
 * bancárias e configurações da empresa). Escritas e leituras rodam na transação de quem chama (já no
 * escopo da empresa: `withTenantScope`). O repositório confere as regras antes de gravar (erro claro)
 * e o banco confere de novo (gatilhos, únicos e FK compostas). Nada é apagado: desativa-se.
 */
export type FinanceScope = { tenantId: string; companyId: string };

export const CATEGORY_KINDS = ['receita', 'despesa'] as const;
/** Profundidade máxima da árvore de categorias (raiz = 1). */
export const MAX_CATEGORY_DEPTH = 3;
/** Teto de juros ao mês e de multa padrão da empresa (pontos-base: 1000 = 10 %). */
export const MAX_DEFAULT_RATE_BP = 1000;

export interface FinanceCategory {
  id: string;
  parentId: string | null;
  name: string;
  kind: CategoryKind;
  dreGroup: DreGroup;
  /** Categoria de sistema (o razão a procura pela chave): não muda tipo, grupo nem é desativada. */
  systemKey: string | null;
  active: boolean;
  position: number;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

/** Sem `id`: cria (nome, tipo e grupo obrigatórios). Com `id`: altera só o que vier. */
export interface CategoryInput {
  id?: string;
  parentId?: string | null;
  name?: string;
  kind?: CategoryKind;
  dreGroup?: DreGroup;
  active?: boolean;
  position?: number;
}

export interface FinanceCostCenter {
  id: string;
  name: string;
  code: string | null;
  active: boolean;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface CostCenterInput {
  id?: string;
  name?: string;
  code?: string | null;
  active?: boolean;
}

export interface FinanceBankAccount {
  id: string;
  name: string;
  kind: BankAccountKind;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  openingBalanceCents: number;
  openingDate: string;
  isDefault: boolean;
  active: boolean;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

/** Sem `id`: cria (nome, tipo e data de abertura obrigatórios). Com `id`: altera só o que vier. */
export interface BankAccountInput {
  id?: string;
  name?: string;
  kind?: BankAccountKind;
  bankCode?: string | null;
  branch?: string | null;
  accountNumber?: string | null;
  openingBalanceCents?: number;
  openingDate?: string;
  /** `true` torna esta a conta padrão (a anterior deixa de ser, na mesma transação). */
  isDefault?: boolean;
  active?: boolean;
}

export interface FinanceSettings {
  defaultFineBp: number;
  defaultInterestMonthlyBp: number;
  posCashAccountId: string | null;
  posCardAccountId: string | null;
  chargesAccountId: string | null;
  paymentBatchAccountId: string | null;
  /** `null` = a empresa ainda não tem linha gravada (valores padrão). */
  updatedAt: string | null;
  updatedBy: string | null;
}

export type FinanceSettingsPatch = Partial<Pick<FinanceSettings, 'defaultFineBp' | 'defaultInterestMonthlyBp' | 'posCashAccountId'
  | 'posCardAccountId' | 'chargesAccountId' | 'paymentBatchAccountId'>>;

export type FinanceRefs = { categoryIds?: readonly string[]; costCenterIds?: readonly string[]; bankAccountIds?: readonly string[] };
export type UnknownRef = { field: 'categoryIds' | 'costCenterIds' | 'bankAccountIds'; id: string };

export interface FinanceSetupRepository<Tx = DatabaseTransaction> {
  /**
   * F3-FUSO: fuso de negócio da empresa (`public.companies.timezone`, IANA). Opcional: quem não sabe, vale
   * `America/Sao_Paulo` (`businessTimeZoneOf`).
   */
  businessTimeZone?(tx: Tx, scope: FinanceScope): Promise<string>;
  listCategories(tx: Tx, scope: FinanceScope, filter?: { kind?: CategoryKind; active?: boolean }): Promise<FinanceCategory[]>;
  /** Categoria de sistema pela chave; ausente → `FINANCE_SYSTEM_CATEGORY_MISSING`. */
  categoryBySystemKey(tx: Tx, scope: FinanceScope, key: string): Promise<FinanceCategory>;
  /**
   * F4-H4: categoria de sistema do contrato fiscal (`impostos_retidos`, `devolucoes_notas`), criada na primeira vez pela
   * função do banco (só o migrador grava `system_key`). Idempotente: depois, devolve a mesma.
   */
  ensureSystemCategory(tx: Tx, scope: FinanceScope, key: FinanceSystemCategoryKey): Promise<FinanceCategory>;
  saveCategory(tx: Tx, scope: FinanceScope, input: CategoryInput, actorId: string): Promise<FinanceCategory>;
  listCostCenters(tx: Tx, scope: FinanceScope, filter?: { active?: boolean }): Promise<FinanceCostCenter[]>;
  saveCostCenter(tx: Tx, scope: FinanceScope, input: CostCenterInput, actorId: string): Promise<FinanceCostCenter>;
  listBankAccounts(tx: Tx, scope: FinanceScope, filter?: { active?: boolean }): Promise<FinanceBankAccount[]>;
  saveBankAccount(tx: Tx, scope: FinanceScope, input: BankAccountInput, actorId: string): Promise<FinanceBankAccount>;
  /**
   * F3-FIX4 (3.1): trava a linha da conta até o fim da transação, para quem lê e regrava o saldo inicial
   * (importação e desfazer) não sobrescrever outra gravação simultânea. Em memória não há concorrência.
   * F3-FIX7b (3): OBRIGATÓRIA (não é mais opcional). `update` (padrão, `FOR UPDATE`): quem muda a conta (saldo
   * inicial, abertura, desativar). `share` (`FOR SHARE`): quem lança no caixa da conta (baixa, estorno,
   * transferência — o razão a toma em todo caminho): lançamentos simultâneos não se bloqueiam, mas esperam (e
   * são esperados por) quem muda a conta, então desativar com saldo ou mover a abertura para depois de um
   * lançamento não escapa por corrida.
   */
  lockBankAccount(tx: Tx, scope: FinanceScope, accountId: string, mode?: 'update' | 'share'): Promise<void>;
  getSettings(tx: Tx, scope: FinanceScope): Promise<FinanceSettings>;
  saveSettings(tx: Tx, scope: FinanceScope, patch: FinanceSettingsPatch, actorId: string): Promise<FinanceSettings>;
  /** Ids que NÃO são desta empresa (ou nem são uuid), na ordem: categorias, centros, contas. Desativado conta como existente. */
  unknownIds(tx: Tx, scope: FinanceScope, refs: FinanceRefs): Promise<UnknownRef[]>;
}

export type FinanceSetupErrorCode =
  | 'FINANCE_SETUP_INVALID'
  | 'FINANCE_CATEGORY_NOT_FOUND'
  | 'FINANCE_COST_CENTER_NOT_FOUND'
  | 'FINANCE_BANK_ACCOUNT_NOT_FOUND'
  | 'FINANCE_CATEGORY_PARENT_NOT_FOUND'
  | 'FINANCE_CATEGORY_CYCLE'
  | 'FINANCE_CATEGORY_DEPTH'
  | 'FINANCE_CATEGORY_KIND_MISMATCH'
  | 'FINANCE_CATEGORY_IN_USE'
  | 'FINANCE_PERIOD_CLOSED'
  | 'FINANCE_CATEGORY_NAME_DUPLICATE'
  | 'FINANCE_COST_CENTER_NAME_DUPLICATE'
  | 'FINANCE_COST_CENTER_CODE_DUPLICATE'
  | 'FINANCE_SYSTEM_CATEGORY_LOCKED'
  | 'FINANCE_SYSTEM_CATEGORY_MISSING'
  | 'FINANCE_BANK_ACCOUNT_DEFAULT_INACTIVE'
  | 'FINANCE_BANK_ACCOUNT_DEFAULT_CONFLICT'
  | 'FINANCE_SETTINGS_ACCOUNT_INVALID'
  | 'FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS'
  | 'FINANCE_SETUP_KEY_IMMUTABLE';

const ERRORS: Record<FinanceSetupErrorCode, { status: number; message: string }> = {
  FINANCE_SETUP_INVALID: { status: 422, message: 'Dados do cadastro financeiro inválidos. Confira os campos e tente de novo.' },
  FINANCE_CATEGORY_NOT_FOUND: { status: 404, message: 'Categoria não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  FINANCE_COST_CENTER_NOT_FOUND: { status: 404, message: 'Centro de custo não encontrado nesta empresa. Atualize a lista e tente de novo.' },
  FINANCE_BANK_ACCOUNT_NOT_FOUND: { status: 404, message: 'Conta não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  FINANCE_CATEGORY_PARENT_NOT_FOUND: { status: 422, message: 'A categoria-mãe escolhida não existe nesta empresa. Escolha outra.' },
  FINANCE_CATEGORY_CYCLE: { status: 422, message: 'Uma categoria não pode ficar dentro dela mesma nem de uma filha. Escolha outra categoria-mãe.' },
  FINANCE_CATEGORY_DEPTH: { status: 422, message: `As categorias vão até ${MAX_CATEGORY_DEPTH} níveis. Escolha uma categoria-mãe mais acima.` },
  FINANCE_CATEGORY_KIND_MISMATCH: { status: 422, message: 'A categoria e a categoria-mãe precisam ser do mesmo tipo (receita ou despesa).' },
  // R27 DIN-1: saldo de abertura com data em mês fechado (gatilho da trava do mês).
  FINANCE_PERIOD_CLOSED: { status: 409, message: 'O saldo de abertura está num mês fechado do financeiro. Use uma data depois do fechamento ou reabra o mês em Configurações do financeiro.' },
  // Gatilho fin_category_in_use_guard da B2 (HINT DZ23_FINANCE_CATEGORY_IN_USE), traduzido por translateFinanceSetupError.
  FINANCE_CATEGORY_IN_USE: { status: 409, message: 'Esta categoria já tem lançamentos: não dá para trocar entre receita e despesa. Crie outra categoria.' },
  FINANCE_CATEGORY_NAME_DUPLICATE: { status: 409, message: 'Já existe uma categoria com este nome no mesmo nível. Use outro nome.' },
  FINANCE_COST_CENTER_NAME_DUPLICATE: { status: 409, message: 'Já existe um centro de custo com este nome. Use outro nome.' },
  FINANCE_COST_CENTER_CODE_DUPLICATE: { status: 409, message: 'Já existe um centro de custo com este código. Use outro código.' },
  FINANCE_SYSTEM_CATEGORY_LOCKED: { status: 409, message: 'Esta é uma categoria do sistema: dá para renomear, mas não mudar o tipo, o grupo do DRE nem desativar.' },
  FINANCE_SYSTEM_CATEGORY_MISSING: { status: 409, message: 'A categoria do sistema não existe nesta empresa. Peça ao suporte para recriar os padrões do financeiro.' },
  FINANCE_BANK_ACCOUNT_DEFAULT_INACTIVE: { status: 409, message: 'A conta padrão não pode ser desativada. Escolha outra conta padrão antes.' },
  FINANCE_BANK_ACCOUNT_DEFAULT_CONFLICT: { status: 409, message: 'Outra pessoa trocou a conta padrão agora. Atualize a tela e tente de novo.' },
  FINANCE_SETTINGS_ACCOUNT_INVALID: { status: 422, message: 'A conta escolhida não existe nesta empresa ou está desativada. Escolha uma conta ativa.' },
  // F3-FIX3: a mensagem diz qual configuração usa a conta (accountInUseBySettings).
  FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS: { status: 409, message: 'Esta conta está nas configurações do financeiro. Troque a conta nas Configurações do financeiro antes de desativar.' },
  FINANCE_SETUP_KEY_IMMUTABLE: { status: 409, message: 'Id e empresa de um cadastro financeiro não mudam.' },
};

export class FinanceSetupError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceSetupErrorCode, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'FinanceSetupError';
    this.statusCode = ERRORS[code].status;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const invalid = (message: string) => new FinanceSetupError('FINANCE_SETUP_INVALID', message);
/** Nome comparável (único por nível): sem espaços nas pontas e em minúsculas. */
export const nameKey = (value: string) => value.trim().toLowerCase();

function cleanName(value: unknown, label: string, max = 120): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw invalid(`${label}: informe um nome.`);
  const name = value.trim();
  if (name.length > max) throw invalid(`${label}: use até ${max} caracteres.`);
  return name;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid(`${label}: texto inválido.`);
  const text = value.trim();
  if (text.length === 0) return null;
  if (text.length > max) throw invalid(`${label}: use até ${max} caracteres.`);
  return text;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw invalid(`${label}: use verdadeiro ou falso.`);
  return value;
}

// ---- Categorias ---------------------------------------------------------------------------------

export type CategoryDraft = Pick<FinanceCategory, 'id' | 'parentId' | 'name' | 'kind' | 'dreGroup' | 'systemKey' | 'active' | 'position'>;

/** Aplica a entrada sobre a categoria atual (ou cria) e confere os campos. Não olha a árvore. */
export function draftCategory(input: CategoryInput, current: CategoryDraft | null, newId: () => string): CategoryDraft {
  if (input.parentId !== undefined && input.parentId !== null && !isUuid(input.parentId)) {
    throw new FinanceSetupError('FINANCE_CATEGORY_PARENT_NOT_FOUND');
  }
  const kind = input.kind ?? current?.kind;
  if (!(CATEGORY_KINDS as readonly unknown[]).includes(kind)) throw invalid('Tipo da categoria: use receita ou despesa.');
  const dreGroup = input.dreGroup ?? current?.dreGroup;
  if (!(DRE_GROUPS as readonly unknown[]).includes(dreGroup)) throw invalid('Grupo do DRE: escolha um grupo da lista.');
  const position = input.position ?? current?.position ?? 0;
  if (!Number.isInteger(position) || position < 0 || position > 100_000) throw invalid('Posição: use um número inteiro de 0 a 100000.');
  const draft: CategoryDraft = {
    id: current?.id ?? newId(),
    parentId: input.parentId !== undefined ? input.parentId : (current?.parentId ?? null),
    name: input.name !== undefined || !current ? cleanName(input.name, 'Categoria') : current.name,
    kind: kind as CategoryKind,
    dreGroup: dreGroup as DreGroup,
    systemKey: current?.systemKey ?? null,
    active: input.active !== undefined ? bool(input.active, 'Ativa') : (current?.active ?? true),
    position,
  };
  if (current?.systemKey && (draft.kind !== current.kind || draft.dreGroup !== current.dreGroup || !draft.active)) {
    throw new FinanceSetupError('FINANCE_SYSTEM_CATEGORY_LOCKED');
  }
  return draft;
}

/**
 * Confere a árvore da empresa com a categoria nova/alterada: pai existe, sem ciclo, até 3 níveis
 * (contando a subárvore que vem junto), pai e filhas do mesmo tipo e nome único no nível.
 */
export function checkCategoryTree(all: readonly CategoryDraft[], draft: CategoryDraft): void {
  const byId = new Map(all.map((category) => [category.id, category]));
  byId.set(draft.id, draft);
  let depth = 1;
  for (let parentId = draft.parentId; parentId; depth += 1) {
    if (parentId === draft.id) throw new FinanceSetupError('FINANCE_CATEGORY_CYCLE');
    const parent = byId.get(parentId);
    if (!parent) throw new FinanceSetupError('FINANCE_CATEGORY_PARENT_NOT_FOUND');
    if (depth > MAX_CATEGORY_DEPTH + 1) break;
    parentId = parent.parentId;
  }
  const parent = draft.parentId ? byId.get(draft.parentId) : undefined;
  if (parent && parent.kind !== draft.kind) throw new FinanceSetupError('FINANCE_CATEGORY_KIND_MISMATCH');
  const children = (id: string) => [...byId.values()].filter((category) => category.parentId === id && category.id !== id);
  if (children(draft.id).some((child) => child.kind !== draft.kind)) throw new FinanceSetupError('FINANCE_CATEGORY_KIND_MISMATCH');
  const height = (id: string, guard = 0): number => (guard > MAX_CATEGORY_DEPTH
    ? guard
    : 1 + Math.max(0, ...children(id).map((child) => height(child.id, guard + 1))));
  if (depth + height(draft.id) - 1 > MAX_CATEGORY_DEPTH) throw new FinanceSetupError('FINANCE_CATEGORY_DEPTH');
  const key = nameKey(draft.name);
  if (all.some((category) => category.id !== draft.id && (category.parentId ?? null) === (draft.parentId ?? null) && nameKey(category.name) === key)) {
    throw new FinanceSetupError('FINANCE_CATEGORY_NAME_DUPLICATE');
  }
}

// ---- Centros de custo ---------------------------------------------------------------------------

export type CostCenterDraft = Pick<FinanceCostCenter, 'id' | 'name' | 'code' | 'active'>;

export function draftCostCenter(input: CostCenterInput, current: CostCenterDraft | null, newId: () => string): CostCenterDraft {
  return {
    id: current?.id ?? newId(),
    name: input.name !== undefined || !current ? cleanName(input.name, 'Centro de custo') : current.name,
    code: input.code !== undefined ? optionalText(input.code, 'Código', 20) : (current?.code ?? null),
    active: input.active !== undefined ? bool(input.active, 'Ativo') : (current?.active ?? true),
  };
}

export function checkCostCenterUnique(all: readonly CostCenterDraft[], draft: CostCenterDraft): void {
  const others = all.filter((center) => center.id !== draft.id);
  if (others.some((center) => nameKey(center.name) === nameKey(draft.name))) throw new FinanceSetupError('FINANCE_COST_CENTER_NAME_DUPLICATE');
  if (draft.code && others.some((center) => center.code && nameKey(center.code) === nameKey(draft.code!))) {
    throw new FinanceSetupError('FINANCE_COST_CENTER_CODE_DUPLICATE');
  }
}

// ---- Contas -------------------------------------------------------------------------------------

export type BankAccountDraft = Pick<FinanceBankAccount, 'id' | 'name' | 'kind' | 'bankCode' | 'branch' | 'accountNumber'
  | 'openingBalanceCents' | 'openingDate' | 'isDefault' | 'active'>;

export function draftBankAccount(input: BankAccountInput, current: BankAccountDraft | null, newId: () => string): BankAccountDraft {
  const kind = input.kind ?? current?.kind;
  if (!(BANK_ACCOUNT_KINDS as readonly unknown[]).includes(kind)) throw invalid('Tipo da conta: escolha um tipo da lista.');
  const bankCode = input.bankCode !== undefined ? optionalText(input.bankCode, 'Banco', 3) : (current?.bankCode ?? null);
  if (bankCode !== null && !/^[0-9]{3}$/u.test(bankCode)) throw invalid('Banco: use o código de 3 dígitos (ex.: 341).');
  const openingBalanceCents = input.openingBalanceCents ?? current?.openingBalanceCents ?? 0;
  if (!Number.isSafeInteger(openingBalanceCents)) throw invalid('Saldo inicial: valor em centavos inválido.');
  const openingDate = input.openingDate ?? current?.openingDate;
  if (typeof openingDate !== 'string' || !isValidIsoDate(openingDate)) throw invalid('Data de abertura: use uma data válida (AAAA-MM-DD).');
  const draft: BankAccountDraft = {
    id: current?.id ?? newId(),
    name: input.name !== undefined || !current ? cleanName(input.name, 'Conta') : current.name,
    kind: kind as BankAccountKind,
    bankCode,
    branch: input.branch !== undefined ? optionalText(input.branch, 'Agência', 20) : (current?.branch ?? null),
    accountNumber: input.accountNumber !== undefined ? optionalText(input.accountNumber, 'Número da conta', 30) : (current?.accountNumber ?? null),
    openingBalanceCents,
    openingDate,
    isDefault: input.isDefault !== undefined ? bool(input.isDefault, 'Conta padrão') : (current?.isDefault ?? false),
    active: input.active !== undefined ? bool(input.active, 'Ativa') : (current?.active ?? true),
  };
  if (draft.isDefault && !draft.active) throw new FinanceSetupError('FINANCE_BANK_ACCOUNT_DEFAULT_INACTIVE');
  return draft;
}

/**
 * F3-FIX3: conta usada pelas configurações do financeiro não é desativada. O PDV recusa lançar em conta
 * configurada desativada (C2, 422 — não desvia o dinheiro): desativar a conta do caixa travaria TODAS as
 * vendas. Vale para o dinheiro e o cartão do PDV e para a conta das cobranças. (A conta do pagamento em lote
 * já é conferida no envio — PAYMENT_BATCH_ACCOUNT_INVALID — e fica de fora.)
 */
const SETTINGS_ACCOUNT_LABELS = {
  posCashAccountId: 'conta do dinheiro do PDV',
  posCardAccountId: 'conta do cartão do PDV',
  chargesAccountId: 'conta das cobranças',
} as const;

export function accountInUseBySettings(settings: Pick<FinanceSettings, keyof typeof SETTINGS_ACCOUNT_LABELS>, accountId: string): FinanceSetupError | null {
  const id = accountId.toLowerCase();
  const uses = (Object.keys(SETTINGS_ACCOUNT_LABELS) as Array<keyof typeof SETTINGS_ACCOUNT_LABELS>)
    .filter((field) => settings[field]?.toLowerCase() === id).map((field) => SETTINGS_ACCOUNT_LABELS[field]);
  if (uses.length === 0) return null;
  return new FinanceSetupError('FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS',
    `Esta conta é a ${uses.join(' e a ')} nas Configurações do financeiro. Escolha outra conta lá antes de desativar esta (senão as vendas e os recebimentos dessa forma param).`);
}

// ---- Configurações ------------------------------------------------------------------------------

export const SETTINGS_ACCOUNT_FIELDS = ['posCashAccountId', 'posCardAccountId', 'chargesAccountId', 'paymentBatchAccountId'] as const;

export function emptySettings(): FinanceSettings {
  return { defaultFineBp: 200, defaultInterestMonthlyBp: 100, posCashAccountId: null, posCardAccountId: null, chargesAccountId: null,
    paymentBatchAccountId: null, updatedAt: null, updatedBy: null };
}

/** Aplica o patch e confere: juros e multa de 0 a 1000 bp; cada conta é desta empresa e está ativa. */
export function draftSettings(current: FinanceSettings, patch: FinanceSettingsPatch, activeAccountIds: ReadonlySet<string>): FinanceSettings {
  const next = { ...current };
  for (const field of ['defaultFineBp', 'defaultInterestMonthlyBp'] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0 || value > MAX_DEFAULT_RATE_BP) throw invalid('Juros e multa: use de 0 a 10 % (0 a 1000 pontos-base).');
    next[field] = value;
  }
  for (const field of SETTINGS_ACCOUNT_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value !== null && !(isUuid(value) && activeAccountIds.has(value.toLowerCase()))) throw new FinanceSetupError('FINANCE_SETTINGS_ACCOUNT_INVALID');
    next[field] = value === null ? null : value.toLowerCase();
  }
  return next;
}

export function unknownRefs(refs: FinanceRefs, known: { categoryIds: ReadonlySet<string>; costCenterIds: ReadonlySet<string>; bankAccountIds: ReadonlySet<string> }): UnknownRef[] {
  const result: UnknownRef[] = [];
  for (const field of ['categoryIds', 'costCenterIds', 'bankAccountIds'] as const) {
    for (const id of new Set(refs[field] ?? [])) {
      if (!isUuid(id) || !known[field].has(id.toLowerCase())) result.push({ field, id });
    }
  }
  return result;
}

// ---- Postgres -----------------------------------------------------------------------------------

type PgErrorLike = { code?: string; constraint?: string; hint?: string; message?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const CONSTRAINT_ERRORS: Record<string, FinanceSetupErrorCode> = {
  fin_categories_name_key: 'FINANCE_CATEGORY_NAME_DUPLICATE',
  fin_categories_parent_fkey: 'FINANCE_CATEGORY_PARENT_NOT_FOUND',
  fin_cost_centers_name_key: 'FINANCE_COST_CENTER_NAME_DUPLICATE',
  fin_cost_centers_code_key: 'FINANCE_COST_CENTER_CODE_DUPLICATE',
  fin_bank_accounts_default_key: 'FINANCE_BANK_ACCOUNT_DEFAULT_CONFLICT',
  fin_settings_pos_cash_account_fkey: 'FINANCE_SETTINGS_ACCOUNT_INVALID',
  fin_settings_pos_card_account_fkey: 'FINANCE_SETTINGS_ACCOUNT_INVALID',
  fin_settings_charges_account_fkey: 'FINANCE_SETTINGS_ACCOUNT_INVALID',
  fin_settings_payment_batch_account_fkey: 'FINANCE_SETTINGS_ACCOUNT_INVALID',
};

/** Recusa do banco (corrida com outra pessoa ou gravação fora do repositório) → erro do domínio. */
export function translateFinanceSetupError(error: unknown): unknown {
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) return new FinanceSetupError(CONSTRAINT_ERRORS[failure.constraint]!);
  const hinted = failure.hint?.startsWith('DZ23_') ? failure.hint.slice('DZ23_'.length) : undefined;
  if (hinted && hinted in ERRORS) return new FinanceSetupError(hinted as FinanceSetupErrorCode);
  return error;
}

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

function toCategory(row: FinCategoryRow): FinanceCategory {
  return { id: row.id, parentId: row.parentId, name: row.name, kind: row.kind, dreGroup: row.dreGroup, systemKey: row.systemKey, active: row.active,
    position: row.position, legacySource: row.legacySource, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), createdBy: row.createdBy,
    updatedBy: row.updatedBy };
}

function toCostCenter(row: FinCostCenterRow): FinanceCostCenter {
  return { id: row.id, name: row.name, code: row.code, active: row.active, legacySource: row.legacySource, createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt), createdBy: row.createdBy, updatedBy: row.updatedBy };
}

function toBankAccount(row: FinBankAccountRow): FinanceBankAccount {
  return { id: row.id, name: row.name, kind: row.kind, bankCode: row.bankCode, branch: row.branch, accountNumber: row.accountNumber,
    openingBalanceCents: row.openingBalanceCents, openingDate: row.openingDate, isDefault: row.isDefault, active: row.active,
    legacySource: row.legacySource, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), createdBy: row.createdBy, updatedBy: row.updatedBy };
}

function toSettings(row: FinSettingsRow): FinanceSettings {
  return { defaultFineBp: row.defaultFineBp, defaultInterestMonthlyBp: row.defaultInterestMonthlyBp, posCashAccountId: row.posCashAccountId,
    posCardAccountId: row.posCardAccountId, chargesAccountId: row.chargesAccountId, paymentBatchAccountId: row.paymentBatchAccountId,
    updatedAt: iso(row.updatedAt), updatedBy: row.updatedBy };
}

/**
 * Padrões do financeiro da empresa (plano de categorias, "Caixa da empresa" e configurações), pela
 * função `dz23_private.f3_provision_finance_defaults` — na MESMA transação que criou a empresa.
 * Idempotente (ids por HKDF): chamar de novo não duplica nem desfaz o que a empresa mudou.
 */
export async function provisionFinanceDefaults(client: unknown, scope: FinanceScope): Promise<void> {
  await (client as { execute(query: unknown): Promise<unknown> }).execute(sql`
    SELECT dz23_private.f3_provision_finance_defaults(${scope.tenantId}, ${scope.companyId})
  `);
}

export class DrizzleFinanceSetupRepository implements FinanceSetupRepository<DatabaseTransaction> {
  constructor(private readonly newId: () => string = randomUUID) {}

  /** F3-FUSO: o fuso da empresa, na transação (RLS da empresa). */
  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async listCategories(tx: DatabaseTransaction, scope: FinanceScope, filter: { kind?: CategoryKind; active?: boolean } = {}): Promise<FinanceCategory[]> {
    const rows = await tx.select().from(finCategories).where(and(
      eq(finCategories.tenantId, scope.tenantId),
      eq(finCategories.companyId, scope.companyId),
      filter.kind ? eq(finCategories.kind, filter.kind) : undefined,
      filter.active !== undefined ? eq(finCategories.active, filter.active) : undefined,
    )).orderBy(asc(finCategories.position), asc(finCategories.name), asc(finCategories.id));
    return rows.map(toCategory);
  }

  async categoryBySystemKey(tx: DatabaseTransaction, scope: FinanceScope, key: string): Promise<FinanceCategory> {
    const [row] = await tx.select().from(finCategories).where(and(
      eq(finCategories.tenantId, scope.tenantId),
      eq(finCategories.companyId, scope.companyId),
      eq(finCategories.systemKey, key),
    )).limit(1);
    if (!row) throw new FinanceSetupError('FINANCE_SYSTEM_CATEGORY_MISSING');
    return toCategory(row);
  }

  async ensureSystemCategory(tx: DatabaseTransaction, scope: FinanceScope, key: FinanceSystemCategoryKey): Promise<FinanceCategory> {
    // F4-H4 (001370): a função do banco cria a categoria de sistema na primeira vez (SECURITY DEFINER; confere a empresa da sessão).
    await tx.execute(sql`SELECT dz23_private.f4_finance_system_category(${scope.tenantId}, ${scope.companyId}, ${key})`);
    return this.categoryBySystemKey(tx, scope, key);
  }

  async saveCategory(tx: DatabaseTransaction, scope: FinanceScope, input: CategoryInput, actorId: string): Promise<FinanceCategory> {
    // Mesma trava do gatilho: duas gravações simultâneas não fecham um ciclo entre si.
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`dz23:fin_categories:${scope.tenantId}:${scope.companyId}`}))`);
    const all = await this.listCategories(tx, scope);
    const current = input.id === undefined ? null : all.find((category) => category.id === input.id?.toLowerCase()) ?? null;
    if (input.id !== undefined && !current) throw new FinanceSetupError('FINANCE_CATEGORY_NOT_FOUND');
    const draft = draftCategory(input, current, this.newId);
    checkCategoryTree(all, draft);
    try {
      const [row] = current
        ? await tx.update(finCategories).set({ parentId: draft.parentId, name: draft.name, kind: draft.kind, dreGroup: draft.dreGroup,
          active: draft.active, position: draft.position, updatedBy: actorId })
          .where(and(eq(finCategories.tenantId, scope.tenantId), eq(finCategories.companyId, scope.companyId), eq(finCategories.id, draft.id)))
          .returning()
        : await tx.insert(finCategories).values({ id: draft.id, tenantId: scope.tenantId, companyId: scope.companyId, parentId: draft.parentId,
          name: draft.name, kind: draft.kind, dreGroup: draft.dreGroup, active: draft.active, position: draft.position, createdBy: actorId,
          updatedBy: actorId }).returning();
      if (!row) throw new FinanceSetupError('FINANCE_CATEGORY_NOT_FOUND');
      return toCategory(row);
    } catch (error) {
      throw translateFinanceSetupError(error);
    }
  }

  async listCostCenters(tx: DatabaseTransaction, scope: FinanceScope, filter: { active?: boolean } = {}): Promise<FinanceCostCenter[]> {
    const rows = await tx.select().from(finCostCenters).where(and(
      eq(finCostCenters.tenantId, scope.tenantId),
      eq(finCostCenters.companyId, scope.companyId),
      filter.active !== undefined ? eq(finCostCenters.active, filter.active) : undefined,
    )).orderBy(asc(finCostCenters.name), asc(finCostCenters.id));
    return rows.map(toCostCenter);
  }

  async saveCostCenter(tx: DatabaseTransaction, scope: FinanceScope, input: CostCenterInput, actorId: string): Promise<FinanceCostCenter> {
    const all = await this.listCostCenters(tx, scope);
    const current = input.id === undefined ? null : all.find((center) => center.id === input.id?.toLowerCase()) ?? null;
    if (input.id !== undefined && !current) throw new FinanceSetupError('FINANCE_COST_CENTER_NOT_FOUND');
    const draft = draftCostCenter(input, current, this.newId);
    checkCostCenterUnique(all, draft);
    try {
      const [row] = current
        ? await tx.update(finCostCenters).set({ name: draft.name, code: draft.code, active: draft.active, updatedBy: actorId })
          .where(and(eq(finCostCenters.tenantId, scope.tenantId), eq(finCostCenters.companyId, scope.companyId), eq(finCostCenters.id, draft.id)))
          .returning()
        : await tx.insert(finCostCenters).values({ id: draft.id, tenantId: scope.tenantId, companyId: scope.companyId, name: draft.name,
          code: draft.code, active: draft.active, createdBy: actorId, updatedBy: actorId }).returning();
      if (!row) throw new FinanceSetupError('FINANCE_COST_CENTER_NOT_FOUND');
      return toCostCenter(row);
    } catch (error) {
      throw translateFinanceSetupError(error);
    }
  }

  async listBankAccounts(tx: DatabaseTransaction, scope: FinanceScope, filter: { active?: boolean } = {}): Promise<FinanceBankAccount[]> {
    const rows = await tx.select().from(finBankAccounts).where(and(
      eq(finBankAccounts.tenantId, scope.tenantId),
      eq(finBankAccounts.companyId, scope.companyId),
      filter.active !== undefined ? eq(finBankAccounts.active, filter.active) : undefined,
    )).orderBy(asc(finBankAccounts.name), asc(finBankAccounts.id));
    return rows.map(toBankAccount);
  }

  async lockBankAccount(tx: DatabaseTransaction, scope: FinanceScope, accountId: string, mode: 'update' | 'share' = 'update'): Promise<void> {
    if (!isUuid(accountId)) return;
    const strength = mode === 'share' ? sql`FOR SHARE` : sql`FOR UPDATE`;
    await tx.execute(sql`SELECT 1 FROM public.fin_bank_accounts
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${accountId}::uuid ${strength}`);
  }

  async saveBankAccount(tx: DatabaseTransaction, scope: FinanceScope, input: BankAccountInput, actorId: string): Promise<FinanceBankAccount> {
    let current: FinanceBankAccount | null = null;
    if (input.id !== undefined) {
      const [row] = isUuid(input.id) ? await tx.select().from(finBankAccounts).where(and(
        eq(finBankAccounts.tenantId, scope.tenantId), eq(finBankAccounts.companyId, scope.companyId), eq(finBankAccounts.id, input.id),
      )).limit(1) : [];
      if (!row) throw new FinanceSetupError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
      current = toBankAccount(row);
    }
    const draft = draftBankAccount(input, current, this.newId);
    try {
      if (draft.isDefault && !current?.isDefault) {
        // Uma só conta padrão por empresa: a anterior deixa de ser, na mesma transação.
        await tx.update(finBankAccounts).set({ isDefault: false, updatedBy: actorId }).where(and(
          eq(finBankAccounts.tenantId, scope.tenantId), eq(finBankAccounts.companyId, scope.companyId),
          eq(finBankAccounts.isDefault, true), ne(finBankAccounts.id, draft.id),
        ));
      }
      const values = { name: draft.name, kind: draft.kind, bankCode: draft.bankCode, branch: draft.branch, accountNumber: draft.accountNumber,
        openingBalanceCents: draft.openingBalanceCents, openingDate: draft.openingDate, isDefault: draft.isDefault, active: draft.active, updatedBy: actorId };
      const [row] = current
        ? await tx.update(finBankAccounts).set(values)
          .where(and(eq(finBankAccounts.tenantId, scope.tenantId), eq(finBankAccounts.companyId, scope.companyId), eq(finBankAccounts.id, draft.id)))
          .returning()
        : await tx.insert(finBankAccounts).values({ ...values, id: draft.id, tenantId: scope.tenantId, companyId: scope.companyId, createdBy: actorId })
          .returning();
      if (!row) throw new FinanceSetupError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
      if (current?.active && !draft.active) {
        // F3-FIX3: confere DEPOIS do UPDATE (que trava a linha da conta): quem grava as configurações trava as
        // contas ativas com FOR SHARE antes (saveSettings) — ou espera este UPDATE e passa a ver a conta inativa
        // (422), ou já gravou e este SELECT, num comando novo, vê a configuração e desfaz a transação.
        const inUse = accountInUseBySettings(await this.getSettings(tx, scope), draft.id);
        if (inUse) throw inUse;
      }
      return toBankAccount(row);
    } catch (error) {
      throw translateFinanceSetupError(error);
    }
  }

  async getSettings(tx: DatabaseTransaction, scope: FinanceScope): Promise<FinanceSettings> {
    const [row] = await tx.select().from(finSettings)
      .where(and(eq(finSettings.tenantId, scope.tenantId), eq(finSettings.companyId, scope.companyId))).limit(1);
    return row ? toSettings(row) : emptySettings();
  }

  async saveSettings(tx: DatabaseTransaction, scope: FinanceScope, patch: FinanceSettingsPatch, actorId: string): Promise<FinanceSettings> {
    const current = await this.getSettings(tx, scope);
    // F3-FIX3: FOR SHARE nas contas ativas — uma desativação ao mesmo tempo espera esta transação (e então vê a
    // conta na configuração) ou já desativou (e a conta não está mais entre as ativas: 422).
    const active = await tx.select({ id: finBankAccounts.id }).from(finBankAccounts)
      .where(and(eq(finBankAccounts.tenantId, scope.tenantId), eq(finBankAccounts.companyId, scope.companyId), eq(finBankAccounts.active, true)))
      .for('share');
    const next = draftSettings(current, patch, new Set(active.map((account) => account.id.toLowerCase())));
    const values = { defaultFineBp: next.defaultFineBp, defaultInterestMonthlyBp: next.defaultInterestMonthlyBp, posCashAccountId: next.posCashAccountId,
      posCardAccountId: next.posCardAccountId, chargesAccountId: next.chargesAccountId, paymentBatchAccountId: next.paymentBatchAccountId, updatedBy: actorId };
    try {
      const [row] = await tx.insert(finSettings).values({ ...values, tenantId: scope.tenantId, companyId: scope.companyId })
        .onConflictDoUpdate({ target: [finSettings.tenantId, finSettings.companyId], set: values })
        .returning();
      return toSettings(row!);
    } catch (error) {
      throw translateFinanceSetupError(error);
    }
  }

  async unknownIds(tx: DatabaseTransaction, scope: FinanceScope, refs: FinanceRefs): Promise<UnknownRef[]> {
    const ids = async (table: typeof finCategories | typeof finCostCenters | typeof finBankAccounts, wanted: readonly string[] | undefined) => {
      const candidates = [...new Set(wanted ?? [])].filter(isUuid).map((id) => id.toLowerCase());
      if (candidates.length === 0) return new Set<string>();
      const rows = await tx.select({ id: table.id }).from(table).where(and(
        eq(table.tenantId, scope.tenantId), eq(table.companyId, scope.companyId), inArray(table.id, candidates),
      ));
      return new Set(rows.map((row) => row.id));
    };
    return unknownRefs(refs, {
      categoryIds: await ids(finCategories, refs.categoryIds),
      costCenterIds: await ids(finCostCenters, refs.costCenterIds),
      bankAccountIds: await ids(finBankAccounts, refs.bankAccountIds),
    });
  }
}
